//! Web push notifications (self-hosted VAPID).
//!
//! When a routed frame's destination peer has stored browser subscriptions
//! (and no live relay connection), the relay sends a web-push to the owner's
//! browser. Subscription existence is the Pi-vs-app discriminator: only app
//! users subscribe from a browser.
//!
//! `PITETHER_PUSH_ENDPOINT_OVERRIDE=<url>` swaps the real RFC 8291 encrypted
//! send for a plain JSON POST to that url (deterministic local tests).

use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD as B64};

pub mod handler;
pub mod sender;
pub mod store;

use sender::PushSender;
use store::PushStore;

/// The notification payload shape the web client expects:
/// `{"title":"Pi Tether","body":"<line>","tag":"peer:<dest>"}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushPayload {
    pub title: String,
    pub body: String,
    pub tag: String,
}

impl PushPayload {
    pub fn to_json(&self, dest_peer: &str) -> serde_json::Value {
        serde_json::json!({
            "title": self.title,
            "body": self.body,
            "tag": format!("peer:{dest_peer}"),
        })
    }
}

const DEFAULT_BODY: &str = "New activity from your Pi";
const MAX_BODY_CHARS: usize = 120;

/// One-line body text: strip newlines, truncate to 120 chars.
fn clean_text(text: &str) -> String {
    let collapsed = text.replace(['\n', '\r'], " ");
    collapsed.chars().take(MAX_BODY_CHARS).collect()
}

/// Pure decision: map a routed frame's inner JSON `ct` (base64 of JSON) to a
/// push payload, or `None` when the frame type must not notify.
pub fn should_notify(dest_peer: &str, ct: &str) -> Option<PushPayload> {
    let decoded = B64.decode(ct).ok()?;
    // Undecodable base64 → no payload; but valid base64 that isn't JSON (or
    // has an unknown type) still notifies with the default body.
    let frame: serde_json::Value = serde_json::from_slice(&decoded).unwrap_or_default();
    let tag = format!("peer:{dest_peer}");
    let body = match frame.get("type").and_then(serde_json::Value::as_str) {
        Some("agent_message") | Some("user_input") => {
            let text = frame.get("text").and_then(serde_json::Value::as_str).unwrap_or("");
            let cleaned = clean_text(text);
            if cleaned.is_empty() {
                DEFAULT_BODY.to_string()
            } else if frame["type"] == "user_input" {
                // Truncate the "You: " line as a whole.
                let full = format!("You: {cleaned}");
                full.chars().take(MAX_BODY_CHARS).collect()
            } else {
                cleaned
            }
        }
        Some("tool_result") => {
            let name = frame
                .get("tool_call_id")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("tool");
            format!("Tool {name} finished")
        }
        Some("extension_ui_request") => match frame.get("method").and_then(serde_json::Value::as_str) {
            Some("select") | Some("confirm") => frame
                .get("title")
                .and_then(serde_json::Value::as_str)
                .filter(|t| !t.is_empty())
                .unwrap_or("Pi is asking you something").to_string(),
            _ => DEFAULT_BODY.to_string(),
        },
        Some("thinking_chunk") | Some("agent_chunk") | Some("agent_done") | Some("tool_request") => {
            return None;
        }
        _ => DEFAULT_BODY.to_string(),
    };
    Some(PushPayload {
        title: "Pi Tether".into(),
        body: body.into(),
        tag,
    })
}

/// Spawns the notification send off the routing hot path: looks up the
/// destination peer's subscriptions inside the task (no mutex held across
/// the network) and sends to each.
pub fn spawn_notify(
    store: Arc<PushStore>,
    sender: Arc<dyn PushSender>,
    dest_peer: String,
    payload: PushPayload,
) {
    tokio::spawn(async move {
        let subs = match store.list_for_peer(&dest_peer) {
            Ok(subs) => subs,
            Err(e) => {
                tracing::warn!(%dest_peer, "push: subscription lookup failed: {e}");
                return;
            }
        };
        if subs.is_empty() {
            return;
        }
        let json = payload.to_json(&dest_peer);
        for sub in &subs {
            let sender = sender.clone();
            let sub = sub.clone();
            let json = json.clone();
            tokio::spawn(async move {
                if let Err(e) = sender.send(&sub, &json).await {
                    tracing::warn!(endpoint = %sub.endpoint, "push send failed: {e}");
                }
            });
        }
    });
}
