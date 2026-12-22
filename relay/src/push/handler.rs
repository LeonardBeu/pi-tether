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
}

/// POST /push-test?peer_id=X — harness-only injection: base64 the plain
/// inner-JSON body and run the same notify pipeline as the offline drop.
/// 404 unless PITETHER_PUSH_ENDPOINT_OVERRIDE is set (test-only gate).
pub async fn push_test(
    State(push): State<Arc<PushStore>>,
    State(sender): State<Arc<dyn PushSender>>,
    Query(q): Query<PushTestQuery>,
    body: String,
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
    let ct = B64.encode(body.as_bytes());
    match should_notify(&q.peer_id, &ct) {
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
