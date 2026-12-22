use base64::{Engine as _, engine::general_purpose::{URL_SAFE as B64URL_PADDED, URL_SAFE_NO_PAD as B64URL}};
use futures_util::future::BoxFuture;
use p256::{
    ecdh::EphemeralSecret,
    ecdsa::{signature::hazmat::PrehashSigner, SigningKey},
    EncodedPoint,
    PublicKey as P256Public,
};
use sha2::{Digest as _, Sha256};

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

/// Real web-push: RFC 8291 aes128gcm payload encryption + VAPID JWT (ES256),
/// sent via reqwest. VAPID JWT expiry is capped at 24h.
pub struct WebPushSender {
    vapid: VapidKeys,
    client: reqwest::Client,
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
            client: reqwest::Client::new(),
        }
    }

    fn vapid_jwt(&self, audience: &str) -> Result<String, String> {
        let signing_key = SigningKey::from_slice(&self.vapid.private)
            .map_err(|e| format!("vapid key: {e}"))?;
        let mut header = serde_json::json!({
            "typ": "JWT",
            "alg": "ES256",
            "aud": audience,
        });
        if let serde_json::Value::Object(map) = &mut header {
            map.insert(
                "exp".into(),
                serde_json::Value::from(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs() + 86_400)
                        .unwrap_or(86_400),
                ),
            );
        }
        let enc = |v: &serde_json::Value| {
            B64URL
                .encode(serde_json::to_vec(v).unwrap_or_default())
                .to_string()
        };
        let signing_input = format!("{}.{}", enc(&header), enc(&serde_json::json!({})));
        let signature: p256::ecdsa::Signature = signing_key
            .sign_prehash(&Sha256::digest(signing_input.as_bytes()))
            .map_err(|e| format!("sign vapid jwt: {e}"))?;
        // ES256: raw R||S, each 32 bytes zero-padded.
        let mut raw = Vec::with_capacity(64);
        raw.extend_from_slice(&signature.r().to_bytes());
        raw.extend_from_slice(&signature.s().to_bytes());
        Ok(format!("{signing_input}.{}", B64URL.encode(raw)))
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
    hkdf::Hkdf::<Sha256>::new(Some(&auth_secret), &shared)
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

        let key: aes_gcm::Key<aes_gcm::Aes128Gcm> = cek.try_into().unwrap();
        let cipher = <aes_gcm::Aes128Gcm as aes_gcm::KeyInit>::new(&key);
        let nonce_arr: aes_gcm::aead::Nonce<aes_gcm::Aes128Gcm> = nonce.try_into().unwrap();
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
