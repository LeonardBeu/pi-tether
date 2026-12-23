# Plan 05 — MVP features (chat + approval + reconnection)

Goal: make the app actually useful. After plan 04, we have a working
encrypted channel — but there is no chat UI, approval cards, streaming
indicator, automatic reconnection, or bridge between the Noise channel
and the `AgentSession` of the Pi SDK. Plan 05 closes the functional MVP.

Expected outcome at the end: user pairs → sees the chat → types → sees
the response stream → approves tool calls inline → closes the app and
on reopening reconnects without a new QR. If the Pi closes, the app
shows offline in <5s.

**This plan does not cover**: push notifications (parking, v2), remote
revoke (local only), rich multi-pairing UX (a flat list is enough),
real TLS (plan 06), relay deploy (plan 06).

---

## Context

State of the subprojects after plan 04:

- **app/lib/pairing/**: Noise XX SHA-256 over `cryptography`,
  `flutter_secure_storage`, QR scanner, safety number screen.
  `handshake.dart#performHandshake` returns `NoiseSession` (send/recv
  CipherStates) and persists `PeerRecord`.
- **app/lib/protocol/**: sealed classes `ClientMessage` (4) +
  `ServerMessage` (7) + JSONL codec. No WS dependency yet.
- **pi-extension/src/pairing/**: generates QR, answers Noise XX, persists
  peer in the Mac Keychain. Emits `runHandshakeResponder` which returns
  symmetric CipherStates.
- **pi-extension/src/protocol/**: TS discriminated unions + codec
  (encode/decode + DecodeError + SERVER_TYPES guard).
- **pi-extension/package.json**: `@mariozechner/pi-coding-agent@0.73.1`
  is already a dep — it's the SDK that provides `AgentSession`.
- **relay/src/{auth,protocol}/**: Ed25519 challenge-response + parsing
  of the outer envelope `{peer, ct}`. Already does basic routing (done in
  plan 01).

What does not exist yet and plan 05 must deliver:

1. **Real WebSocket transport** in the app (so far only in-memory test)
2. **`AgentSession` ↔ Noise channel bridge** in pi-extension (consume
   user_message, emit agent_chunk/done, trap tool calls)
3. **Chat UI** in the app (message list + input + streaming indicator)
4. **Inline approval cards** in the app (diff/command + inline allow/deny)
5. **Cancel button** during streaming
6. **Automatic reconnection** in the app (reads PeerRecord, redoes Noise XX)
7. **Offline state** (banner + exponential retry)
8. **Settings screen** (see current pairing, safety, local revoke)

Wave 2 of plan 04 (integrated roundtrip) is in parking — it can be
closed as part of this plan, since a working chat is the roundtrip
test par excellence.

---

## Fixed decisions (from `00-decisions.md`, still valid)

| Decision | Value |
|---|---|
| 1 pairing = 1 session | No multi-session list, switch_session or history |
| Flat hierarchy: Pairing ↔ Session (1:1) | UI navigates directly from pair to the chat of that session |
| Auto-approve read-only | `Read`, `Glob`, `Grep` run without prompt |
| Mandatory approval | `Bash`, `Edit`, `Write` always stop |
| Default timeout 60s | `on_timeout=abort` — if user didn't answer, don't execute |
| No push notification | Reconnection = on-demand when user opens app |
| No remote revoke | Each side clears its Keychain; the other side fails on the next reconnect |
| Heartbeat | Either side sends `ping` after 25s idle |

---

## Decisions closed (2026-05-18)

**Q1 — Flutter state management**: custom ViewModel already established in
the app. Stack: `ViewModel<T>` extends `ChangeNotifier` with a single
immutable field and `emit()` (see `app/lib/ui/core/viewmodel/viewmodel.dart`) +
`provider` + `auto_injector` (`CustomInjector` in
`app/lib/config/utils/injector.dart`). Convention: sealed states in
`ui/<feature>/states/`, registration via `_injector.addViewModel<T>(T.new)`
in `setupDependencies`, wire in the router with `ViewmodelProvider<T>()`.
**Do not switch this stack.** The CLAUDE.md of the layers already document it.

**Q2 — streaming granularity**: 16ms buffer (1 frame). Coalesce
chunks per video frame, without flicker and without perceptible latency.

**Q3 — offline behavior**: block input (TextField + button
disabled). Banner explains the reason. Avoids stale queue.

**Q4 — local revoke in settings**: include. "Forget pairing" button
+ confirmation → clears Keychain → navigates to QR scanner. ~20 LOC.

**Q5 — chat virtualization**: `ListView.builder` directly, no
worry until 500 messages. Tune when pain appears (probably
never for the MVP).

---

## Design reference

`app/wareframe/` contains the original mockups (HTML + JSX) and
`FLUTTER_GUIDE.md` (1452 lines) — translation guide to Flutter with
design tokens, TextStyle presets, components. **App agent must
consult it before implementing UI.**

⚠️ **Reconcile with the 1:1 decision**: the mockup has 3 screens — `ScreenPair`,
`ScreenSessions`, `ScreenChat`. `ScreenSessions` was drawn for the
reverted model C (multi-session). In the current MVP it becomes
unnecessary; what we keep is the "current pairing" card for the
`SettingsPage` (step 8). The flow is: `ScreenPair` → `ScreenChat`
→ (drawer) `SettingsPage` (with visual elements from what was
`ScreenSessions`).

---

## Expected final structure after this plan

```
remote_pi/
├── .orchestration/
│   ├── contracts/
│   │   └── (no changes — protocol.md and pairing.md already cover)
│   └── results/
│       └── 05-NN-<task>.md
├── app/
│   └── lib/
│       ├── data/
│       │   ├── transport/
│       │   │   ├── ws_transport.dart      ← step 1 (real WebSocket)
│       │   │   └── peer_channel.dart      ← step 1 (Noise + protocol)
│       │   └── repositories/
│       │       └── session_repository.dart ← step 4 (observable state)
│       ├── domain/
│       │   └── session_state.dart          ← step 4 (model)
│       ├── ui/
│       │   ├── chat/
│       │   │   ├── chat_page.dart          ← step 5 (main screen)
│       │   │   ├── message_bubble.dart     ← step 5
│       │   │   ├── streaming_bubble.dart   ← step 5 (with 16ms buffer)
│       │   │   ├── tool_request_card.dart  ← step 6 (inline approval)
│       │   │   └── input_bar.dart          ← step 5 (+ cancel button)
│       │   ├── offline_banner.dart         ← step 7
│       │   └── settings/
│       │       └── settings_page.dart      ← step 8
│       └── routing/
│           └── app_router.dart             ← step 9 (pairing → chat → settings)
├── pi-extension/
│   └── src/
│       └── session/
│           ├── agent_bridge.ts             ← step 2 (AgentSession ↔ channel)
│           ├── tool_gate.ts                ← step 2 (auto-approve vs ask)
│           └── agent_bridge.test.ts        ← step 2
└── relay/
    └── (no changes — routing already works)
```

---

## Step 1 — `app`: WebSocket transport + integrated Noise channel

**Purpose**: replace the `_MemTransport` from plan 04's tests with
a real WebSocket connected to the relay. Wrap everything in `PeerChannel` which
sends/receives `ClientMessage`/`ServerMessage` (from `protocol/`) through the
established Noise channel.

**Files**:
- `lib/data/transport/ws_transport.dart` — `NoiseTransport` over WS
- `lib/data/transport/peer_channel.dart` — encode/decode + encryption

**Behavior**:
- `PeerChannel.send(ClientMessage)` → JSON → `ClientCipherState.encrypt`
  → base64 → JSONL outer `{peer, ct}` → WS send
- WS receive → JSONL outer → base64 decode →
  `ServerCipherState.decrypt` → JSON → `ServerMessage.fromJson` → stream
- Decode failures → emit `error` event; don't crash the channel

**New dependencies** (`pubspec.yaml`):
- `web_socket_channel` — cross-platform WebSocket

**Acceptance criterion**:
- `flutter test test/transport/` passes against a `web_socket_channel`
  mock
- In-memory roundtrip: `PeerChannel` initiator + responder exchange
  `user_message` ↔ `agent_chunk` correctly

---

## Step 2 — `pi-extension`: `AgentSession` ↔ Noise channel bridge

**Purpose**: consume encrypted messages coming from the channel, translate them into
calls on the Pi SDK's `AgentSession`, and emit responses back.

**Files**:
- `src/session/agent_bridge.ts` — main orchestration
- `src/session/tool_gate.ts` — decides auto-approve vs ask
- `src/session/agent_bridge.test.ts` — mock `AgentSession`

**Flow**:
1. Channel receives `user_message` → `AgentSession.send(text)`
2. `AgentSession` emits an event stream → for each:
   - `text_delta` → emits `agent_chunk{in_reply_to, delta}`
   - `tool_call` (Bash/Edit/Write) → emits `tool_request{tool_call_id,
     tool, args}`; waits for `approve_tool` with 60s timeout; if allow,
     executes via SDK; if deny, aborts turn
   - `tool_call` (Read/Glob/Grep) → executes directly without ask; emits
     `tool_result` when done
   - `done` → emits `agent_done{in_reply_to, usage?}`
3. Channel receives `cancel{target_id}` → `AgentSession.abort(target_id)`;
   emits `cancelled{target_id}`
4. Channel receives `ping{id}` → emits `pong{in_reply_to: id}`

**Auto-approve** (in `tool_gate.ts`):
- hardcoded whitelist: `["Read", "Glob", "Grep"]` → does not emit request
- all others → emits request, waits

**Acceptance criterion**:
- Test with mocked `AgentSession`: full cycle `user_message` → 3
  chunks → `agent_done`
- Approval test: `Bash` cmd → `tool_request` emitted → after
  `approve_tool deny`, turn aborts without running the command
- Auto-approve test: `Read` cmd → straight to `tool_result` without
  intermediate

---

## Step 3 — `app`: automatic reconnection + offline state

**Purpose**: when opening the app, if there's a `PeerRecord` in the Keychain, connect
automatically. Detect channel drop and try to reconnect with
exponential backoff.

**Files**:
- `lib/data/transport/connection_manager.dart` — state machine
  (connecting, online, offline, retrying) + backoff
- `lib/ui/offline_banner.dart` — banner

**States**:
```
[no_peer] → (parear) → [connecting] → (handshake OK) → [online]
                              ↓                          ↓
                         (handshake fail)             (WS close OR ping miss)
                              ↓                          ↓
                          [offline]  ← retry timer ← [retrying]
```

**Backoff**:
- 1s → 2s → 5s → 10s → 30s (capped)
- Reset upon reaching `online`

**Ping miss**: app sends ping every 25s; if 2 pings without pong (~50s+),
considers it offline.

**Acceptance criterion**:
- Test: simulate WS close → state goes to `retrying` → backoff increments
- Test: simulate handshake fail (fingerprint mismatch) → state goes to
  permanent `offline` with a distinct error
- Banner appears in <100ms when state becomes `offline` or `retrying`

---

## Step 4 — `app`: state management + session repository

**Purpose**: source of truth for session state (message list,
current streaming, pending tool requests, connection state).

**Files**:
- `lib/domain/session_state.dart` — immutable model
- `lib/data/repositories/session_repository.dart` — orchestrates
  `ConnectionManager` + `PeerChannel`, exposes state stream/signal

**Model** (`session_state.dart`):
```dart
class SessionState {
  final ConnectionStatus connection;
  final List<ChatMessage> messages;
  final StreamingMessage? streaming;
  final List<PendingTool> pendingTools;
  // ...
}

sealed class ChatMessage { ... }
class UserMsg extends ChatMessage { ... }
class AssistantMsg extends ChatMessage { ... }
class ToolEvent extends ChatMessage { ... }  // request + result colapsados
```

**Acceptance criterion**:
- Decision Q1 applied (Riverpod / signals_flutter / provider)
- Test: send `user_message` → state gains `UserMsg` → stream of
  `agent_chunk` → `streaming` grows → `agent_done` → `streaming` becomes
  `AssistantMsg` and `streaming` resets

---

## Step 5 — `app`: chat screen

**Purpose**: viewport with messages, input bar, streaming indicator.

**Files**:
- `lib/ui/chat/chat_page.dart` — Scaffold with list + input
- `lib/ui/chat/message_bubble.dart` — user/assistant bubbles
- `lib/ui/chat/streaming_bubble.dart` — bubble that grows in real time
  (16ms buffer — decided in Q2)
- `lib/ui/chat/input_bar.dart` — TextField + send/cancel button

**Behavior**:
- `ListView.builder` reverse=true (new messages at the bottom, inverted
  scroll — chat standard)
- Auto-scroll to bottom when a new chunk arrives (but pauses if user
  scrolled up)
- Input disabled when offline or when streaming is active
- Send button turns into "cancel" during streaming (fires `cancel{target_id:
  <id of the current user_message>}`)

**Acceptance criterion**:
- Widget test: input → send → user bubble appears → chunks → assistant
  bubble grows → done → final bubble
- `flutter test integration_test/chat_test.dart` (mock channel) passes
- Visual: run `flutter run` on the simulator, conversation flows

---

## Step 6 — `app`: inline approval cards

**Purpose**: when a `tool_request` arrives, show an inline card (in the conversation
flow) with diff/command + allow/deny buttons. Visually blocks
but does not block the channel (other messages keep flowing).

**File**: `lib/ui/chat/tool_request_card.dart`

**Card content**:
- Header: tool name (Bash, Edit, Write)
- Body per type:
  - `Bash`: command in `<pre>` with monospace font
  - `Edit`: file path + diff (red/green lines)
  - `Write`: file path + preview (first N lines)
- Buttons: `Approve` (green) / `Deny` (red)
- Visible timeout: 60s countdown
- After decision: card becomes "approved"/"denied" + (if approved) result
  below

**Acceptance criterion**:
- Widget test: receive `tool_request{tool:"Bash"}` → card appears →
  click "Deny" → `approve_tool{decision:"deny"}` dispatched
- Timeout test: card shows 60s countdown; when it hits zero, sends auto-deny and
  card shows "expired"
- Auto-approve card does not appear for `Read`/`Glob`/`Grep` (those never
  arrive as `tool_request`)

---

## Step 7 — `app`: offline banner

**Purpose**: yellow banner at the top when state is `retrying` or
`offline`.

**File**: `lib/ui/offline_banner.dart`

**Content**:
- `retrying`: "Connecting... next attempt in Ns" + spinner
- `offline` (handshake fail / fingerprint mismatch): "Offline. Invalid
  peer." + "Re-pair" button
- `online`: banner collapses (height 0)

**Acceptance criterion**:
- Widget test: state → `retrying` → banner appears with countdown; state
  → `online` → banner disappears
- `offline` state from fingerprint mismatch offers "Re-pair" that
  deletes PeerRecord and navigates to QR scanner

---

## Step 8 — `app`: settings screen

**Purpose**: see current pairing + safety number + local revoke button.

**File**: `lib/ui/settings/settings_page.dart`

**Content**:
- Current peer card: name (inline rename), safety number (6 emojis),
  `paired_at`, relay URL, peer pubkey (truncated hex)
- "Forget pairing" button (local revoke, Q4): confirms → clears
  Keychain → navigates to QR scanner
- (future): toggle "always allow Bash" / list of custom auto-approved
  tools — not MVP

**Acceptance criterion**:
- Widget test: revoke → Keychain cleared → on app restart, goes to QR
  scanner (no auto-reconnect)
- Inline rename: edits the `name` field in PeerRecord, persists in Keychain

---

## Step 9 — `app`: routing

**Purpose**: define transitions between screens based on state.

**File**: `lib/routing/app_router.dart` (update what exists)

**Flow**:
- `boot`:
  - if there's a valid `PeerRecord` → connects, goes to `chat`
  - if not → `qr_scanner`
- `qr_scanner` → scan QR → handshake → safety number page → `chat`
- `chat` → drawer/appbar opens `settings`
- `settings` → "Forget pairing" → `qr_scanner`

**Acceptance criterion**:
- Integration test: cold start without peer → QR scanner. Cold start with
  valid peer → chat. Fingerprint failure → error screen with "Re-pair"

---

## Step 10 — Integrated roundtrip (closes Wave 2 of plan 04)

**Purpose**: validate that everything works end-to-end with real crypto.

**Scenario** (same as step 5 of plan 04, now finally possible):
1. Start local relay (`cargo run` in the relay)
2. Start pi-extension on a local Pi (`pi --no-auto-quit` + `/remote-pi`)
3. App on an iOS simulator scans the QR (or deep link in the test)
4. Handshake closes, safety number matches
5. App sends `user_message`, Pi processes via `AgentSession`
6. App sees `agent_chunk` streaming
7. `Bash` tool call appears as an approval card; app approves
8. Tool runs, `tool_result` arrives, conversation continues
9. Kill the Pi → app shows offline in <5s
10. Start Pi again (re-pairing) → automatic reconnect (same session? or new?)

**Acceptance criterion**:
- The scenario above runs
- Wireshark/tcpdump on the relay confirms `ct` is opaque
- Restarting the app reconnects automatically without a new pairing
- 2 Pi terminals in the same folder = 2 distinct QRs = 2 independent
  pairings (no interference)

---

## Definition of Done

- [x] Q1, Q2, Q3, Q4, Q5 closed in explicit conversation (2026-05-18)
- [x] `app/lib/data/transport/{ws_transport,peer_channel,connection_manager}.dart` implemented (steps 1, 3)
- [x] `app/lib/data/repositories/session_repository.dart` + `domain/session_state.dart` (step 4)
- [x] `app/lib/ui/chat/{chat_page,widgets/message_bubble,widgets/streaming_bubble,widgets/tool_request_card,widgets/input_bar}.dart` (steps 5, 6)
- [x] `app/lib/ui/chat/widgets/offline_banner.dart` + `app/lib/ui/settings/settings_page.dart` (steps 7, 8)
- [x] `app/lib/routing/app_router.dart` updated (step 9) — go_router + boot redirect
- [x] `pi-extension/src/session/{agent_bridge,tool_gate,agent_bridge.test}.ts` (step 2)
- [x] Contract `pairing.md` updated with `epk` + device-singleton Ed25519 fields
- [x] `flutter test` in the app passes (76/76 after final wiring) — unit + widget
- [x] `pnpm test` in pi-extension passes (36/36)
- [x] Complete final wiring (App): `_productionConnectionFactory` real + PairingViewModel + PairingPage wired (zero `UnimplementedError`)
- [x] Wiring runtime (Relay): `TcpListener::bind("0.0.0.0:3000")` + `tokio-tungstenite accept_async` + auth loop using `auth/challenge.rs` + peer registry `HashMap<peer_id, Sender>` + routing by outer envelope + graceful shutdown
- [x] Wiring runtime (pi-extension slash): `/remote-pi`, `/remote-pi list`, `/remote-pi revoke` registered as slash commands via ExtensionFactory; event wiring uses `pi.on("tool_call"|"message_update"|"tool_execution_end"|"agent_end")` instead of `beforeToolCall` (documented SDK limitation)
- [x] Wiring runtime (pi-extension real PeerChannel): `src/transport/{relay_client,peer_channel}.ts` — WS auth Ed25519 + ChaCha20-Poly1305 IETF encrypt/decrypt + outer envelope + `runHandshakeResponder` plugged into cmdPair (stub removed)
- [x] Default URL/port aligned on the 3 sides: `http://localhost:3000` (env `REMOTE_PI_RELAY` on app/extension, `REMOTEPI_RELAY_PORT` on relay)
- [ ] Roundtrip from step 10 passes on a simulator (manual: needs relay running + local Pi + device/simulator)
- [ ] Offline banner appears in <5s after Pi closes (depends on the roundtrip)
- [ ] Automatic reconnect works after closing and reopening the app (depends on the roundtrip)
- [ ] Approval card for `Bash` appears, `Read` is auto-approved without UI (depends on the roundtrip)
- [ ] Safety number matches visually between Pi terminal and app (depends on the roundtrip)
- [ ] Final commit per wave: `mvp: chat ui + approval + bridge + reconexão`

---

## Execution notes

1. **Wave structure**:
   - Wave 0 (root): close Q1-Q5. No new source of truth — protocol.md
     and pairing.md already cover it.
   - Wave 1 parallel: steps 1+3+4 (app transport+conn+state) **and**
     step 2 (pi-ext bridge). Runs in parallel (different cwds).
   - Wave 2 parallel: steps 5+6+7+8+9 (complete app UI). Depends on
     Wave 1 of the app.
   - Wave 3: step 10 (roundtrip), sequential and manual.

2. **State management in Wave 1**: Q1 must be closed before starting
   the wave. Step 4 depends on that decision.

3. **`AgentSession` API**: confirm with `@mariozechner/pi-coding-agent`
   docs how the event stream works (text_delta vs tool_call vs
   done). If the API changes, adjust `agent_bridge.ts` without touching the
   contract.

4. **Don't invent complex UI**: chat is a linear list + bubbles + input.
   No exaggerated animations, no drag-to-react, no markdown rendering
   (plain text chunks in the MVP). Plan 06 or v2 can add it.

5. **Approval card is part of the flow, not a modal**: appears inline in the
   conversation. Stays in the history after approved/denied (leaves a visual
   trail of what happened).

6. **Cancel is "stop generation" not "delete"**: cancels the ongoing turn
   on the Pi, messages already received stay.

7. **`flutter_secure_storage` on iOS simulator**: use
   `IOSOptions.defaultOptions` with appropriate accessibility. Plan 04 already
   configured this in `pairing/storage.dart`.

---

## Next plans

- **`06-relay-deploy.md`** — where to host (Fly.io? Railway? self-hosted
  Hetzner?), real TLS (Let's Encrypt), cert pinning in the app against the
  real cert, self-host instructions for paranoid users
- **`07-revoke-and-multi-session.md`** (eventual, **only with real
  demand**) — remote revoke (Pi keeps revocations list), multi-pairing
  with list UX, pairing switch by gesture
- **`08-app-polish.md`** (eventual) — markdown rendering, code
  highlighting, copy-message, search in history, dark mode toggle
