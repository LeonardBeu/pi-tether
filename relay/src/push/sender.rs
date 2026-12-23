use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64URL};
use futures_util::future::BoxFuture;
use p256::{
    EncodedPoint, PublicKey as P256Public,
    ecdh::EphemeralSecret,
    ecdsa::{SigningKey, signature::hazmat::PrehashSigner},
};
use sha2::{Digest as _, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;

use super::store::{PushSubscription, VapidKeys};

/// Decodes base64url with or without padding (contract input uses padded
/// b64url; be lenient).
fn b64url_decode(s: &str) -> Result<Vec<u8>, String> {
    B64URL
        .decode(s.trim_end_matches('='))
        .map_err(|e| format!("invalid base64url: {e}"))
}

/// Sends one web-push notification to one subscription. Tests use a recorder
/// implementation; production uses [`WebPushSender`].
pub trait PushSender: Send + Sync + 'static {
    fn send<'a>(
        &'a self,
        sub: &'a PushSubscription,
        payload: &'a serde_json::Value,
    ) -> BoxFuture<'a, Result<(), String>>;
}

/// Default VAPID `sub` contact. Must not be a `@localhost` address — Apple's
/// push service rejects JWTs whose `sub` domain is localhost (web-push#947).
const DEFAULT_VAPID_SUB: &str = "mailto:admin@pi-tether.invalid";
/// VAPID JWT lifetime, capped at 24h per the VAPID spec.
const JWT_TTL_SECS: u64 = 86_400;

/// Largest plaintext a Web Push message can carry. A push service must accept
/// a 4096-byte body (RFC 8291 §4). The aes128gcm header is 86 bytes, the GCM
/// tag 16, and the padding delimiter 1 (RFC 8188 §2.1).
const MAX_PUSH_PAYLOAD: usize = 4096 - 86 - 16 - 1;

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The VAPID audience is the endpoint origin's Unicode serialization.
fn vapid_audience(url: &reqwest::Url) -> Result<String, String> {
    let origin = url.origin();
    if !origin.is_tuple() {
        return Err("endpoint has no origin".into());
    }
    Ok(origin.unicode_serialization())
}

/// Builds the VAPID JWT. Apple's web.push.apple.com is the strict validator:
/// the header carries ONLY `typ`/`alg`, while `aud`, `exp` and `sub` live in
/// the claims. (The old shape — aud/exp in the header, empty claims, no sub —
/// earns a 403 BadJwtToken there; Chrome/FCM tolerate it, so it only bites
/// iOS.)
fn build_vapid_jwt(
    private: &[u8; 32],
    sub: &str,
    audience: &str,
    now: u64,
) -> Result<String, String> {
    let signing_key = SigningKey::from_slice(private).map_err(|e| format!("vapid key: {e}"))?;
    let header = serde_json::json!({"typ": "JWT", "alg": "ES256"});
    let claims = serde_json::json!({
        "aud": audience,
        "exp": now + JWT_TTL_SECS,
        "sub": sub,
    });
    let enc = |v: &serde_json::Value| {
        B64URL
            .encode(serde_json::to_vec(v).unwrap_or_default())
            .to_string()
    };
    let signing_input = format!("{}.{}", enc(&header), enc(&claims));
    let signature: p256::ecdsa::Signature = signing_key
        .sign_prehash(&Sha256::digest(signing_input.as_bytes()))
        .map_err(|e| format!("sign vapid jwt: {e}"))?;
    // ES256: raw R||S, each 32 bytes zero-padded.
    let mut raw = Vec::with_capacity(64);
    raw.extend_from_slice(&signature.r().to_bytes());
    raw.extend_from_slice(&signature.s().to_bytes());
    Ok(format!("{signing_input}.{}", B64URL.encode(raw)))
}

/// Real web-push: RFC 8291 aes128gcm payload encryption + VAPID JWT (ES256),
/// sent via reqwest.
pub struct WebPushSender {
    vapid: VapidKeys,
    vapid_sub: String,
    client: reqwest::Client,
    /// audience → (jwt, exp). Apple allows at most one JWT refresh per hour
    /// per audience; cache each JWT for its full validity instead.
    jwt_cache: Mutex<HashMap<String, (String, u64)>>,
}

impl std::fmt::Debug for WebPushSender {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebPushSender").finish_non_exhaustive()
    }
}

impl WebPushSender {
    pub fn new(vapid: VapidKeys) -> Self {
        Self {
            vapid,
            vapid_sub: std::env::var("PITETHER_VAPID_SUB")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| DEFAULT_VAPID_SUB.to_string()),
            client: reqwest::Client::new(),
            jwt_cache: Mutex::new(HashMap::new()),
        }
    }

    fn vapid_jwt(&self, audience: &str) -> Result<String, String> {
        let now = now_secs();
        if let Ok(cache) = self.jwt_cache.lock()
            && let Some((jwt, exp)) = cache.get(audience)
            && *exp > now
        {
            return Ok(jwt.clone());
        }
        let jwt = build_vapid_jwt(&self.vapid.private, &self.vapid_sub, audience, now)?;
        if let Ok(mut cache) = self.jwt_cache.lock() {
            cache.insert(audience.to_string(), (jwt.clone(), now + JWT_TTL_SECS));
        }
        Ok(jwt)
    }

    fn build_request(
        &self,
        sub: &PushSubscription,
        payload: &serde_json::Value,
    ) -> Result<reqwest::Request, String> {
        let url =
            reqwest::Url::parse(&sub.endpoint).map_err(|e| format!("invalid endpoint: {e}"))?;
        let audience = vapid_audience(&url)?;
        let jwt = self.vapid_jwt(&audience)?;
        let payload_str =
            serde_json::to_string(payload).map_err(|e| format!("serialize payload: {e}"))?;
        let (body, _) = encrypt_rfc8291(sub, payload_str.as_bytes())?;
        let authorization = format!(
            "vapid t={jwt}, k={}",
            B64URL.encode(self.vapid.public.as_slice())
        );
        self.client
            .post(url)
            .header("ttl", "86400")
            .header("content-encoding", "aes128gcm")
            .header("authorization", authorization)
            .body(body)
            .build()
            .map_err(|e| format!("build web-push request: {e}"))
    }
}

/// Builds the aes128gcm payload per RFC 8291 and returns (body, key_id).
fn encrypt_rfc8291(sub: &PushSubscription, payload: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
    if payload.len() > MAX_PUSH_PAYLOAD {
        return Err(format!(
            "push payload is {} bytes, over the {MAX_PUSH_PAYLOAD}-byte limit",
            payload.len()
        ));
    }
    let ua_public = b64url_decode(&sub.p256dh)?;
    if ua_public.len() != 65 {
        return Err("p256dh is not a 65-byte uncompressed point".into());
    }
    let auth_secret = b64url_decode(&sub.auth)?;
    if auth_secret.len() != 16 {
        return Err("auth secret is not 16 bytes".into());
    }
    let ua_key = P256Public::from_sec1_bytes(&ua_public)
        .map_err(|e| format!("invalid p256dh public key: {e}"))?;

    // Server Ephemeral key.
    let as_secret = EphemeralSecret::random(&mut rand::rngs::OsRng);
    let as_public = EncodedPoint::from(as_secret.public_key());
    let shared_secret = as_secret.diffie_hellman(&ua_key);
    let shared = shared_secret.raw_secret_bytes();

    // Auth secret → IKM (RFC 8291 §3.4).
    let key_info = [
        b"WebPush: info\0".as_slice(),
        ua_public.as_slice(),
        as_public.as_bytes(),
    ]
    .concat();
    let mut ikm = [0u8; 32];
    hkdf::Hkdf::<Sha256>::new(Some(&auth_secret), shared)
        .expand(&key_info, &mut ikm)
        .map_err(|e| format!("hkdf auth: {e}"))?;

    // Content key + nonce (RFC 8291 §3.5).
    let salt: [u8; 16] = rand::random();
    let prk = hkdf::Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut cek = [0u8; 16];
    prk.expand(b"Content-Encoding: aes128gcm\0", &mut cek)
        .map_err(|e| format!("hkdf cek: {e}"))?;
    let mut nonce = [0u8; 12];
    prk.expand(b"Content-Encoding: nonce\0", &mut nonce)
        .map_err(|e| format!("hkdf nonce: {e}"))?;

    // Pad with the 0x02 delimiter and encrypt (RFC 8188 §2.1).
    let mut plaintext = payload.to_vec();
    plaintext.push(0x02);
    let key: aes_gcm::Key<aes_gcm::Aes128Gcm> = cek
        .as_slice()
        .try_into()
        .map_err(|_| "aes key length".to_string())?;
    let cipher = <aes_gcm::Aes128Gcm as aes_gcm::KeyInit>::new(&key);
    let nonce_arr: aes_gcm::aead::Nonce<aes_gcm::Aes128Gcm> = nonce
        .as_slice()
        .try_into()
        .map_err(|_| "aes nonce length".to_string())?;
    let ciphertext = <aes_gcm::Aes128Gcm as aes_gcm::aead::Aead>::encrypt(
        &cipher,
        &nonce_arr,
        plaintext.as_slice(),
    )
    .map_err(|e| format!("aes-128-gcm: {e}"))?;

    // One fixed-size record. The length check above keeps the body within the
    // 4096 bytes a push service must accept, and rs stays strictly larger than
    // plaintext + delimiter + tag, as RFC 8291 §4 requires.
    let record_size: u32 = 4096;
    let mut body = Vec::with_capacity(16 + 4 + 1 + 65 + ciphertext.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&record_size.to_be_bytes());
    body.push(65);
    body.extend_from_slice(as_public.as_bytes());
    body.extend_from_slice(&ciphertext);
    Ok((body, as_public.as_bytes().to_vec()))
}

impl PushSender for WebPushSender {
    fn send<'a>(
        &'a self,
        sub: &'a PushSubscription,
        payload: &'a serde_json::Value,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let request = self.build_request(sub, payload)?;
            let resp = self
                .client
                .execute(request)
                .await
                .map_err(|e| format!("web-push send: {e}"))?;
            let status = resp.status();
            if status.is_success() {
                Ok(())
            } else {
                let text = resp.text().await.unwrap_or_default();
                Err(format!("push service returned {status}: {text}"))
            }
        })
    }
}

/// Test mode: instead of a real encrypted web-push, POST the plain payload as
/// JSON to `PITETHER_PUSH_ENDPOINT_OVERRIDE`.
pub struct OverrideSender {
    url: String,
    client: reqwest::Client,
}

impl std::fmt::Debug for OverrideSender {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OverrideSender")
            .field("url", &self.url)
            .finish()
    }
}

impl OverrideSender {
    pub fn new(url: String) -> Self {
        Self {
            url,
            client: reqwest::Client::new(),
        }
    }
}

impl PushSender for OverrideSender {
    fn send<'a>(
        &'a self,
        _sub: &'a PushSubscription,
        payload: &'a serde_json::Value,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.client
                .post(&self.url)
                .header("content-type", "application/json")
                .json(payload)
                .send()
                .await
                .map_err(|e| format!("override send: {e}"))?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::{URL_SAFE as B64P, URL_SAFE_NO_PAD as B64NP};
    use p256::SecretKey;
    use rand::rngs::OsRng;

    fn test_keys() -> VapidKeys {
        let secret = SecretKey::random(&mut OsRng);
        let public = EncodedPoint::from(secret.public_key());
        VapidKeys {
            private: secret.to_bytes().as_slice().try_into().unwrap(),
            public: public.as_bytes().try_into().unwrap(),
        }
    }

    fn decode_part(part: &str) -> serde_json::Value {
        serde_json::from_slice(&b64url_decode(part).unwrap()).unwrap()
    }

    fn test_subscription(endpoint: &str) -> PushSubscription {
        let ua_secret = SecretKey::random(&mut OsRng);
        let ua_public = EncodedPoint::from(ua_secret.public_key());
        let auth = [7u8; 16];
        PushSubscription {
            endpoint: endpoint.into(),
            peer_id: "peer-test".into(),
            p256dh: B64NP.encode(ua_public.as_bytes()),
            auth: B64NP.encode(auth),
        }
    }

    fn test_sender(keys: VapidKeys) -> WebPushSender {
        WebPushSender {
            vapid: keys,
            vapid_sub: DEFAULT_VAPID_SUB.to_string(),
            client: reqwest::Client::new(),
            jwt_cache: Mutex::new(HashMap::new()),
        }
    }

    #[test]
    fn subscription_keys_accept_padded_and_unpadded_base64url() {
        let value = [1u8, 2, 3, 4, 5, 6, 7, 8];
        assert_eq!(b64url_decode(&B64P.encode(value)).unwrap(), value);
        assert_eq!(b64url_decode(&B64NP.encode(value)).unwrap(), value);
    }

    #[test]
    fn vapid_audience_uses_origin_without_default_port() {
        for (endpoint, expected) in [
            ("https://push.example/notify", "https://push.example"),
            ("https://push.example:443/notify", "https://push.example"),
            ("http://push.example:80/notify", "http://push.example"),
            (
                "https://push.example:8443/notify",
                "https://push.example:8443",
            ),
        ] {
            let url = reqwest::Url::parse(endpoint).unwrap();
            assert_eq!(vapid_audience(&url).unwrap(), expected);
        }
    }

    #[test]
    fn web_push_request_uses_vapid_identity_and_aes128gcm_headers() {
        let keys = test_keys();
        let sender = test_sender(keys.clone());
        let sub = test_subscription("https://push.example:443/notify");
        let request = sender
            .build_request(&sub, &serde_json::json!({"title": "test"}))
            .unwrap();
        let headers = request.headers();
        assert_eq!(
            headers.get("content-encoding").unwrap().to_str().unwrap(),
            "aes128gcm"
        );
        assert!(!headers.contains_key("encryption"));
        assert!(!headers.contains_key("crypto-key"));

        let authorization = headers.get("authorization").unwrap().to_str().unwrap();
        let (jwt, key) = authorization
            .strip_prefix("vapid t=")
            .and_then(|value| value.split_once(", k="))
            .unwrap();
        assert!(
            !key.contains('='),
            "VAPID key must use base64url without padding"
        );
        assert_eq!(
            B64NP.decode(key).unwrap().as_slice(),
            keys.public.as_slice()
        );
        let claims = decode_part(jwt.split('.').nth(1).unwrap());
        assert_eq!(claims["aud"], "https://push.example");
    }

    /// The JWT shape Apple's push service accepts: header keys exactly
    /// {typ, alg}; claims carry aud/exp/sub with valid shapes.
    #[test]
    fn vapid_jwt_header_claims_shape() {
        let keys = test_keys();
        let jwt = build_vapid_jwt(
            &keys.private,
            "mailto:sender@example.com",
            "https://web.push.apple.com",
            1_700_000_000,
        )
        .unwrap();
        let mut parts = jwt.split('.');
        let header = decode_part(parts.next().unwrap());
        let claims = decode_part(parts.next().unwrap());
        let signature = parts.next().expect("signature segment");
        assert!(parts.next().is_none(), "JWT must have exactly 3 segments");
        assert_eq!(b64url_decode(signature).unwrap().len(), 64, "raw R||S");
        assert_eq!(header, serde_json::json!({"typ": "JWT", "alg": "ES256"}));
        assert_eq!(claims["aud"], "https://web.push.apple.com");
        assert_eq!(claims["sub"], "mailto:sender@example.com");
        let exp = claims["exp"].as_u64().expect("exp must be a number");
        assert_eq!(exp, 1_700_000_000 + JWT_TTL_SECS);
        assert!(exp <= 1_700_000_000 + 86_400, "exp capped at 24h");
    }

    /// `PITETHER_VAPID_SUB` overrides the default contact. One test, run
    /// sequentially — env is process-global, so no other test may read it
    /// concurrently (they build senders via struct literals instead).
    #[test]
    fn vapid_sub_env_override() {
        unsafe { std::env::remove_var("PITETHER_VAPID_SUB") };
        assert_eq!(WebPushSender::new(test_keys()).vapid_sub, DEFAULT_VAPID_SUB);
        unsafe { std::env::set_var("PITETHER_VAPID_SUB", "mailto:override@example.com") };
        assert_eq!(
            WebPushSender::new(test_keys()).vapid_sub,
            "mailto:override@example.com"
        );
        unsafe { std::env::remove_var("PITETHER_VAPID_SUB") };
    }

    /// Same audience + live cache → the exact same JWT string (Apple allows
    /// at most one refresh per hour); a different audience gets a different
    /// one (claims differ).
    #[test]
    fn vapid_jwt_cache_reuse() {
        let sender = WebPushSender {
            vapid: test_keys(),
            vapid_sub: DEFAULT_VAPID_SUB.to_string(),
            client: reqwest::Client::new(),
            jwt_cache: Mutex::new(HashMap::new()),
        };
        let a1 = sender.vapid_jwt("https://web.push.apple.com").unwrap();
        let a2 = sender.vapid_jwt("https://web.push.apple.com").unwrap();
        assert_eq!(a1, a2, "cached JWT must be reused for the same audience");
        let b = sender
            .vapid_jwt("https://push.services.mozilla.com")
            .unwrap();
        assert_ne!(a1, b);
    }

    #[test]
    fn encryption_caps_the_push_body_at_4096_bytes() {
        let sub = test_subscription("https://push.example/limit");
        // 3993 plaintext + 1 delimiter + 16 tag + 86 header = 4096.
        let (body, _) = encrypt_rfc8291(&sub, &vec![0u8; 3993]).unwrap();
        assert_eq!(body.len(), 4096);
        assert_eq!(u32::from_be_bytes(body[16..20].try_into().unwrap()), 4096);

        let err = encrypt_rfc8291(&sub, &vec![0u8; 3994]).unwrap_err();
        assert!(err.contains("3993"), "error must state the limit: {err}");
    }

    /// RFC 8291 round-trip: encrypt with `encrypt_rfc8291`, then decrypt the
    /// aes128gcm record as the user agent would (shared secret from the
    /// receiver's private key + the same HKDF chain) and recover the payload.
    #[test]
    fn encrypt_rfc8291_roundtrip_decrypts() {
        // Receiver (browser) keypair + auth secret.
        let ua_secret = SecretKey::random(&mut OsRng);
        let ua_public = EncodedPoint::from(ua_secret.public_key());
        let mut auth = [0u8; 16];
        rand::RngCore::fill_bytes(&mut OsRng, &mut auth);
        let sub = PushSubscription {
            endpoint: "https://push.example/rt".into(),
            peer_id: "peer-rt".into(),
            p256dh: B64NP.encode(ua_public.as_bytes()),
            auth: B64NP.encode(auth),
        };
        let payload = br#"{"title":"Pi Tether","body":"hi","tag":"peer:peer-rt"}"#;
        let (body, key_id) = encrypt_rfc8291(&sub, payload).unwrap();
        assert_eq!(key_id.len(), 65);

        // Parse the RFC 8188 header: salt || rs || idlen || keyid || record.
        assert_eq!(body[20], 65);
        let salt = &body[0..16];
        // The record is ciphertext||tag (16-byte GCM tag appended); AEAD
        // decrypt takes the whole thing.
        let record = &body[21 + 65..];
        assert!(record.len() >= payload.len() + 1 + 16);

        // UA side: ECDH with the server's ephemeral public key from key_id.
        let as_public = P256Public::from_sec1_bytes(&key_id).unwrap();
        // Receiver holds a *static* UA secret key, so use the low-level ECDH
        // (elliptic-curve's EphemeralSecret cannot wrap an existing scalar).
        let shared = p256::elliptic_curve::ecdh::diffie_hellman(
            ua_secret.to_nonzero_scalar(),
            as_public.as_affine(),
        );
        let mut key_info = b"WebPush: info\0".to_vec();
        key_info.extend_from_slice(ua_public.as_bytes());
        key_info.extend_from_slice(&key_id);
        let mut ikm = [0u8; 32];
        hkdf::Hkdf::<Sha256>::new(Some(&auth), shared.raw_secret_bytes())
            .expand(&key_info, &mut ikm)
            .unwrap();
        let prk = hkdf::Hkdf::<Sha256>::new(Some(salt), &ikm);
        let mut cek = [0u8; 16];
        prk.expand(b"Content-Encoding: aes128gcm\0", &mut cek)
            .unwrap();
        let mut nonce = [0u8; 12];
        prk.expand(b"Content-Encoding: nonce\0", &mut nonce)
            .unwrap();

        let key: aes_gcm::Key<aes_gcm::Aes128Gcm> = cek.into();
        let cipher = <aes_gcm::Aes128Gcm as aes_gcm::KeyInit>::new(&key);
        let nonce_arr: aes_gcm::aead::Nonce<aes_gcm::Aes128Gcm> = nonce.into();
        let plaintext =
            <aes_gcm::Aes128Gcm as aes_gcm::aead::Aead>::decrypt(&cipher, &nonce_arr, record)
                .unwrap();
        assert_eq!(plaintext.last(), Some(&0x02u8)); // padding delimiter
        assert_eq!(&plaintext[..plaintext.len() - 1], payload);
    }
}
