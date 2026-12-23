# Plan 10 — Polish + Bugs (post-MVP)

## Context

Functional MVP since plan 06; plan 08 delivered multi-pairing + Home +
revoke. The user started using it and reported 1 bug + 2 immediate improvements
+ 1 future idea.

This plan groups items that are **not blocking for the product to run** but
are important for perceived quality. Each item is independent — there is no
mandatory order, they can be dispatched as bandwidth allows.

---

## Items

### 🐛 Bug 10.1 — "Waiting" state doesn't clear after the response finishes

**Reported symptom**: ChatPage shows a "waiting" indicator even
after the agent has already finished responding. User's suspicion: it may
happen specifically when the final response ends with `?`. It may
be a coincidence — investigation open.

**Hypotheses**:

1. **Pi-ext doesn't send `agent_done`** on some path (e.g. agent ends via tool without final text, or via an `agent_end` event that wasn't wired)
2. **App doesn't consume `agent_done`** or keeps the `awaiting=true` flag in some specific terminal state
3. **Race condition**: the last `agent_chunk` arrives *after* `agent_done` (unlikely on an ordered WS, but worth checking)
4. **Visual edge case**: the typing-indicator doesn't turn off on text ending with `?` due to some regex/parser match
5. **`_currentTurnId` in pi-ext isn't cleaned** in some branch (e.g. an error mid-streaming)

**Investigation (dispatch Pi-ext OR App first)**:

- [ ] Pi-ext: review `pi.on("agent_end", ...)` and `pi.on("message_update", ...)` in `src/index.ts` (lines ~336–356). Confirm `agent_done` is always sent **exactly once** per turn; log `_currentTurnId` before and after.
- [ ] Pi-ext: add a temporary log on the `agent_done` send with the `in_reply_to` payload.
- [ ] App: review `ChatViewModel` — find the flag/state controlling "waiting" and map when it becomes `false`. Log transitions.
- [ ] User repro: provoke the condition (response ending with `?`) and capture logs from both sides — if `agent_done` arrives at the app but the flag persists, it's an app bug; if it doesn't arrive, it's a pi-ext bug.

**Acceptance**: after investigation, fix on one side OR the other; unit test covering the scenario (mock of `agent_done` arriving after N chunks); manual QA confirms the indicator disappears.

---

### ✨ Feature 10.2 — Remove the approval system (postponed; revoked 2026-05-19)

**Decision revised on 2026-05-19**: instead of adding "allow all",
**remove the approval system from pi-extension** completely. Reason:
the Pi SDK has no native `requiresApproval` field per tool — our
`tool_gate.ts` decided hardcoded (Bash/Edit/Write ask; Read/Glob/Grep
don't), forcing approval on **all** custom tools from packages. That
was noise for the user and didn't scale.

**No native mechanism in the SDK to invent our own convention for now.**
Defers the decision; when the Pi extensions ecosystem matures (or
we discover how packages can declare sensitive tools), revisit
in a future plan (`plan/11-permissions.md` or similar).

**Scope of this change**:
- **Pi-ext**: all approval logic removed. Tool calls execute directly.
  - Remove the `pi.on("tool_call", ...)` handler that opens the prompt
  - Remove `_pendingApprovals` + `decide()` + `AUTO_APPROVE_TOOLS`
  - Remove `tool_gate.ts` (orphan)
  - Remove the `approve_tool` case in `routeClientMessage`
  - Keep sending `tool_result` for transparency (app sees what ran)
  - No longer sends `tool_request` (nothing to ask approval for)
- **App**: **do NOT touch.** Types `ToolRequest`/`ApproveTool` stay in `protocol.dart` + the approval card stays in `chat_page.dart` — infra ready for when we re-enable permissions. Since pi-ext no longer sends `tool_request`, this code stays dormant (no warning).
- **Relay**: zero change.
- **Contracts**: `protocol.md` keeps the types (forward-compat); add a note explaining that pi-ext currently doesn't use them.

**Tasks**:

- [x] Pi-ext: remove the `pi.on("tool_call", ...)` handler, `_pendingApprovals`, `approve_tool` case, `tool_gate.ts`, related test suites
- [x] Pi-ext: keeps `pi.on("tool_execution_end", ...)` (still sends `tool_result`)
- [x] Update `contracts/protocol.md` with a note: "tool_request/approve_tool defined but not emitted by the MVP's pi-ext — reserved for a future permissions plan"
- [x] Update `pi-extension/CLAUDE.md` removing approval gate references if any (there were none)
- [x] Update `plan/00-decisions.md` registering the reversal

**Open decisions (close before dispatching)**:

- **Q10.2.a — Scope of "allow all"**: a) the whole Pi session until disconnect; b) per turn (until `agent_done`); c) timer (5min); d) persistent toggle on the Pi
- **Q10.2.b — Where the flag lives**: a) in the app (doesn't send approve_tool, fires `decision=allow` automatically); b) in pi-ext (gate becomes a temporary no-op); c) both (default local flag + option for the Pi to skip the gate). **Recommendation: (b)** — the flag lives in pi-ext, the app just sends the `set_auto_approve` command. Centralizes security on the side that sees the commands.
- **Q10.2.c — UI**: a) toggle in the app Settings; b) button in the chat AppBar ("⚡ auto-approve ON/OFF"); c) checkbox in the approval card itself ("approve all from this session"). **Recommendation: (b)** + (c) combined — button always visible in the AppBar, and the approval card itself has a checkbox shortcut.

**Protocol change** (if Q10.2.b = pi-ext):

```jsonc
// novo client→server
{ "type": "set_auto_approve", "id": "...", "enabled": true,
  "scope": "session" | "turn" }

// novo server→client (resposta + broadcast pra outros devices se múltiplos)
{ "type": "auto_approve_state", "enabled": true, "scope": "session" }
```

After `enabled: true`, pi-ext skips the `await pendingApproval` on the
`tool_call` event — calls `return` directly (allow). Keeps `tool_request`
+ `tool_result` on the channel for visual transparency (user sees what happened
even without needing to approve).

**Tasks**:

- [ ] Close Q10.2.a/b/c with user
- [ ] Update `contracts/protocol.md` with the 2 new types
- [ ] Add fixtures: `set_auto_approve.jsonl`, `auto_approve_state.jsonl`
- [ ] Pi-ext: `_autoApprove` flag + handler in `routeClientMessage` + skip in `pi.on("tool_call")`
- [ ] App: toggle in the chat AppBar + checkbox in the approval card + state in `ChatViewModel`
- [ ] Reset the flag when the peer disconnects or the session changes (anti-gotcha)
- [ ] Coverage tests: flag on/off, session vs turn scope, cross-message persistence

---

### ✨ Feature 10.3 — Local nickname + session display

**Reported request (refined 2026-05-20)**: the app needs a **local
nickname** so the user doesn't get lost between peers. Without a nickname, it shows the Pi's `sessionName`
(cwd, today). With a nickname, it shows the nickname prominently + sessionName
below as context. Two display places: Home (SessionTile) and
Chat (AppBar).

**Model**:
- `PeerRecord.nickname: String?` — new field, optional, local-only in the Keychain
- Display rule:
  - `nickname == null` → title = `sessionName`, no name subtitle (same as today)
  - `nickname != null` → title = `nickname`, compact subtitle = `sessionName`
- The Pi never knows about the nickname (privacy + simplicity)

**Editing UX**: pencil icon in the PeerListItem of Settings → bottom-sheet
with a TextField. Empty saves as `null` (back to default).

**Tasks**:

- [ ] Add `nickname: String?` to `PeerRecord` (backwards-compatible storage — optional field, old peers keep null)
- [ ] `PairingStorage`: serialize/deserialize with null fallback
- [ ] `SettingsViewModel.setNickname(epk, String? nickname)` (replaces or complements the current `rename`)
- [ ] `PeerListItem` (Settings): pencil icon in trailing → opens bottom-sheet
- [ ] Bottom-sheet `nickname_editor.dart`: TextField + Save/Cancel/Remove nickname (if already set). Validation: empty = null; max 40 chars
- [ ] `SessionTile` (Home): show `nickname ?? sessionName` as title; if nickname exists, sessionName appears as a small subtitle
- [ ] `ChatPage` AppBar: show `nickname ?? sessionName` as title; if nickname exists, sessionName as a compact subtitle
- [ ] Tests:
  - Storage: saves and retrieves null/filled nickname
  - SettingsViewModel: setNickname updates state.peers
  - Widget: PeerListItem renders nickname when it exists; SessionTile renders the fallback correctly

**Estimated cost**: ~4h (storage + 1 new widget + 2 display places + tests).

---

### 🐛 Bug 10.5 — Pi's local input doesn't reach the app (desynchronization)

**Reported symptom**: when the user types input directly in the Pi's terminal
(instead of sending from the phone), nothing happens in the app — the message never
appears and the timeline falls out of sync with the terminal.

**Diagnosis**:
- App → `user_message` → `routeClientMessage` calls `_pi.sendUserMessage(text)` → SDK fires `InputEvent{source: "extension"}` → sets `_currentTurnId` → streaming flows to the app ✓
- Pi terminal → `InputEvent{source: "interactive"}` → **no handler listens to this event** → `_currentTurnId` stays `null` → `pi.on("message_update", ...)` and `pi.on("agent_end", ...)` early-return (`if (!_currentTurnId) return`) → app sees nothing

The Pi SDK has the exact event: `pi.on("input", ...)` with `InputEvent.source: "interactive" | "rpc" | "extension"`.

**Solution**:

1. **Pi-ext**: handler `pi.on("input", event)`:
   - `source === "extension"`: ignore (already handled via `routeClientMessage`)
   - `source === "interactive" | "rpc"`: generate `turnId = local_<uuid>`, set `_currentTurnId`, send inner `user_input{id: turnId, text: event.text}` to the app
2. **New protocol type**: `user_input` (server→client) — separate from `user_message` (which is client→server) for unambiguous directions
3. **App** (`SessionRepository._onServerMessage`): `UserInput` branch adds `UserMsg(id, text)` to the timeline and sets `streaming: StreamingMessage(inReplyTo: id)` — same pattern as local `sendMessage`
4. **`contracts/protocol.md`**: add `user_input` to the server→client table + fixture `user_input.jsonl`

**Tasks**:

- [x] Wave 0 (orchestrator): update `contracts/protocol.md` + fixture
- [x] Pi-ext: `pi.on("input", ...)` + `UserInput` type
- [x] App: `UserInput` type in `protocol.dart` + handler in `SessionRepository`
- [x] Tests: pi-ext (60 ✓ incl. 4 new) + app (85 ✓ incl. 4 new)
- [x] Manual QA confirmed by the user

### ✨ Feature 10.6 — Show tools being executed (level 1)

**Reported request**: today the app only shows question + answer. Tools
(Bash, Edit, Read, etc) that the agent runs stay invisible. User wants
to see the internal processes being executed.

**Important finding (invisible bug)**: the app **already has ToolEvent infra**
(`domain/session_state.dart`) with states `pending/completed/denied`. The
`_updateTool` in `SessionRepository` updates the existing ToolEvent
when `tool_result` arrives. **But** in 10.2 we removed the emission of
`tool_request` along with the approval gate → tool_result arrives at the app
with no prior ToolEvent → `_updateTool` does `.map()` without finding →
silent no-op → tool disappears from the UI.

**Simple fix** (level 1, don't confuse with approval):

Pi-ext starts emitting `tool_request` again, but via the `pi.on("tool_execution_start", ...)` event instead of the old `tool_call` (which was the gate's hook). `tool_execution_start` is a pure notification — doesn't block, doesn't ask for approval. Fires when the tool is ABOUT to execute.

```typescript
pi.on("tool_execution_start", (event) => {
  if (!_peerChannel) return;
  _peerChannel.send({
    type: "tool_request",
    tool_call_id: event.toolCallId,
    tool: event.toolName,
    args: event.args as Record<string, unknown>,
  });
});
```

App: zero functional change. **Defensive addition**: `_updateTool` creates a `ToolEvent` if it doesn't find one (fallback for inverted order or lost tool_request). Already protects against future ordering bugs.

**Contracts**: zero change. `tool_request` already exists in the protocol spec (it had been dormant since 10.2). Update the note in `protocol.md` clarifying that tool_request is emitted again as a visual notification (non-blocking).

**Tasks**:

- [x] Pi-ext: handler `pi.on("tool_execution_start", ...)` emitting `tool_request` (63 tests ✓)
- [x] App: defensive fallback in `_updateTool` to create `ToolEvent` if not found (87 tests ✓)
- [x] Pi-ext: 3 new tests (tool_execution_start → tool_request emitted)
- [x] App: 2 new tests (orphan `tool_result` creates ToolEvent + tool_request→tool_result regression)
- [x] Contracts: note in `protocol.md` (tool_request returned as notification, not approval)
- [ ] Manual QA: run a question invoking Bash/Read/Grep → see tools appear in the timeline with pending→completed transition

### 💡 Future 10.4 — Local history persistence (offline read)

**Reported request**: future idea — when entering a session, it
starts empty (no history). Two possible directions:

**Direction A — Replicate session**: pi-ext sends a "snapshot" of the Pi's history
when the app connects (the whole previous conversation of that Pi session).
Cost: depends on the protocol's 1 MiB limit + long sessions become MB.
Benefit: see the past even after reinstalling the app.

**Direction B — Incremental local cache**: the app saves locally every
`user_message` sent + `agent_chunk`s received. When it reopens, it shows
local history even offline. Benefit: offline read; history
persists on the device.

**Hybrid (recommendation)**: B now (simple, satisfies the UX), A for the future
when a public relay exists + multi-device (plan 11+).

> **Don't scope now.** Marked as an idea to evaluate after plan
> 07 (relay deploy). May become plan 11.

---

## Definition of Done

- [x] Bug 10.1: investigation concluded, fix merged, manual QA confirms — the `_flushTimer` race resolved in `session_repository.dart` (cancels timer + drains buffer on AgentDone)
- [x] Feature 10.2 (REVISED): approval system removed from pi-ext; app keeps dormant infra for a future plan
- [ ] Feature 10.3: rename + display + reactive reload
- [ ] Future 10.4: evaluate feasibility after plan 07

---

## Next plans

- **`plan/07-relay-deploy.md`** — public relay + TLS + cert pinning
- **`plan/09-e2e-restore.md`** *(optional)* — re-enable Noise XX
- **`plan/11-session-replay.md`** — scope 10.4 when it becomes a priority
