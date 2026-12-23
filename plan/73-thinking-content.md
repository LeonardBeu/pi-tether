# Plan 73 — Thinking (reasoning) content in the app

**Goal**: show the **thinking content** (reasoning) that the SDK produces
during a turn — live stream (`thinking_chunk`) and replay on
`session_sync` (the `thinking` event) — **only for apps that declared the
capability**. Old apps receive nothing new: capability is **learned**,
not assumed.

Expected result: a thinking-capable app paired → during a turn with
reasoning, the bubble shows the reasoning in delta-stream (collapsible) →
`session_sync` re-finds the `thinking` events **before** the `agent_message`
they precede → an app without the flag sees exactly the old stream (0 new
frames).

## Why this direction

The SDK emits `AssistantMessageEvent.thinking_delta` (reasoning delta) and
persists `ThinkingContent { type:"thinking"; thinking:string }` blocks in the
assistant message's content-array (before the `text` blocks). Today the
pi-extension ignores both — the reasoning happens in Pi and never reaches the app.

**Capability gate**: an old app that receives a `type` it doesn't know
persists the frame as an error bubble (the `unsupported_type` path). Emitting
thinking to everyone would break the existing app. That's why emission is
conditioned on `session_sync.thinking: true` — the same capability-flag pattern as
`WireModel.vision` (plan 30), except here it is declared by whoever
**receives**.

Transport: inline delta in the opaque `ct` that already exists — **the relay doesn't change**.

## Non-goals (explicitly cut)

- ❌ `thinking` streaming to non-capable peers (strict gate).
- ❌ Rendering in the app in this slice (Wave C, out of scope for this plan).
- ❌ Thinking persistence outside `_messageBuffer`/mirror cache.
- ❌ Binary / chunked channel on the relay (Track 2 of plan 30).
- ❌ Capability handshake at pair (shortcut: learned on the first
  `session_sync` — see Risk 3).

---

## Fixed decisions (2026-11-29)

| # | Decision | Value |
|---|---|---|
| 1 | Scope | **pi-extension only** + protocol in this slice; the app renders in Wave C; **relay unchanged** |
| 2 | Capability | `session_sync.thinking?: true` declared by the app; the extension memorizes per peer-id (`_thinkingCapablePeers`) from the first sync that declares it |
| 3 | Live | `message_update` with `ae.type === "thinking_delta"` → `thinking_chunk { in_reply_to, delta }` **only** to capable (`_broadcastToThinkingCapable`) |
| 4 | History | The `thinking { ts, in_reply_to, text }` event is emitted **before** the `agent_message` of the same message (the SDK content-array order); `in_reply_to` equal to the `agent_message`'s |
| 5 | `_stringifyContent` | **Untouched** — it is shared with tool/user text; thinking has its own branch in the mapper |
| 6 | Clamp | Thinking text truncated to **16 KB** per event + `… (truncated)` suffix — keeps `session_history` under the relay's **4 MiB** ceiling |
| 7 | Mapper | `_mapAgentMessagesToEvents(messages, includeThinking = false)` — default `false` = byte-identical old path; the flag comes from the sync handler |
| 8 | Cleanup | Capability dies with the peer (`_detachPeerChannel`, `_goIdle`, `_onRelayClose` clear the Set) |

---

## Wire schema

```jsonc
// app → Pi (capability declaration, optional)
{ "type": "session_sync", "id": "sync-1", "limit": 50, "thinking": true }

// Pi → capable app(s) — reasoning delta of the current turn
{ "type": "thinking_chunk", "in_reply_to": "<turn id>", "delta": "vou ler o arquivo…" }

// history event (replay only to a capable sender)
{ "ts": 1782250000000, "type": "thinking", "in_reply_to": "sync_1782250000000", "text": "raciocínio completo…" }
```

---

## Wave A — Protocol

**pi-extension** (`src/protocol/types.ts`):
```ts
| { type: "thinking_chunk"; in_reply_to: string; delta: string }        // ServerMessage
| { type: "session_sync"; id: string; limit?: number; thinking?: boolean } // ClientMessage
| { ts: number; type: "thinking"; in_reply_to: string; text: string }   // SessionHistoryEvent
```
**app** (`lib/protocol/protocol.dart`): same app-side (parse of
`thinking_chunk` + field on `session_sync`) — already in progress, rendering in
Wave C.

**Acceptance**: `pnpm typecheck` green; types mirrored on both sides.

---

## Wave B — pi-extension

1. **Gate** (`index.ts`): `_thinkingCapablePeers: Set<string>` populated in
   `_handleSessionSync` when `msg.thinking === true`; cleared in
   `_detachPeerChannel`/`_goIdle`/`_onRelayClose`. Helper
   `_broadcastToThinkingCapable` filters the broadcast by the Set.
   `shortcut: capability learned on the first session_sync; upgrade to a
   handshake at pair if any turn runs before the activation sync.`
2. **Live** (`pi.on("message_update")`): the `ae.type === "thinking_delta"`
   branch → `thinking_chunk` via `_broadcastToThinkingCapable`.
3. **Mapper** (`_mapAgentMessagesToEvents`): `includeThinking` flag; the
   `block.type === "thinking"` branch emits the `thinking` event (SDK
   `ThinkingContent.thinking`) before the `agent_message`; 16 KB clamp +
   suffix via `_truncateThinking` (`THINKING_MAX_CHARS = 16 * 1024`).
   `_handleSessionSync` passes `includeThinking` = the sender's capability.

**Acceptance**: vitest — (a) `thinking_delta` → `thinking_chunk` only to the capable;
(b) a non-capable receives **zero** `thinking_chunk` (normal text_delta continues);
(c) a sync with `thinking:true` replays `thinking` before the `agent_message`;
(d) capability off omits thinking from history; (e) 16 KB clamp + suffix.
`pnpm typecheck && pnpm test` green.

---

## Wave C — app (render) — **open**

- Parse `thinking_chunk` + `thinking` in `protocol.dart` (in progress).
- `requestSync` sends `thinking: true` when the app has reasoning rendering.
- Bubble: **collapsible** reasoning block (expanded during the stream,
  collapsed afterwards), TUI "thinking" style. No token cost for the user.
- Widget tests: chunk populates the block; non-capable = nothing changes; replay reconstructs.

---

## Wave D — integration + release — **open**

- Manual smoke: reasoning model ON → thinking stream on the device; a model
  without reasoning → nothing changes; re-sync reconstructs the blocks.
- Docs: `PROTOCOL.md` (Thinking section) ✅, `CHANGELOG.md` ✅.
- Release: version bump + pi-extension tag; the app publishes in sequence.

---

## Compatibility matrix

| Combination | Behavior |
|---|---|
| **new ext + old app** | The old app never sends `thinking:true` → the extension never emits thinking. Byte-identical stream to before; zero error bubbles |
| **old ext + new app** | The app sends `session_sync { thinking: true }`; the old extension ignores the extra field (tolerant JSON.parse) → no new frames, no crash |
| **new ext + new app** | Live deltas + replay, gated per peer |

---

## Risks

1. **Reasoning volume**: thinking_delta can be hundreds of KB per turn;
   the 16 KB/event clamp on replay limits `session_history`, but **live**
   has no per-chunk clamp — the total delta volume goes on the wire. Mitigated
   by the gate (capable only) and by `ct` already being base64 (imposed ~+77%, same as plan 30).
2. **Relay in clear**: `ct` is Base64 of clear JSON — the relay operator reads
   the model's reasoning (same trust model as the other frames; nothing
   E2E). Thinking may contain sensitive project data.
3. **Capability learned late**: if a turn runs **before** a capable app's first
   `session_sync`, that turn's deltas never reached
   it (but the history replay does). Upgrade: handshake at pair — see
   the `shortcut:` in the code.
4. **4 MiB ceiling**: `session_history` with N thinking events of 16 KB +
   suffix inflates; the sync limit (30 by default) keeps the frame far from the ceiling.

---

## Definition of Done

- [x] Wave A: `thinking_chunk` + `session_sync.thinking` + `thinking` event in the protocol (pi-extension)
- [x] Wave B: capability gate + live `thinking_delta`→`thinking_chunk` + replay with 16 KB clamp; vitest (a–e); `pnpm typecheck && pnpm test` green
- [ ] Wave C: parse + collapsible render + `thinking:true` in the app; widget tests
- [ ] Wave D: manual device smoke + release (pi-extension bump/tag, app in sequence)
- [x] Docs: `PROTOCOL.md` Thinking section; `CHANGELOG.md` [Unreleased]

---

## Fork port — review findings (2026-12-18)

Ported from the upstream `plan/73` stash (Waves A+B were done; Wave C shipped in the stash too,
despite the DoD marking it "aberta"). Stash review found:

1. **Dup replay id (fix before merge)**: `pi-extension/src/index.ts:5034` gives every thinking event
   the same `in_reply_to` within a turn; the app turns that into a deterministic row id
   (`app/lib/data/sync/sync_service.dart:872`, `thinking_$inReplyTo`) → multiple thinking blocks per
   turn collide on the id. Fix: unique id per block (e.g. `thinking_${inReplyTo}_${blockIndex}`) +
   multi-thinking-per-turn test.
2. **Capability sticky**: a later sync without `thinking:true` never removes the peer.
   Decision: update per sync (add when declared, delete when not) — 1 line.
3. **Fragile invariant**: `_finalizeThinkingSegment` only works paired with `_finalizeSegment`
   (which nulls `_streaming`). Defensive reset of `thinkingBuffer` or a strong comment.
4. Release: pi-extension before/with the app (flag ignored = feature silently does nothing).

Fork DoD: stash Waves A/B/C + items 1–3 above + `pnpm test && flutter test` green.

(Note: the body above this section is the upstream plan, translated from Portuguese.)

---

## Port resolution (2026-12-19)

Stash ported onto the fork main; review findings disposition:

1. **Dup replay id** — fixed: app replay ids are unique per occurrence
   (`thinking_<reply>`, then `thinking_<reply>_2…`); unit test in
   `app/test/data/sync/sync_service_test.dart`.
2. **Capability sticky** — fixed: `_handleSessionSync` now updates the set per
   sync (add when `thinking: true`, delete otherwise); unit test in
   `pi-extension/src/extension.test.ts`.
3. **Fragile invariant** — `_finalizeThinkingSegment` carries a comment that it
   must stay paired with `_finalizeSegment` (which nulls `_streaming`).
4. **Release order** — pi-extension image + npm before/with the app tag; the
   capability flag is ignored by old extensions, so app-first is safe but
   dead. Release pipeline tags both from one release — satisfied.
