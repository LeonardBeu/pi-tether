use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD as B64, URL_SAFE as B64URL_PADDED},
};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;

use crate::identity::decode_ed25519_public_key;

use super::sender::PushSender;
use super::store::PushStore;
use super::{should_notify, spawn_notify};

/// Counter of unsigned push calls accepted during the rollout window (logged
/// in the warn line; "metric-ish" — flip PITETHER_PUSH_REQUIRE_SIG=1 to end it).
static UNSIGNED_PUSH_COUNT: AtomicU64 = AtomicU64::new(0);

/// Domain-separation prefix for push proof-of-possession signatures.
const PUSH_SIG_DOMAIN: &[u8] = b"pitether-push-v1";

/// Replay window for push signatures: ±10 minutes around now.
/// shortcut: replay within ±10 min is accepted — endpoint URL rotation is
/// the nonce here; tighten to single-use nonces only if abuse shows up.
const PUSH_SIG_WINDOW_SECS: i64 = 600;

/// Canonical bytes signed by the client:
/// `b"pitether-push-v1" || peer_id || endpoint || ts` (ts as decimal string).
fn canonical_push_bytes(peer_id: &str, endpoint: &str, ts: i64) -> Vec<u8> {
    let mut v = PUSH_SIG_DOMAIN.to_vec();
    v.extend_from_slice(peer_id.as_bytes());
    v.extend_from_slice(endpoint.as_bytes());
    v.extend_from_slice(ts.to_string().as_bytes());
    v
}

fn require_push_sig() -> bool {
    std::env::var("PITETHER_PUSH_REQUIRE_SIG")
        .map(|v| v == "1")
        .unwrap_or(false)
}

fn unauthorized(msg: impl std::fmt::Display) -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(serde_json::json!({ "ok": false, "error": msg.to_string() })),
    )
        .into_response()
}

/// Proof-of-possession check for push subscribe/unsubscribe.
///
/// With `ts`+`sig`: verify an Ed25519 signature over the canonical bytes
/// against peer_id's pubkey (same b64 pubkey / b64 sig formats as mesh),
/// rejecting ts outside ±10 min. Without both: accepted during the rollout
/// window with a warn (counter included) unless PITETHER_PUSH_REQUIRE_SIG=1.
fn check_push_auth(
    peer_id: Option<&str>,
    endpoint: &str,
    ts: Option<i64>,
    sig: Option<String>,
) -> Result<(), String> {
    match (ts, sig) {
        (Some(ts), Some(sig)) => {
            let peer_id = peer_id.ok_or("sig requires peer_id")?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            if (now - ts).abs() > PUSH_SIG_WINDOW_SECS {
                return Err("ts outside ±10 min window".to_string());
            }
            let pk = decode_ed25519_public_key(peer_id)
                .map_err(|_| "peer_id is not a valid base64 pubkey".to_string())?;
            let vk = VerifyingKey::from_bytes(&pk)
                .map_err(|_| "peer_id is not an Ed25519 key".to_string())?;
            let sig_bytes: [u8; 64] = B64
                .decode(&sig)
                .map_err(|_| "sig is not valid base64".to_string())?
                .try_into()
                .map_err(|_| "sig is not 64 bytes".to_string())?;
            vk.verify_strict(
                &canonical_push_bytes(peer_id, endpoint, ts),
                &Signature::from_bytes(&sig_bytes),
            )
            .map_err(|_| "signature verification failed".to_string())
        }
        (None, None) => {
            if require_push_sig() {
                return Err("signed proof-of-possession required".to_string());
            }
            let n = UNSIGNED_PUSH_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
            tracing::warn!(
                count = n,
                "unsigned push call accepted (rollout window; set PITETHER_PUSH_REQUIRE_SIG=1 for strict)"
            );
            Ok(())
        }
        _ => Err("ts and sig must be provided together".to_string()),
    }
}

fn bad_request(msg: impl std::fmt::Display) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({ "ok": false, "error": msg.to_string() })),
    )
        .into_response()
}

/// GET /push/vapid — the VAPID public key (base64url, padded), loadable by
/// Chromium's `applicationServerKey`.
pub async fn get_vapid(State(store): State<Arc<PushStore>>) -> Response {
    match store.get_or_create_vapid() {
        Ok(keys) => (
            StatusCode::OK,
            Json(serde_json::json!({ "pubkey": B64URL_PADDED.encode(keys.public) })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
pub struct SubscribeRequest {
    pub peer_id: String,
    pub endpoint: String,
    pub keys: KeysRequest,
    /// Unix seconds + Ed25519 sig over the canonical bytes (see check_push_auth).
    /// Both optional during the rollout window; required when strict.
    pub ts: Option<i64>,
    pub sig: Option<String>,
}

#[derive(Deserialize)]
pub struct KeysRequest {
    pub p256dh: String,
    pub auth: String,
}

/// PUT /push/subscribe — upsert keyed by endpoint.
pub async fn subscribe(
    State(store): State<Arc<PushStore>>,
    Json(req): Json<SubscribeRequest>,
) -> Response {
    if req.endpoint.is_empty()
        || req.peer_id.is_empty()
        || req.keys.p256dh.is_empty()
        || req.keys.auth.is_empty()
    {
        return bad_request("peer_id, endpoint and keys must be non-empty");
    }
    if let Err(e) = check_push_auth(Some(&req.peer_id), &req.endpoint, req.ts, req.sig.clone()) {
        return unauthorized(e);
    }
    match store.upsert_subscription(
        &req.endpoint,
        &req.peer_id,
        &req.keys.p256dh,
        &req.keys.auth,
    ) {
        Ok(created) => (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "created": created })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
pub struct UnsubscribeRequest {
    pub endpoint: String,
    #[serde(default)]
    pub peer_id: Option<String>,
    #[serde(default)]
    pub ts: Option<i64>,
    #[serde(default)]
    pub sig: Option<String>,
}

/// DELETE /push/unsubscribe.
pub async fn unsubscribe(
    State(store): State<Arc<PushStore>>,
    Json(req): Json<UnsubscribeRequest>,
) -> Response {
    if let Err(e) = check_push_auth(
        req.peer_id.as_deref(),
        &req.endpoint,
        req.ts,
        req.sig.clone(),
    ) {
        return unauthorized(e);
    }
    match store.remove_subscription(&req.endpoint) {
        Ok(removed) => (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "removed": removed })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
pub struct PushTestQuery {
    pub peer_id: String,
    /// Frame type when the body carries none (empty body → default fixture).
    pub r#type: Option<String>,
}

/// Types the notify pipeline understands; anything else is a 400 here
/// (production keeps its lenient default-body behaviour).
const KNOWN_PUSH_TYPES: [&str; 9] = [
    "agent_message",
    "user_input",
    "tool_result",
    "extension_ui_request",
    "agent_done",
    "thinking_chunk",
    "agent_chunk",
    "tool_request",
    "agent_notify",
];

/// Default frame per ct for an empty body.
fn default_fixture(ct: &str) -> serde_json::Value {
    match ct {
        "agent_message" => serde_json::json!({"type": "agent_message", "text": "push test"}),
        "user_input" => serde_json::json!({"type": "user_input", "text": "push test"}),
        "tool_result" => serde_json::json!({"type": "tool_result", "name": "bash", "result": "ok"}),
        "extension_ui_request" => {
            serde_json::json!({"type": "extension_ui_request", "method": "select", "title": "Pick one"})
        }
        "agent_notify" => {
            serde_json::json!({"type": "agent_notify", "id": "push-test-1", "message": "push test"})
        }
        _ => serde_json::json!({"type": ct}),
    }
}

/// POST /push-test?peer_id=X[&type=<ct>] — harness-only injection: base64 the
/// inner-JSON frame and run the same notify pipeline as the offline drop.
/// Body (application/json): a flat frame `{"type":..., ...}` or a wrapper
/// `{"type":"<ct>", "payload":{...}}` (payload fields are flattened into the
/// frame); empty body + `type` query → the default fixture for that ct.
/// 404 unless PITETHER_PUSH_ENDPOINT_OVERRIDE is set (test-only gate).
pub async fn push_test(
    State(push): State<Arc<PushStore>>,
    State(sender): State<Arc<dyn PushSender>>,
    Query(q): Query<PushTestQuery>,
    body: Option<Json<serde_json::Value>>,
) -> Response {
    let override_set = std::env::var("PITETHER_PUSH_ENDPOINT_OVERRIDE")
        .ok()
        .filter(|s| !s.is_empty())
        .is_some();
    if !override_set {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "ok": false, "error": "not found" })),
        )
            .into_response();
    }
    let frame: serde_json::Value = match body {
        None => match q.r#type.as_deref() {
            Some(ct) => default_fixture(ct),
            None => return bad_request("empty body requires a type (query param or JSON body)"),
        },
        Some(Json(parsed)) => {
            let obj = match parsed.as_object() {
                Some(o) => o,
                None => return bad_request("body must be a JSON object"),
            };
            let ct = obj
                .get("type")
                .and_then(serde_json::Value::as_str)
                .or(q.r#type.as_deref());
            let ct = match ct {
                Some(ct) => ct,
                None => return bad_request("body must carry a \"type\" field"),
            };
            // Wrapper shape {"type": ct, "payload": {...}} → flatten payload in.
            match obj.get("payload").and_then(serde_json::Value::as_object) {
                Some(payload) => {
                    let mut frame = serde_json::Map::new();
                    frame.insert("type".into(), serde_json::json!(ct));
                    frame.extend(payload.clone());
                    serde_json::Value::Object(frame)
                }
                None => parsed,
            }
        }
    };
    let ct_name = frame
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    if !KNOWN_PUSH_TYPES.contains(&ct_name) {
        return bad_request(format!("unknown push type: {ct_name}"));
    }
    let encoded = serde_json::to_vec(&frame)
        .map(|bytes| B64.encode(bytes))
        .unwrap_or_default();
    match should_notify(&q.peer_id, None, &encoded) {
        Some(payload) => {
            spawn_notify(push, sender, q.peer_id.clone(), payload);
            (StatusCode::OK, Json(serde_json::json!({ "ok": true }))).into_response()
        }
        None => (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "notified": false })),
        )
            .into_response(),
    }
}

/// GET /push/subscriptions/:peer_id — stored subscriptions for a peer
/// (harness assertion endpoint).
pub async fn list_subscriptions(
    State(store): State<Arc<PushStore>>,
    Path(peer_id): Path<String>,
) -> Response {
    match store.list_for_peer(&peer_id) {
        Ok(subs) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "subscriptions": subs.iter().map(|s| serde_json::json!({
                    "endpoint": s.endpoint,
                    "peer_id": s.peer_id,
                })).collect::<Vec<_>>()
            })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": e.to_string() })),
        )
            .into_response(),
    }
}
