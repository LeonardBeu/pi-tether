//! Unit tests for web push: store roundtrip, should_notify mapping, VAPID
//! keypair persistence, and the axum handlers. No network.

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::{Engine as _, engine::general_purpose::URL_SAFE as B64URL_PADDED};
use relay::push::should_notify;
use relay::push::store::PushStore;
use relay::{
    AppState, MeshAuthCache, MeshStore, PeerRegistry, PresenceManager, RoomManager,
    FirehoseMetrics, build_router,
};
use tower::ServiceExt;

/// Serializes tests that touch push env vars (they run in parallel threads).
static PUSH_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn b64url(s: &str) -> String {
    B64URL_PADDED.encode(s)
}

fn ct(json: &str) -> String {
    B64URL_PADDED.encode(json)
}

// ── Store roundtrip ──────────────────────────────────────────────────────

#[tokio::test]
async fn store_upsert_list_remove_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let store = PushStore::open(dir.path().join("push.db")).unwrap();

    let created = store
        .upsert_subscription("https://push.example/e1", "peer-a", "p256dh-1", "auth-1")
        .unwrap();
    assert!(created);

    // Same endpoint, different peer → update, not create.
    let created = store
        .upsert_subscription("https://push.example/e1", "peer-b", "p256dh-2", "auth-2")
        .unwrap();
    assert!(!created);
    let subs = store.list_for_peer("peer-b").unwrap();
    assert_eq!(subs.len(), 1);
    assert_eq!(subs[0].endpoint, "https://push.example/e1");
    assert_eq!(subs[0].p256dh, "p256dh-2");
    assert!(store.list_for_peer("peer-a").unwrap().is_empty());

    // A second endpoint for the same peer.
    store
        .upsert_subscription("https://push.example/e2", "peer-b", "p3", "a3")
        .unwrap();
    assert_eq!(store.list_for_peer("peer-b").unwrap().len(), 2);

    assert!(store.remove_subscription("https://push.example/e1").unwrap());
    assert!(!store.remove_subscription("https://push.example/e1").unwrap());
    assert_eq!(store.list_for_peer("peer-b").unwrap().len(), 1);

    // Persistence: reopen the same file, data survives.
    let store2 = PushStore::open(dir.path().join("push.db")).unwrap();
    assert_eq!(store2.list_for_peer("peer-b").unwrap().len(), 1);
}

// ── should_notify mapping ────────────────────────────────────────────────

#[test]
fn should_notify_maps_every_ct() {
    let dest = "peer-xyz";

    // agent_done → "Turn complete".
    let p = should_notify(dest, None, &ct(r#"{"type":"agent_done"}"#)).unwrap();
    assert_eq!(p.body, "Turn complete");
    assert_eq!(p.title, "Pi Tether");
    assert_eq!(p.tag, "peer:peer-xyz");

    // extension_ui_request with an interactive method → title, then the
    // first question text, then the generic fallback.
    let p = should_notify(dest, None, &ct(r#"{"type":"extension_ui_request","method":"select","title":"Pick one"}"#)).unwrap();
    assert_eq!(p.body, "Pick one");
    assert_eq!(p.tag, "peer:peer-xyz");
    let p = should_notify(dest, None, &ct(r#"{"type":"extension_ui_request","method":"confirm","questions":[{"question":"Delete everything?"}]}"#)).unwrap();
    assert_eq!(p.body, "Delete everything?");
    let p = should_notify(dest, None, &ct(r#"{"type":"extension_ui_request","method":"input"}"#)).unwrap();
    assert_eq!(p.body, "Pi is asking you something");
    let p = should_notify(dest, None, &ct(r#"{"type":"extension_ui_request","method":"editor","title":"Edit this"}"#)).unwrap();
    assert_eq!(p.body, "Edit this");
    // A non-interactive method (e.g. a status `notify`) stays silent.
    assert!(should_notify(dest, None, &ct(r#"{"type":"extension_ui_request","method":"notify","title":"hi"}"#)).is_none());

    // Everything else is silent: messages, tool results, streaming chunks,
    // unknown types, and malformed payloads.
    for frame in [
        r#"{"type":"agent_message","text":"hello\nworld"}"#,
        r#"{"type":"user_input","text":"go"}"#,
        r#"{"type":"tool_result","tool_call_id":"tc_1","result":"ok"}"#,
        r#"{"type":"thinking_chunk"}"#,
        r#"{"type":"agent_chunk"}"#,
        r#"{"type":"tool_request"}"#,
        r#"{"type":"future_thing"}"#,
        "not json at all",
    ] {
        assert!(
            should_notify(dest, None, &ct(frame)).is_none(),
            "{frame} must not notify"
        );
    }

    // invalid base64 ct → no payload (cannot parse).
    assert!(should_notify(dest, None, "!!!not-base64!!!").is_none());
}

#[test]
fn should_notify_tag_is_per_room_and_truncates_utf8_safely() {
    let dest = "peer-xyz";

    // The tag is constant per (sender, room): different kinds and frame
    // ids in the same room share one tag, so the newest push replaces the
    // previous one instead of stacking. Different rooms get different
    // tags; no room falls back to `peer:<sender>`.
    let p = should_notify(
        dest,
        Some("room-1"),
        &ct(r#"{"type":"extension_ui_request","method":"select","title":"Pick one","id":"req_7"}"#),
    )
    .unwrap();
    assert_eq!(p.tag, "peer:peer-xyz:room-1");
    let p = should_notify(
        dest,
        Some("room-1"),
        &ct(r#"{"type":"agent_done","in_reply_to":"turn_3"}"#),
    )
    .unwrap();
    assert_eq!(p.tag, "peer:peer-xyz:room-1");
    let p = should_notify(
        dest,
        Some("room-2"),
        &ct(r#"{"type":"agent_done","in_reply_to":"turn_3"}"#),
    )
    .unwrap();
    assert_eq!(p.tag, "peer:peer-xyz:room-2");
    let p = should_notify(
        dest,
        None,
        &ct(r#"{"type":"agent_done","in_reply_to":"turn_3"}"#),
    )
    .unwrap();
    assert_eq!(p.tag, "peer:peer-xyz");

    // I1: a multi-byte question longer than the sender's plaintext cap is cut
    // at a char boundary; the serialized payload then fits and stays valid UTF-8.
    // (STANDARD base64 — should_notify decodes with it, and emoji bytes can
    // contain +// that URL_SAFE would mis-encode.)
    let long = "🎛é".repeat(2000); // 3+2 bytes per char, ~10000 bytes
    let frame = format!(r#"{{"type":"extension_ui_request","method":"input","title":"{}"}}"#, long);
    let p = should_notify(
        dest,
        None,
        &base64::engine::general_purpose::STANDARD.encode(frame),
    )
    .unwrap();
    let json = serde_json::json!({"title": p.title, "body": p.body, "tag": p.tag}).to_string();
    assert!(
        json.len() <= 4096 - 86 - 16 - 1,
        "serialized payload must fit the sender cap, got {}",
        json.len()
    );
    assert!(!p.body.is_empty(), "body must not truncate to nothing");
    assert!(p.body.is_char_boundary(p.body.len()));
    assert_eq!(std::str::from_utf8(p.body.as_bytes()).unwrap(), p.body);
}

// ── VAPID keypair ────────────────────────────────────────────────────────

#[test]
fn vapid_keypair_persist_reload() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("push.db");

    let store = PushStore::open(&path).unwrap();
    let keys1 = store.get_or_create_vapid().unwrap();
    let keys2 = store.get_or_create_vapid().unwrap();
    assert_eq!(keys1, keys2);

    // Reload from the same file → same keypair.
    let store2 = PushStore::open(&path).unwrap();
    let keys3 = store2.get_or_create_vapid().unwrap();
    assert_eq!(keys1, keys3);

    // A different store gets a different keypair.
    let store3 = PushStore::open(dir.path().join("push2.db")).unwrap();
    assert_ne!(keys1, store3.get_or_create_vapid().unwrap());

    // Public key is a 65-byte uncompressed P-256 point (0x04 prefix), and the
    // b64url-encoded form round-trips.
    let encoded = B64URL_PADDED.encode(keys1.public);
    let decoded = B64URL_PADDED
        .decode(encoded)
        .unwrap();
    assert_eq!(decoded.len(), 65);
    assert_eq!(decoded[0], 0x04);
}

// ── Handlers ─────────────────────────────────────────────────────────────

fn test_state() -> AppState {
    AppState {
        registry: Arc::new(PeerRegistry::new(
            Arc::new(PresenceManager::new()),
            Arc::new(RoomManager::new()),
            Arc::new(FirehoseMetrics::new()),
        )),
        presence: Arc::new(PresenceManager::new()),
        rooms: Arc::new(RoomManager::new()),
        mesh: Arc::new(MeshStore::open_in_memory().unwrap()),
        mesh_auth: Arc::new(MeshAuthCache::new()),
        metrics: Arc::new(FirehoseMetrics::new()),
        push: Arc::new(PushStore::open_in_memory().unwrap()),
        push_sender: Arc::new(relay::push::sender::OverrideSender::new(
            "http://127.0.0.1:9".into(),
        )),
        web_dir: None,
        cors_origins: Vec::new(),
    }
}

#[tokio::test]
async fn push_test_404_when_override_env_unset() {
    // The gate reads the env at request time; clear it so the ambient shell
    // env can't flip the assertion (no other test touches this var).
    // unsafe: single-threaded test process, no other test touches this var.
    unsafe { std::env::remove_var("PITETHER_PUSH_ENDPOINT_OVERRIDE") };
    let app = build_router(test_state());
    let resp = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/push-test?peer_id=peer-a")
                .body(Body::from(r#"{"type":"agent_message","text":"hi"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
}

async fn body_json(resp: axum::response::Response) -> serde_json::Value {
    let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn push_handlers_roundtrip() {
    let _lock = PUSH_ENV_LOCK.lock().unwrap();
    let app = build_router(test_state());

    // GET /push/vapid → 65-byte uncompressed point.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/push/vapid")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let json = body_json(resp).await;
    let pubkey = json["pubkey"].as_str().unwrap();
    let decoded = B64URL_PADDED
        .decode(pubkey)
        .unwrap();
    assert_eq!(decoded.len(), 65);
    assert_eq!(decoded[0], 0x04);

    // PUT /push/subscribe → created true, then false on re-subscribe.
    let sub = |endpoint: &str, peer: &str| {
        serde_json::json!({
            "peer_id": peer,
            "endpoint": endpoint,
            "keys": {"p256dh": b64url("aa"), "auth": b64url("bb")},
        })
    };
    let put = |v: serde_json::Value| {
        Request::builder()
            .method("PUT")
            .uri("/push/subscribe")
            .header("content-type", "application/json")
            .body(Body::from(v.to_string()))
            .unwrap()
    };
    let resp = app
        .clone()
        .oneshot(put(sub("https://push.example/e1", "peer-a")))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let json = body_json(resp).await;
    assert_eq!(json["ok"], true);
    assert_eq!(json["created"], true);

    let resp = app
        .clone()
        .oneshot(put(sub("https://push.example/e1", "peer-a")))
        .await
        .unwrap();
    assert_eq!(body_json(resp).await["created"], false);

    // GET /push/subscriptions/:peer_id.
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/push/subscriptions/peer-a")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let json = body_json(resp).await;
    assert_eq!(json["subscriptions"].as_array().unwrap().len(), 1);
    assert_eq!(json["subscriptions"][0]["endpoint"], "https://push.example/e1");
    assert_eq!(json["subscriptions"][0]["peer_id"], "peer-a");

    // DELETE /push/unsubscribe → removed true, then false.
    let delete = |endpoint: &str| {
        Request::builder()
            .method("DELETE")
            .uri("/push/unsubscribe")
            .header("content-type", "application/json")
            .body(Body::from(serde_json::json!({"endpoint": endpoint}).to_string()))
            .unwrap()
    };
    let resp = app
        .clone()
        .oneshot(delete("https://push.example/e1"))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(body_json(resp).await["removed"], true);

    let resp = app
        .oneshot(delete("https://push.example/e1"))
        .await
        .unwrap();
    assert_eq!(body_json(resp).await["removed"], false);
}

// ── Proof-of-possession signatures (Fix 3) ───────────────────────────────

use base64::engine::general_purpose::STANDARD as B64_STD;
use ed25519_dalek::{Signer, SigningKey};

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

fn canonical_push_bytes(peer_id: &str, endpoint: &str, ts: i64) -> Vec<u8> {
    let mut v = b"pitether-push-v1".to_vec();
    v.extend_from_slice(peer_id.as_bytes());
    v.extend_from_slice(endpoint.as_bytes());
    v.extend_from_slice(ts.to_string().as_bytes());
    v
}

fn sign_push(sk: &SigningKey, peer_id: &str, endpoint: &str, ts: i64) -> String {
    B64_STD.encode(sk.sign(&canonical_push_bytes(peer_id, endpoint, ts)).to_bytes())
}

fn put_sub(peer_id: &str, endpoint: &str, ts: Option<i64>, sig: Option<String>) -> axum::http::Request<Body> {
    let mut v = serde_json::json!({
        "peer_id": peer_id,
        "endpoint": endpoint,
        "keys": {"p256dh": b64url("aa"), "auth": b64url("bb")},
    });
    if let Some(ts) = ts { v["ts"] = serde_json::json!(ts); }
    if let Some(sig) = sig { v["sig"] = serde_json::json!(sig); }
    Request::builder()
        .method("PUT")
        .uri("/push/subscribe")
        .header("content-type", "application/json")
        .body(Body::from(v.to_string()))
        .unwrap()
}

#[tokio::test]
async fn push_subscribe_valid_sig_ok() {
    let sk = SigningKey::generate(&mut rand::thread_rng());
    let peer_id = B64_STD.encode(sk.verifying_key().to_bytes());
    let endpoint = "https://push.example/valid";
    let ts = now_secs();
    let sig = sign_push(&sk, &peer_id, endpoint, ts);

    let app = build_router(test_state());
    let resp = app.oneshot(put_sub(&peer_id, endpoint, Some(ts), Some(sig))).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(body_json(resp).await["ok"], true);
}

#[tokio::test]
async fn push_subscribe_wrong_key_sig_401() {
    let sk = SigningKey::generate(&mut rand::thread_rng());
    let other = SigningKey::generate(&mut rand::thread_rng());
    let peer_id = B64_STD.encode(sk.verifying_key().to_bytes());
    let endpoint = "https://push.example/wrongkey";
    let ts = now_secs();
    // Signed with the WRONG key, presented as peer_id's.
    let sig = sign_push(&other, &peer_id, endpoint, ts);

    let app = build_router(test_state());
    let resp = app.oneshot(put_sub(&peer_id, endpoint, Some(ts), Some(sig))).await.unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn push_subscribe_stale_ts_401() {
    let sk = SigningKey::generate(&mut rand::thread_rng());
    let peer_id = B64_STD.encode(sk.verifying_key().to_bytes());
    let endpoint = "https://push.example/stale";
    let ts = now_secs() - 700; // outside the ±10 min window
    let sig = sign_push(&sk, &peer_id, endpoint, ts);

    let app = build_router(test_state());
    let resp = app.oneshot(put_sub(&peer_id, endpoint, Some(ts), Some(sig))).await.unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn push_subscribe_unsigned_accepted_by_default() {
    let _lock = PUSH_ENV_LOCK.lock().unwrap();
    // Rollout window: unsigned requests pass (warn logged) unless strict.
    // unsafe: test-local env manipulation; no other test reads this var.
    unsafe { std::env::remove_var("PITETHER_PUSH_REQUIRE_SIG") };
    let peer_id = B64_STD.encode([7u8; 32]);
    let app = build_router(test_state());
    let resp = app
        .oneshot(put_sub(&peer_id, "https://push.example/unsigned", None, None))
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
}

#[tokio::test]
async fn push_subscribe_unsigned_401_when_strict() {
    let _lock = PUSH_ENV_LOCK.lock().unwrap();
    unsafe { std::env::set_var("PITETHER_PUSH_REQUIRE_SIG", "1") };
    let peer_id = B64_STD.encode([8u8; 32]);
    let app = build_router(test_state());
    let resp = app
        .oneshot(put_sub(&peer_id, "https://push.example/strict", None, None))
        .await
        .unwrap();
    unsafe { std::env::remove_var("PITETHER_PUSH_REQUIRE_SIG") };
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
}
