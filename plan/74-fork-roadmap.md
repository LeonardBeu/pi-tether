# Plan 74 — Fork roadmap (planned improvements)

**Context**: fork of remote_pi scoped to pi-extension + relay + app (cockpit/site/rp-s3 removed).
This file is the master list of planned features — do not forget any of them. Closed decisions live in
`plan/00-decisions.md`; the thinking feature has its own plan (`plan/73-thinking-content.md`).

External design reference: <https://github.com/jmfederico/pi-web> (MIT) — **not** the fork base
(its server runs on the pi machine, opposite of the separation requirement), but a reference for:
in-app notification tray, reconnect with transcript snapshot + watermark, browser-independent
persistence, responsive/themed web UI, plugin architecture.

---

## 1. Thinking blocks (plan 73) — 🟢 small

Code already exists in the upstream stash (Waves A–C). Remaining review fixes:
- dup replay id: unique id per block (`thinking_${inReplyTo}_${i}`) + multi-block-per-turn test;
- capability: add/delete per sync (no stickiness);
- defensive `thinkingBuffer` reset in `_finalizeThinkingSegment`;
- release order: pi-extension before/with the app.

## 2. Fix pi-ask — 🟢🟡 small–medium (diagnose first)

Config at `~/.pi/agent/extensions/eko24ive-pi-ask.json` uses extraction models
`openai-codex`/`github-copilot`/`anthropic`; on a strata-proxy box those providers may not
resolve — likely cause of the "fails". Config-level fix until proven otherwise.

## 3. acp_delegate (billion-context) — 🟡 medium (diagnose; outside the fork)

Harness-side (proxy + pi plugin), not fork code. README documents conflicts with other
subagent plugins and model-load contention (llama-swap). Ambiguity to resolve:
*display* of delegate runs in the app vs. tool reliability here.

## 4. Images — 🟢 small–medium

Mostly built: PROTOCOL.md plan/30 (`user_message.images`, base64, echo to all owners) +
app already has picker/compression. Gap: agent→app images and render polish.

## 5. Utility panel (pi-vram, pi-token-speed, pi-chonk, todo) — 🟠 medium–hard

Stats live only in the pi TUI status bar; nothing exports them over the protocol. Option:
recompute VRAM/RAM/TPS in pi-extension + new frame + app panel UI. Cross-extension coupling is
fragile; recomputing is more honest.

## 6. pi-diff — 🟠 medium

Diff is text; protocol probably unchanged. Work is app-side rendering (collapsible diff view).
Note: the pi-diff extension is not installed on this machine (only `~/.pi/agent/data/pi-diff`).

## 7. PWA — 🟢 small–medium, PRIORITY (over APK/IPA)

No way to deploy iOS; web is the primary path. Audited — no hard blockers, ~6–8 small edits:
1. `flutter create --platforms=web .`
2. `ws_transport.dart` — conditional import `web_socket_channel/html.dart` (loses `pingInterval`; app-level Ping/Pong covers liveness)
3. 4 files with `dart:io show Platform` → `kIsWeb`/`defaultTargetPlatform`
4. `boxes.dart` — `Hive.init` on web (JS backend/IndexedDB)
5. web identity store: `InMemoryOwnerIdentityStore` (re-pair per refresh) or ~30-line localStorage-backed store
6. hide the `AppSettings.openAppSettings` action on web
7. optional: no-op `SpeechService` on web (browser STT streams audio to the vendor — contrary to plan 29)
Accepted degradations: identity persistence, on-device STT, secure storage → localStorage.

## 8. Notifications — 🟢 in-app / 🟠 background push (zero infra cost)

**In-app (tab open)**: events already flow (`agent_done`, pi-ask `tool_request`). pi-beep
semantics to mirror: `beepOnSettled`/`beepOnQuestion`/`minRunMs`. App: Notification permission +
tray (steal pi-web's `NotificationArea` design). No protocol/relay/extension change.

**Background push (tab closed)** — free, no relay involved:
1. per-device subscriptions on disk on the pi machine (next to `peers.json`);
2. VAPID sender in pi-extension (HTTPS POST to the browser's push service; self-generated keys);
3. app: permission prompt → `PushManager.subscribe()` → new `push_subscribe` frame;
4. iOS: push only works with an installed PWA (Add to Home Screen, iOS 16.4+, via APNs); Chrome/Android fully supported.
Not needed: own push server, relay storage, OneSignal/Pushover.

## 9. `/` command picker — 🔴 hard, CONTRADICTS a recorded decision

PROTOCOL.md:277 rejected a generic slash picker: the SDK exposes no generic invocation; parity =
manual mirror of builtins + invokability matrix. Cheaper honest version: read-only list of
skills/commands from the extension + map the ones with API equivalents.

---

## Suggested order

7 (PWA) → 1 (thinking) → 4 (images) → 2/3 (diagnose) → 5/6 (panels) → 8-in-app →
8-push and 9 last (infra/decision).

## Already closed (00-decisions.md, Fork section)

- Fork scope; thinking adopted; unique thinking ids; per-sync capability; PWA before native.