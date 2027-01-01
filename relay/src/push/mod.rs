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
/// `{"title":"Pi Tether","body":"<line>","tag":"peer:<sender>:<room>"}`.
/// The tag is constant per sender chat (sender peer + sender room), so
/// the browser replaces the previous notification for that chat with the
/// newest one instead of stacking one per turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushPayload {
    pub title: String,
    pub body: String,
    pub tag: String,
}

impl PushPayload {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "title": self.title,
            "body": self.body,
            "tag": self.tag,
        })
    }
}

/// First non-empty question text from `questions[0]` (`question` or `prompt`).
fn first_question_text(frame: &serde_json::Value) -> Option<String> {
    let q = frame.get("questions")?.get(0)?;
    ["question", "prompt"]
        .iter()
        .filter_map(|k| q.get(*k).and_then(serde_json::Value::as_str))
        .map(str::trim)
        .find(|s| !s.is_empty())
        .map(str::to_string)
}

/// Pure decision: map a routed frame's inner JSON `ct` (base64 of JSON) to a
/// push payload, or `None` when the frame type must not notify.
///
/// Notify policy (owner's choice, 2026-12-23): exactly two automatic event
/// kinds push — the turn ending (`agent_done`) and the agent asking a
/// question (`extension_ui_request` with an interactive dialog method:
/// `select`, `confirm`, `input`, or `editor`; `notify` is a status update
/// and stays silent). Per-tool-result and per-message pushes proved too
/// noisy, so every other frame type — including unknown ones — stays silent.
/// The third kind is model-initiated: `agent_notify` (the `notify_owner`
/// tool) pushes its `message` verbatim. The extension only sends it to
/// owners who opted in via `session_sync.agent_notify`, so the relay needs
/// no opt-in state of its own.
///
/// Existing automatic events use a constant tag per sender chat —
/// `peer:<sender>:<room>` when a non-empty room is known, `peer:<sender>`
/// otherwise — so the newest push replaces the previous one in the
/// notification tray. `agent_notify` appends its frame id (or
/// `in_reply_to`) so distinct model-initiated notifications stack instead
/// of replacing one another. Group by the *sender* (peer + hello `room_id`,
/// one per Pi chat): the destination room is always "main" for app peers,
/// so grouping by destination would collapse every chat into one slot.
pub fn should_notify(
    sender_peer: &str,
    sender_room: Option<&str>,
    ct: &str,
) -> Option<PushPayload> {
    let decoded = B64.decode(ct).ok()?;
    // Undecodable base64 or non-JSON payload → silent.
    let frame: serde_json::Value = serde_json::from_slice(&decoded).unwrap_or_default();
    let ct_name = frame
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let id = |key: &str| {
        frame
            .get(key)
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
    };
    let suffix = id("id").or_else(|| id("in_reply_to")).unwrap_or(ct_name);
    let body = match ct_name {
        "extension_ui_request" => match frame.get("method").and_then(serde_json::Value::as_str) {
            Some("select") | Some("confirm") | Some("input") | Some("editor") => {
                let fallback = first_question_text(&frame);
                frame
                    .get("title")
                    .and_then(serde_json::Value::as_str)
                    .filter(|t| !t.is_empty())
                    .or(fallback.as_deref())
                    .unwrap_or("Pi is asking you something")
                    .to_string()
            }
            _ => return None,
        },
        "agent_done" => "Turn complete".to_string(),
        "agent_notify" => frame
            .get("message")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())?
            .to_string(),
        _ => return None,
    };
    // The sender rejects any plaintext over MAX_PUSH_PAYLOAD; a long question
    // would lose its push entirely. Cut the body until the serialized payload
    // fits, always at a UTF-8 char boundary so multi-byte characters never
    // split (I1). Escaping only inflates, so cutting `over` raw bytes always
    // removes at least that many serialized bytes — one pass converges.
    let tag = match sender_room.filter(|r| !r.is_empty()) {
        Some(room) => format!("peer:{sender_peer}:{room}"),
        None => format!("peer:{sender_peer}"),
    };
    let tag = if ct_name == "agent_notify" {
        format!("{tag}:{suffix}")
    } else {
        tag
    };
    let mut body = body;
    loop {
        let json = serde_json::json!({"title": "Pi Tether", "body": body, "tag": tag}).to_string();
        if json.len() <= sender::MAX_PUSH_PAYLOAD || body.is_empty() {
            break;
        }
        let over = json.len() - sender::MAX_PUSH_PAYLOAD;
        let mut end = body.len().saturating_sub(over);
        while !body.is_char_boundary(end) {
            end -= 1;
        }
        body.truncate(end);
    }
    Some(PushPayload {
        title: "Pi Tether".into(),
        body,
        tag,
    })
}

/// True when a send error means the subscription is dead: HTTP 404/410 from
/// the push service. Everything else — 403 (VAPID/auth), 5xx, transport —
/// keeps the stored row. Matches the `push service returned <status>: ...`
/// error shape from `sender::WebPushSender::send`.
fn is_dead_subscription(err: &str) -> bool {
    let code = err.strip_prefix("push service returned ").and_then(|rest| {
        rest.chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse::<u16>()
            .ok()
    });
    matches!(code, Some(404) | Some(410))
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
            // Silent drop used to leave no trace — log it so a "no push"
            // field report can be told apart from a send failure.
            tracing::info!("push: no subscriptions for peer {dest_peer}, frame dropped");
            return;
        }
        let json = payload.to_json();
        for sub in &subs {
            let sender = sender.clone();
            let sub = sub.clone();
            let json = json.clone();
            let store = store.clone();
            tokio::spawn(async move {
                if let Err(e) = sender.send(&sub, &json).await {
                    if is_dead_subscription(&e) {
                        // 404/410: the push service says this subscription is
                        // gone — drop the stored row so we stop trying (R4).
                        match store.remove_subscription(&sub.endpoint) {
                            Ok(true) => tracing::info!(
                                endpoint = %sub.endpoint,
                                "push: removed dead subscription ({e})"
                            ),
                            Ok(false) => {}
                            Err(re) => tracing::warn!(
                                endpoint = %sub.endpoint,
                                "push: failed to remove dead subscription: {re}"
                            ),
                        }
                    } else {
                        tracing::warn!(endpoint = %sub.endpoint, "push send failed: {e}");
                    }
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Base64-encode a frame JSON and run the pipeline for room "r1";
    /// assert title/body/tag.
    fn notify(frame: serde_json::Value) -> PushPayload {
        let ct = B64.encode(serde_json::to_vec(&frame).unwrap());
        should_notify("p1", Some("r1"), &ct).expect("known type must notify")
    }

    #[test]
    fn agent_notify_pushes_message_with_unique_id_tag() {
        let p = notify(serde_json::json!({
            "type": "agent_notify",
            "id": "n1",
            "message": "Tests passed: 42 passed, 0 failed.",
        }));
        assert_eq!(p.title, "Pi Tether");
        assert_eq!(p.body, "Tests passed: 42 passed, 0 failed.");
        // Unique id → distinct tag, so consecutive notifications stack.
        assert_eq!(p.tag, "peer:p1:r1:n1");
    }

    #[test]
    fn agent_notify_without_message_is_silent() {
        for frame in [
            serde_json::json!({"type": "agent_notify", "id": "n1"}),
            serde_json::json!({"type": "agent_notify", "id": "n2", "message": "  "}),
        ] {
            let ct = B64.encode(serde_json::to_vec(&frame).unwrap());
            assert!(
                should_notify("p1", None, &ct).is_none(),
                "{frame} must not notify"
            );
        }
    }

    #[test]
    fn agent_done_notifies_turn_complete() {
        let p = notify(serde_json::json!({"type": "agent_done"}));
        assert_eq!(p.title, "Pi Tether");
        assert_eq!(p.body, "Turn complete");
        assert_eq!(p.tag, "peer:p1:r1");
    }

    /// The tag is constant per (peer, room): two different frames in the
    /// same room — different kinds, different ids — share one tag, so the
    /// newest replaces the previous notification. Different rooms get
    /// different tags; no room falls back to `peer:<sender>`.
    #[test]
    fn tag_is_constant_per_peer_and_room() {
        let q = B64.encode(
            serde_json::to_vec(&serde_json::json!({
                "type": "extension_ui_request",
                "method": "select",
                "title": "Pick one",
                "id": "req_7",
            }))
            .unwrap(),
        );
        let done = B64.encode(
            serde_json::to_vec(&serde_json::json!({
                "type": "agent_done",
                "in_reply_to": "turn_3",
            }))
            .unwrap(),
        );
        assert_eq!(
            should_notify("p1", Some("r1"), &q).unwrap().tag,
            "peer:p1:r1"
        );
        assert_eq!(
            should_notify("p1", Some("r1"), &done).unwrap().tag,
            "peer:p1:r1"
        );
        assert_eq!(
            should_notify("p1", Some("r2"), &q).unwrap().tag,
            "peer:p1:r2"
        );
        assert_eq!(should_notify("p1", None, &q).unwrap().tag, "peer:p1");
        assert_eq!(should_notify("p1", Some(""), &q).unwrap().tag, "peer:p1");
    }

    /// Per-tool pushes were owner-reported spam: every tool_result is silent,
    /// successes and failures alike.
    #[test]
    fn tool_results_are_silent() {
        for frame in [
            serde_json::json!({"type": "tool_result", "tool_call_id": "tc_1", "name": "bash", "result": "ok"}),
            serde_json::json!({"type": "tool_result", "tool_call_id": "tc_2", "is_error": true, "name": "bash", "error": "exit 1: boom"}),
            serde_json::json!({"type": "tool_result", "toolCallId": "tc_3", "is_error": true, "message": "x".repeat(200)}),
            serde_json::json!({"type": "tool_result", "is_error": true}),
        ] {
            let ct = B64.encode(serde_json::to_vec(&frame).unwrap());
            assert!(
                should_notify("p1", None, &ct).is_none(),
                "{frame} must not notify"
            );
        }
    }

    #[test]
    fn select_confirm_use_title_then_question_fallback() {
        let titled = notify(serde_json::json!({
            "type": "extension_ui_request",
            "method": "select",
            "title": "Pick a model",
            "questions": [{"question": "which?"}],
        }));
        assert_eq!(titled.body, "Pick a model");
        assert_eq!(titled.tag, "peer:p1:r1");

        let fallback = notify(serde_json::json!({
            "type": "extension_ui_request",
            "method": "confirm",
            "questions": [{"question": "Delete everything?"}],
        }));
        assert_eq!(fallback.body, "Delete everything?");

        let none = notify(serde_json::json!({
            "type": "extension_ui_request",
            "method": "select",
        }));
        assert_eq!(none.body, "Pi is asking you something");

        // A ui method that is not a question stays silent.
        let ct = B64.encode(
            serde_json::to_vec(&serde_json::json!({
                "type": "extension_ui_request",
                "method": "toast",
            }))
            .unwrap(),
        );
        assert!(should_notify("p1", None, &ct).is_none());
    }

    /// The other interactive dialog methods (input, editor) are questions too;
    /// the `notify` method is a status update and stays silent.
    #[test]
    fn input_and_editor_methods_notify_but_notify_method_does_not() {
        let input = notify(serde_json::json!({
            "type": "extension_ui_request",
            "method": "input",
            "title": "Name this session",
        }));
        assert_eq!(input.body, "Name this session");

        let editor = notify(serde_json::json!({
            "type": "extension_ui_request",
            "method": "editor",
            "title": "Edit the draft",
        }));
        assert_eq!(editor.body, "Edit the draft");

        let resolved = B64.encode(
            serde_json::to_vec(&serde_json::json!({
                "type": "extension_ui_request",
                "method": "notify",
                "message": "Clarification resolved.",
            }))
            .unwrap(),
        );
        assert!(
            should_notify("p1", None, &resolved).is_none(),
            "notify method must stay silent"
        );
    }

    /// Assistant text and echoed user input no longer push either — the
    /// turn-end notification is the only signal for finished work.
    #[test]
    fn agent_messages_and_user_input_are_silent() {
        for frame in [
            serde_json::json!({"type": "agent_message", "id": "msg_7", "text": "hi"}),
            serde_json::json!({"type": "agent_message", "text": "hello"}),
            serde_json::json!({"type": "agent_message", "text": ""}),
            serde_json::json!({"type": "user_input", "text": "do the thing"}),
        ] {
            let ct = B64.encode(serde_json::to_vec(&frame).unwrap());
            assert!(
                should_notify("p1", None, &ct).is_none(),
                "{frame} must not notify"
            );
        }
    }

    #[test]
    fn silent_types_return_none() {
        for t in ["thinking_chunk", "agent_chunk", "tool_request"] {
            let ct = B64.encode(serde_json::to_vec(&serde_json::json!({"type": t})).unwrap());
            assert!(
                should_notify("p1", None, &ct).is_none(),
                "{t} must not notify"
            );
        }
    }

    /// Unknown frame types and malformed payloads stay silent (the old
    /// policy pushed them with the default body).
    #[test]
    fn unknown_and_malformed_are_silent() {
        let ct = B64
            .encode(serde_json::to_vec(&serde_json::json!({"type": "brand_new_thing"})).unwrap());
        assert!(should_notify("p1", None, &ct).is_none());

        // Valid base64 that is not JSON at all.
        let ct = B64.encode(b"not json at all");
        assert!(should_notify("p1", None, &ct).is_none());
    }

    /// Zero-subscription path: `spawn_notify` must drop the frame without
    /// attempting any send (and without panicking).
    #[tokio::test]
    async fn spawn_notify_zero_subscriptions_drops_without_send() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingSender(AtomicUsize);
        impl PushSender for CountingSender {
            fn send<'a>(
                &'a self,
                _sub: &'a store::PushSubscription,
                _payload: &'a serde_json::Value,
            ) -> futures_util::future::BoxFuture<'a, Result<(), String>> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(()) })
            }
        }

        let store = Arc::new(store::PushStore::open_in_memory().unwrap());
        let sender = Arc::new(CountingSender(AtomicUsize::new(0)));
        spawn_notify(
            store,
            sender.clone(),
            "peer-no-subs".to_string(),
            PushPayload {
                title: "t".into(),
                body: "b".into(),
                tag: "g".into(),
            },
        );
        // Let the spawned task run to completion before asserting.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert_eq!(
            sender.0.load(Ordering::SeqCst),
            0,
            "no send may be attempted"
        );
    }

    /// 404/410 → delete the stored row; 403 (and everything else) keeps it.
    #[test]
    fn dead_subscription_maps_404_410_only() {
        assert!(is_dead_subscription(
            "push service returned 404 Not Found: gone"
        ));
        assert!(is_dead_subscription(
            "push service returned 410 Gone: expired"
        ));
        assert!(!is_dead_subscription(
            "push service returned 403 Forbidden: BadJwtToken"
        ));
        assert!(!is_dead_subscription(
            "push service returned 500 Internal Server Error: boom"
        ));
        assert!(!is_dead_subscription("web-push send: connection refused"));
        assert!(!is_dead_subscription(
            "invalid endpoint: relative URL without a base"
        ));
    }
}
