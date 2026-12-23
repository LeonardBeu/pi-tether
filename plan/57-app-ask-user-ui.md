# 57 — `ask_user` in the app via the `extension_ui_request` contract

## Context

Today, when the agent calls `ask_user` (tool from the `@eko24ive/pi-ask` package), the
flow opens in the Pi TUI on the desktop. The user on the phone is stuck — only
able to unblock by returning to the desktop client. [Plan 42](./42-ask-user-cancel.md)
solved only **cancellation** (remote Stop via `abort`). This plan brings the
**full interactive rendering** in the app (actually answering from the phone).

Maintainer direction (plan 42, "next possible plan"): *mirror the
RPC/Cockpit contract `extension_ui_request` + `extension_ui_response`*.

### Research findings

1. `extension_ui_request`/`extension_ui_response` is the SDK
   contract for `pi --mode rpc`. Canonical types: `RpcExtensionUIRequest` /
   `RpcExtensionUIResponse` in
   `@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-types.d.ts`. Interactive
   methods: `select` / `confirm` / `input` / `editor` (+ fire-and-forget
   `notify`; `setStatus`/`setWidget`/`setTitle`/`set_editor_text` are
   TUI chrome).
2. Cockpit (`cockpit/.../rpc_event_mapper.dart`) already maps this contract — but
   in **RPC mode**. The **pi-extension runs Pi in TUI mode**, where the SDK **does not**
   emit `extension_ui_request`. So pi-extension has no frames to
   forward directly.
3. pi-ask publishes a **same-process** event contract (`pi.events`:
   `@eko24ive/pi-ask:started|submit|submit-result|completed`; doc
   `docs/remote-events.md`) that **fires in TUI mode** and carries the **full**
   `ask_user` flow (multi-question, preview, notes, elaborate). It is the
   only viable source in pi-extension. (In non-TUI mode pi-ask returns
   `nonInteractiveResponse` — does not block, does not emit UI.)
4. Without pi-ask installed, the `ask_user` tool does not exist → no event fires →
   any bridge stays inert. There is no way to break.

### Design tension (registered decision)

The `extension_ui_request` contract is **too simple** for pi-ask's rich flow:
`select` carries only `options: string[]` (labels), **without** multi-select, preview
or notes. "Mirror the contract" and "support pi-ask's additions" conflict.

**Decision**: upstream contract as **base/precedence** + optional
`ask` envelope with pi-ask's full schema.

- Frames follow the SDK schema verbatim (methods / ids / response shapes).
- An optional `ask` field carries the rich context (flow_id, current question,
  full `AskQuestion` schema).
- Old/strict clients ignore the extra; the app renders rich when present.
- Reversible: dropping the envelope degrades cleanly to simple `select` (revert of
  1 field) if the maintainer wants strict mirror.

This way the channel is the **same** contract as Cockpit (unified interactive
UI — valid for pi-ask today and generic prompts in the future), pi-ask's additions travel without
diverging from the base contract, and without pi-ask nothing breaks.

Casing: **snake_case** on the wire (consistent with the rest of the relay protocol:
`tool_call_id`, `in_reply_to`), not the SDK RPC's camelCase. Mirror is
**semantic**, not literal.

## Goal

pi-ask's `ask_user` renders interactively in the app (full-screen modal) with
real submit, mirroring the `extension_ui_request` /
`extension_ui_response` contract.

## Non-goals

- Not changing the relay (frames travel opaque in the existing `ct`).
- Not reimplementing model picker / compact (already exist).
- ~~Replay of ask flows in `session_sync`~~ — **reverted on 2026-07-24**:
  the device test showed this was not a transient detail but a hole in the core
  use case. Repro: close the app, trigger `ask_user`,
  reopen → the desktop stays stuck on the TUI dialog and the phone shows the
  `tool_request` as plain text, no sheet, forever. Since `started` is
  broadcast only once, whoever connects later never sees the interactive frame — and
  "the agent asked while the app was closed" is exactly the scenario
  the feature exists for. `_handleSessionSync` now resends the
  still-open flows (`bridge.pendingRequests()`), after the history and
  per-sender.
- In the first cut: `editor` becomes a simple `input` on mobile (customText/notes);
  multi-line editor with diff is for later.
- **elaborate mode not exposed**: the wire supports `mode: submit|elaborate`, but the
  app always sends `submit` in v1 (no "elaborate/refine" button in the modal). The
  bridge forwards any `mode`; only UI to choose elaborate is missing.

## Architecture

### Wire (new — pi-extension ↔ app)

ServerMessage `extension_ui_request` (mirrors `RpcExtensionUIRequest`):

```jsonc
{ "type": "extension_ui_request", "id": "<flow-id>",
  "method": "select", "title": "...", "options": ["A", "B"],
  "ask": { /* optional — pi-ask envelope, ALL questions in a single frame */
    "flow_id": "<flow-id>", "tool_call_id": "<tcid>|null", "source": "tool",
    "title": "...|null",
    "questions": [{ "id": "...", "label": "...", "prompt": "...",
                    "type": "single|multi|preview", "required": true,
                    "options": [{ "value": "...", "label": "...",
                                  "description": "...", "preview": "...", "freeform": false }] }] } }
```

> **Change vs original draft**: the draft planned **one request per question**
> (`question_index`/`total_questions`/`question`). The implementation sent **one
> request per flow** with a `questions` array — single modal on mobile, fewer
> round-trips. Consequence: the degraded path (strict client without envelope)
> only truly works for **1-question** flows — with N questions, the simple
> answer covers only one and pi-ask rejects for missing required (see Risks).

ClientMessage `extension_ui_response` (mirrors `RpcExtensionUIResponse`):

```jsonc
{ "type": "extension_ui_response", "id": "<req-id>",
  "value": "<label>" | "confirmed": true | "cancelled": true,
  "ask": { /* optional — pi-ask structured answer */
    "flow_id": "<flow-id>", "kind": "answer",
    "mode": "submit|elaborate",
    "answers": { "<qid>": { "values": ["..."], "customText": "...",
                            "note": "...", "optionNotes": {...} } } } }
// or { "type":"extension_ui_response", "id":"...", "cancelled": true,
//       "ask": { "flow_id":"...", "kind":"cancel" } }
```

### pi-extension — `src/extension_ui_bridge.ts`

Subscribes to `pi.events` (feature-detect; inert without pi-ask):

- `@eko24ive/pi-ask:started` → emits **one** `extension_ui_request` per **flow**
  (base method `select` + `ask` envelope with the full `questions` array).
  Keeps map `requestId → { flowId, label→value }` for the degraded path.
- `@eko24ive/pi-ask:completed` → emits `notify` with the same `id` (the app treats
  it as "dismiss this request").
- `@eko24ive/pi-ask:submit-result` error → emits `notify` warning **reusing the
  `flowId` as `id`** (same id as the open request) + `notify_type:"warning"`.
  The app correlates by id and exposes the message as `pendingUiError` → the modal
  stays open and enables retry. The `completed` (dismiss, `notify_type`
  absent/info) is what closes the modal. Success (ok:true) is a no-op here.
- **Flow TTL**: each flow in `activeFlows` gets a 10min
  timer (`FLOW_TTL_MS`) — pi-ask dismisses flows on `session_shutdown` **without** emitting
  `completed`, so without this the map leaked an entry per abandoned flow.

Handler `extension_ui_response` in the router (`_routeClientMessageFrom`):

- If `ask` envelope present → builds `RemoteAskResponse` and emits
  `@eko24ive/pi-ask:submit`.
- Otherwise → maps `value` (label) → option `value` via the request's map, builds
  answer, submit.

### app

- `protocol.dart`: models `ExtensionUiRequest`/`ExtensionUiResponse` +
  `AskQuestionWire`/`AskOptionWire`/`AskAnswerWire` + new cases in
  `ServerMessage.fromJson` and a new `ClientMessage`.
- State: `OpenUiRequest` in `ChatViewModel` (or equivalent), keyed by `id`.
- UI: **full-screen modal** `extension_ui_sheet.dart`. If `ask` present →
  render rich pi-ask (radio single, checkbox multi, preview pane, customText,
  notes); otherwise → render simple SDK (select/confirm/input).
- **Fallback**: `tool_request{tool:"ask_user"}` without a
  correlated `extension_ui_request` → informative "answer on the desktop" render (no submit), since without
  a bridge there is no response channel. **DEFERRED in v1**: with the bridge active,
  `ask_user` always arrives as `extension_ui_request`; the "bare
  tool_request" path is almost unreachable and would create a second trigger path.
- Submit → `extension_ui_response` ClientMessage.

## Steps

### Wave 0 — Contract + pi-extension bridge (TS)

- `src/protocol/types.ts`: new wire types + `ExtensionUiRequestWire` /
  `ExtensionUiResponseWire` + additions in the `ServerMessage` / `ClientMessage` unions.
- `src/protocol/codec.ts`: register `extension_ui_request` in `SERVER_TYPES`.
- `src/extension_ui_bridge.ts`: subscribe / translate / state mapping.
- `src/index.ts`: bridge init in the factory; `extension_ui_response` handler.
- Tests (vitest): started→frames; response→submit (with and without envelope);
  label→value mapping; without pi-ask = inert.
- `pnpm typecheck && pnpm test`.

### Wave 1 — App protocol + state (Dart)

- `protocol.dart`: models + `fromJson`/`toJson` + cases.
- routing in ConnectionManager / ChatViewModel.
- `flutter test` for parsing.

### Wave 2 — App UI (full-screen modal)

- `extension_ui_sheet.dart` (select/confirm/input + rich ask).
- informative `tool_request{ask_user}` fallback.
- integration in the chat page + submit path.

### Wave 3 — Manual smoke

Pi TUI + pi-ask + remote-pi + paired app → force `ask_user` → answer on the
phone → confirm resolution on the desktop.

## Definition of Done

- [x] pi-extension: `pnpm typecheck && pnpm test` green (2026-07-18: typecheck
      ok + 10 vitest green; 5 pre-existing unrelated failures — Windows
      symlinks in daemon/* and rooms.test.ts). Re-verified after the
      post-review fixes (submit-result id=flowId + flow TTL): typecheck + 10 tests
      green.
- [x] app: `flutter test` green on the new tests (2026-07-18, Flutter 3.44.6
      installed at `~/flutter`: `extension_ui_test.dart` + `test/ui/chat/` =
      112/112; full suite 527 pass, 1 pre-existing environmental failure —
      `speech_service_test.dart` assumes a macOS host, we run on Windows).
      `flutter analyze`: 0 errors; 3 infos in `extension_ui_sheet.dart`
      (`unnecessary_underscores` + deprecated Radio `groupValue`/`onChanged`).
      Re-verified 2026-07-19 post-review-2: `flutter analyze` **0 issues**
      (Radio migrated to `RadioGroup`), full suite 536 pass / same 1 environmental
      failure.
- [ ] Smoke: `ask_user` answered from the phone resolves the flow on the desktop;
      multi-owner first-response-wins.
- [x] Without pi-ask: nothing breaks (bridge inert) — covered by vitest; real smoke
      pending together with the item above.
- [x] PR references the design tension and the decision (upstream contract + `ask`
      envelope).

## Risks

1. **Mapping fidelity**: multi/preview/notes do not fit the base contract;
   mitigated by the `ask` envelope (app renders rich).
2. ~~**Bridge state**: the `requestId → flow/label-value` map needs cleanup
   to avoid leaking.~~ **Resolved**: 10min TTL per flow (`FLOW_TTL_MS`) cleans
   entries of abandoned flows (session_shutdown dismisses without `completed`).
3. **Multi-owner**: first response wins (pi-ask idempotent via the
   `completed` flag); other owners receive `completed`/`notify` and dismiss.
4. **Upstream acceptance**: the `ask` envelope diverges from "strict mirror";
   justify in the PR. Reversible (revert of 1 field) if the maintainer prefers
   strict mirror.
5. **Degraded path limited to 1 question**: with all questions in a single
   frame, a strict client (without envelope) answers only the first. Correction
   (2026-07-19, pi-ask schema): `required` is **advisory only — never
   blocks submission**, so a multi-question flow answered partially
   **resolves** (with a warning in the result), it does not lock. Real limitation: strict client
   loses questions 2..N. Documented in the PR. Degraded cancel (without
   envelope) now routes via `activeFlows` by request id (review-2).
6. ~~**Modal vs invalid answer**: optimistic close on submit + rejection =
   dead end.~~ **Resolved**: the app does **not** close the modal optimistically on submit.
   It stays in "submitting" state and only closes on the `completed` dismiss.
   Rejection (submit-result warning, matched id) becomes `pendingUiError` → the sheet
   re-enables Submit/Cancel and shows the message for retry. 25s backstop in the
   sheet resets the spinner if no `completed`/error arrives (relay drop).
7. **Keyboard inset (v1)**: modal is a Stack overlay, not a route — keyboard can
   cover the bottom action bar. Accepted as a v1 limitation.
8. **submit-result warning is broadcast** (v1 limitation): in multi-owner, the
   rejection caused by owner A also appears in owner B's modal (same
   id). Harmless — `completed` dismisses both — but registered.

### Review-2 (2026-07-19) — fixes applied in PR #64

- 🔴 Submit did not enable on text-only answers (no `onChanged` → no
  rebuild). Fix: `onChanged: setState` on the TextFields (rich + degraded) +
  widget tests.
- `ExtensionUiSheet` is now keyed by `ValueKey(request.id)` — state
  (selections/custom text) does not leak between flows with repeated question ids.
- Strict-client cancel (without `ask` envelope) routes via `activeFlows`.
- Question **without options** (schema allows — plain text) is no longer dropped:
  bridge emits degraded `method: "input"`; app answers via customText.
- `didUpdateWidget` only resets the spinner when **an error arrives** (not when it is
  cleared at the start of retry) — avoided double-submit.
- Factory does `dispose()` of the previous bridge before recreating (subscription
  leak on re-run).
- `respondExtensionUi` without a live channel fails fast (`Not connected…`) instead
  of waiting for the 25s backstop.
- `required` chip (advisory, accent color) and Radio → `RadioGroup`
  migration (analyze 0 issues).
- New tests: +3 vitest bridge (13 total), sheet widget tests (6) and
  viewmodel routing (3).

## Next possible plan

- ~~Replay of ask flows in `session_sync`~~ — done (see Non-goals). What
  remains: **resolution** — today a flow the desktop answered in the TUI while the
  app was away disappears from `activeFlows` via `completed`, but a flow that
  expired by TTL only notifies the app if it is connected at that moment.
- Rich `editor` on mobile (multi-line with diff preview).
- **remote-pi's own `ask_user` fallback** (without pi-ask installed): register
  the tool via feature-detect (only when pi-ask is absent, avoiding a name
  collision), reuse the already-built `extension_ui_request` wire + `ask` envelope, and
  race desktop `ctx.ui.select/input` vs phone response (first-response-
  wins). Cost: reimplements part of pi-ask (multi-question, validation, TUI
  render) — only worth it if the pi-ask dependency becomes real friction. Current
  decision (2026-07-18): **docs-only** — root README recommends `@eko24ive/pi-ask` as
  companion; without pi-ask the agent asks in plain text in the chat (answerable from
  the phone, no blocking).
