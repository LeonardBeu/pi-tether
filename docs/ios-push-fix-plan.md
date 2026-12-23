# iOS push fix plan (from iOS research, 2026-12-23)

User: PWA on iPhone, notifications enabled, gets NONE. Research ranked causes; fix ranks 1+4 (relay) + 3+4-client (app):

## R1 — VAPID JWT malformed (near-certain; Apple 403 `BadJwtToken` is the exact public signature)
`relay/src/push/sender.rs:56-77`: `aud`+`exp` are put INTO THE HEADER, claims = `{}`, NO `sub` claim.
Apple (web.push.apple.com) is the strictest validator: `aud` must equal the push-service origin, `exp` ≤ now+24h, `sub` must be `https://` or `mailto:` (NOT a @localhost domain — web-push#947). Chrome/FCM tolerated it; e2e never exercised real send (endpoint override + stubbed subscribe, push.spec.ts:55-73).
Fix: move aud/exp into claims, add `sub` (env `PITETHER_VAPID_SUB`, default a non-localhost mailto), cache JWT ≥1h ("don't refresh JWT more than once per hour" per Apple docs). Add cargo test decoding the JWT asserting header={typ,alg} + claims contain aud/exp/sub.

## R4 — no 410/404 cleanup
sender.rs:203-207 treats all 4xx alike; spawn_notify only warns (push/mod.rs:165-168). Client `restoreIfEnabled` (push_notifications_web.dart:174-180) clears local prefs but never `deleteSubscribe` → dead relay rows forever.
Fix: 404/410 → store.remove_subscription; client deleteSubscribe when local sub is gone.

## R3 — invisible failures in UI
`_lastError` strings (push_notifications_web.dart:79-125) never rendered; settings_page.dart:367-410 toggle just flips back. Show lastError + distinguish denied/unsupported/not-installed on the tile.

## Not-code (verify with user)
- R2: needs iOS ≥16.4 + home-screen standalone install; iOS Settings toggle ≠ web permission (in-app prompt required).
- R6: must be real HTTPS (LAN http → no SW, silent).
- R5: push suppressed while ANY live relay WS (zombie tab) — needs relay-log grep to confirm.

Diagnostics: remote-inspect PWA (Mac+Safari DevTools): Notification.permission, display-mode, getSubscription()?.endpoint (https://web.push.apple.com/… = alive); `window.piTetherPush.state()/lastError()`; relay: `SELECT * FROM push_subscriptions` in mesh.db, grep logs for `push send failed` (403=R1, 410=R4, nothing=client row missing).

Deployment: relay needs `PITETHER_VAPID_SUB` (default `mailto:admin@pi-tether.invalid`) — Apple requires a valid, non-localhost `sub` in the VAPID JWT; see relay/README.md env table.
