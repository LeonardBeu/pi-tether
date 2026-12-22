use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD as B64, URL_SAFE as B64URL_PADDED},
};
use serde::Deserialize;

use super::sender::PushSender;
use super::store::PushStore;
use super::{should_notify, spawn_notify};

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
    if req.endpoint.is_empty() || req.peer_id.is_empty() || req.keys.p256dh.is_empty() || req.keys.auth.is_empty() {
        return bad_request("peer_id, endpoint and keys must be non-empty");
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
}

/// DELETE /push/unsubscribe.
pub async fn unsubscribe(
    State(store): State<Arc<PushStore>>,
    Json(req): Json<UnsubscribeRequest>,
) -> Response {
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
const KNOWN_PUSH_TYPES: [&str; 8] = [
    "agent_message",
    "user_input",
    "tool_result",
    "extension_ui_request",
    "agent_done",
    "thinking_chunk",
    "agent_chunk",
    "tool_request",
];

/// Default frame per ct for an empty body.
fn default_fixture(ct: &str) -> serde_json::Value {
    match ct {
        "agent_message" => serde_json::json!({"type": "agent_message", "text": "push test"}),
        "user_input" => serde_json::json!({"type": "user_input", "text": "push test"}),
        "tool_result" => serde_json::json!({"type": "tool_result", "name": "bash", "result": "ok"}),
        "extension_ui_request" => serde_json::json!({"type": "extension_ui_request", "method": "select", "title": "Pick one"}),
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
            None => {
                return bad_request("empty body requires a type (query param or JSON body)")
            }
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
    let ct_name = frame.get("type").and_then(serde_json::Value::as_str).unwrap_or("");
    if !KNOWN_PUSH_TYPES.contains(&ct_name) {
        return bad_request(format!("unknown push type: {ct_name}"));
    }
    let encoded = serde_json::to_vec(&frame)
        .map(|bytes| B64.encode(bytes))
        .unwrap_or_default();
    match should_notify(&q.peer_id, &encoded) {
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
