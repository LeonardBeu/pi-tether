use base64::{Engine as _, engine::general_purpose::{URL_SAFE as B64URL_PADDED, URL_SAFE_NO_PAD as B64URL}};
use futures_util::future::BoxFuture;
use p256::{
    ecdh::EphemeralSecret,
    ecdsa::{signature::hazmat::PrehashSigner, SigningKey},
    EncodedPoint,
    PublicKey as P256Public,
};
use sha2::{Digest as _, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;

use super::store::{PushSubscription, VapidKeys};

/// Decodes base64url with or without padding (contract input uses padded
/// b64url; be lenient).
fn b64url_decode(s: &str) -> Result<Vec<u8>, String> {
    B64URL_PADDED
        .decode(s.trim_end_matches('='))
        .or_else(|_| B64URL.decode(s))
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

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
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
        if let Ok(cache) = self.jwt_cache.lock() {
            if let Some((jwt, exp)) = cache.get(audience) {
                if *exp > now {
                    return Ok(jwt.clone());
                }
            }
        }
        let jwt = build_vapid_jwt(&self.vapid.private, &self.vapid_sub, audience, now)?;
        if let Ok(mut cache) = self.jwt_cache.lock() {
            cache.insert(audience.to_string(), (jwt.clone(), now + JWT_TTL_SECS));
        }
        Ok(jwt)
    }
}

/// Builds the aes128gcm payload per RFC 8291 and returns (body, key_id).
fn encrypt_rfc8291(sub: &PushSubscription, payload: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
    let ua_public = b64url_decode(&sub.p256dh)?;
    if ua_public.len() != 65 {
        return Err("p256dh is not a 65-byte uncompressed point".into());
    }
    let auth_secret = b64url_decode(&sub.auth)?;
    if auth_secret.is_empty() {
        return Err("auth secret is empty".into());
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

    // RFC 8188 header: salt || rs || idlen || keyid.
    let record_size: u32 = if ciphertext.len() <= 4080 {
        4096
    } else {
        ciphertext.len().try_into().unwrap_or(u32::MAX)
    };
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
            let url = reqwest::Url::parse(&sub.endpoint)
                .map_err(|e| format!("invalid endpoint: {e}"))?;
            let audience = format!(
                "{}://{}{}",
                url.scheme(),
                url.host_str().ok_or("endpoint has no host")?,
                url.port_or_known_default()
                    .map(|p| format!(":{p}"))
                    .unwrap_or_default()
            );
            let jwt = self.vapid_jwt(&audience)?;
            let payload_str = serde_json::to_string(payload)
                .map_err(|e| format!("serialize payload: {e}"))?;
            let (body, key_id) = encrypt_rfc8291(sub, payload_str.as_bytes())?;
            let p256dh_header = format!(
                "p256dh={}; auth={}",
                B64URL_PADDED.encode(b64url_decode(&sub.p256dh)?),
                B64URL_PADDED.encode(b64url_decode(&sub.auth)?),
            );
            let resp = self
                .client
                .post(&sub.endpoint)
                .header("ttl", "86400")
                .header("content-encoding", "aes128gcm")
                .header("encryption", "keyid")
                .header("crypto-key", p256dh_header)
                .header("authorization", format!("vapid t={jwt}, k={}", B64URL_PADDED.encode(key_id)))
                .body(body)
                .send()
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
    use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64NP;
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
        assert_eq!(
            WebPushSender::new(test_keys()).vapid_sub,
            DEFAULT_VAPID_SUB
        );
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
        prk.expand(b"Content-Encoding: aes128gcm\0", &mut cek).unwrap();
        let mut nonce = [0u8; 12];
        prk.expand(b"Content-Encoding: nonce\0", &mut nonce).unwrap();

        let key: aes_gcm::Key<aes_gcm::Aes128Gcm> = cek.into();
        let cipher = <aes_gcm::Aes128Gcm as aes_gcm::KeyInit>::new(&key);
        let nonce_arr: aes_gcm::aead::Nonce<aes_gcm::Aes128Gcm> = nonce.into();
        let plaintext = <aes_gcm::Aes128Gcm as aes_gcm::aead::Aead>::decrypt(
            &cipher,
            &nonce_arr,
            record,
        )
        .unwrap();
        assert_eq!(plaintext.last(), Some(&0x02u8)); // padding delimiter
        assert_eq!(&plaintext[..plaintext.len() - 1], payload);
    }
}
