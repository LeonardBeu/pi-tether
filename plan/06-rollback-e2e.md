# Plan 06 — E2E Rollback (Noise XX → plaintext over TLS)

## Context

The MVP couldn't get through the Noise XX handshake in a real environment. After
dozens of bugs (BLAKE2b vs SHA-256, missing prologue, standard vs
url base64, AEAD buffer sizes, `peer` routing, double handshake post-pair,
auto-listener competing with PeerChannel), the E2E crypto became the project's bottleneck — we spent more time debugging the handshake than delivering features.

**Decision (2026-05-19, closed in conversation)**: remove E2E (Noise XX)
from the MVP. Trust against the relay is covered by:

1. **Relay is open-source and self-hostable** — a paranoid user runs their own over VPN/Tailscale/etc. Documented guarantee in the README.
2. **Mandatory TLS 1.3 on transport** — when the public relay is hosted, it will get WSS. No regression against a network attacker.
3. **Ed25519 challenge-response** keeps authenticating peers (prevents identity squatting).

What is lost: the relay (operator) sees message content. **Accepted in the MVP**
because (a) the MVP is a closed beta, (b) a serious user self-hosts their own relay,
(c) re-enabling Noise later is additive (the protocol shape stays the same).

> Review planned when the MVP closes and the product is validated: evaluate whether it's
> worth the effort to re-enable Noise XX (probably yes, but with debug
> tooling in place — wire dump + loopback test). See `Next plans`.

---

## Principle

> The outer envelope shape does NOT change. Only the content of `ct` stops being
> ciphertext and becomes **base64 of the inner envelope's JSON in plaintext**.

This preserves:

- All test fixtures of `contracts/protocol.md`
- All relay logic (which never decrypted anything anyway)
- The possibility of re-enabling Noise in the future just by swapping
  `PlainPeerChannel` for `NoisePeerChannel` — without touching transport,
  routing, or inner schema

---

## Expected structure

### Outer envelope (unchanged)

```json
{"peer": "<base64 ed25519 pk>", "ct": "<base64 JSON do inner>"}
```

`ct` = `base64(JSON.stringify(inner))`. No cipher, no MAC, no nonce.
1 MiB limit kept.

### Inner envelope (unchanged)

Keeps the 11 current types (`user_message`, `agent_chunk`, `tool_request`,
etc). **Addition**: 2 new types for the application pairing
handshake (they replace Noise XX):

| `type` | Direction | Fields | Description |
|---|---|---|---|
| `pair_request` | app → pi | `id`, `token`, `device_name` | App presents the QR token + readable device name |
| `pair_ok` | pi → app | `in_reply_to`, `session_name` | Pi confirmed; pairing persisted on both sides |
| `pair_error` | pi → app | `in_reply_to`, `code`, `message` | Invalid/consumed/expired token (codes from `pairing.md`) |

No `safety number` — there is no bilateral cryptographic derivation to show.

### QR payload (simplified)

| Field | Type | Change |
|---|---|---|
| `t` | base64url 16B ephemeral token | **kept** |
| `pk` | base64url 32B Curve25519 | **REMOVED** (was for Noise XX) |
| `epk` | base64url 32B Ed25519 | **kept** — becomes the only peer ID |
| `r` | relay URL | **kept** |
| `n` | session name | **kept** |

### Storage (simplified)

App Keychain per pairing — **keeps only the Pi's Ed25519 and name**:

```json
{
  "remote_epk": "<base64>",
  "session_name": "...",
  "relay_url": "...",
  "paired_at": "..."
}
```

Device's singleton Ed25519: **kept** (for auth on the relay).

Pi `peers.json` — **keeps only the app's Ed25519, name and timestamp**.

---

## What LEAVES the code

### `pi-extension/`
- `src/pairing/noise-sha256.ts` — DELETE
- `src/pairing/handshake.ts` — DELETE (replaced by a simple token validator)
- `src/pairing/crypto.ts` — keep only Ed25519 helpers; remove X25519, HKDF, emoji
- `src/transport/peer_channel.ts` → rewrite as `PlainPeerChannel` (no ChaCha)
- `src/vendor.d.ts` — DELETE
- `tools/noise_xx_diag.ts` — DELETE
- `src/extension.test.ts` — remove Noise/handshake tests; keep pair_request flow
- `package.json` — remove dep `noise-protocol`

### `app/`
- `lib/pairing/noise.dart` — DELETE
- `lib/pairing/handshake.dart` — replace with a lean `pair_request_flow.dart`
- `lib/pairing/crypto.dart` — keep Ed25519; remove X25519, HKDF, deriveSafetyBytes, emoji alphabet (256 const)
- `lib/data/transport/peer_channel.dart` → rewrite as `PlainPeerChannel`
- `lib/ui/pairing/widgets/safety_number_card.dart` (if it exists) — DELETE
- `lib/ui/pairing/` — remove the safety confirmation screen; go straight to paired
- `tools/noise_xx_diag.dart` — DELETE
- `pubspec.yaml` — keep `cryptography` (still used for Ed25519); reevaluate later

### `relay/`
- **No changes.** The relay already only routes opaque `{peer, ct}` and does Ed25519 auth. It keeps working identically.

### `.orchestration/contracts/`
- `pairing.md` — rewrite (Wave 0): remove Noise XX, safety number, X25519, two pubkeys; add the `pair_request`/`pair_ok` flow
- `protocol.md` — update (Wave 0): `ct` semantics becomes "base64 of the inner JSON in plaintext" without a "future Noise" note; add 3 new types (`pair_request`, `pair_ok`, `pair_error`)
- `emoji_alphabet_256.txt` — DELETE
- `fixtures/` — add `pair_request.jsonl`, `pair_ok.jsonl`, `pair_error.jsonl`

---

## Steps with acceptance criteria

### Wave 0 — Contracts (sequential, prerequisite for everything)

Update the 3 contract files. **All orchestrator-only** (don't dispatch to an agent).

- [x] Rewrite `.orchestration/contracts/pairing.md` in the new shape (no Noise)
- [x] Update `.orchestration/contracts/protocol.md` adding 3 types
- [x] Delete `.orchestration/contracts/emoji_alphabet_256.txt`
- [x] Add 3 fixtures: `pair_request.jsonl`, `pair_ok.jsonl`, `pair_error.jsonl`

**Wave 0 acceptance**: the 4 items above done, and the contracts read by the user to confirm before Wave 1.

### Wave 1 — Subprojects in parallel (3 dispatches)

Each agent receives the link to the updated contracts as the only source of truth.

#### W1.A — pi-extension
- [x] Delete the Noise files listed above
- [x] Rewrite `src/transport/peer_channel.ts` as `PlainPeerChannel`
- [x] Rewrite the pair flow in `src/index.ts`
- [x] Update tests (`src/extension.test.ts`) — remove Noise/handshake suites; add `pair_request flow` suite
- [x] Remove `noise-protocol` from `package.json` + `pnpm-lock.yaml`
- [x] `pnpm typecheck && pnpm build && pnpm test` → all green (49 tests)

#### W1.B — app
- [x] Delete the Noise files listed above
- [x] Replace `lib/pairing/handshake.dart` with a lean `pair_request_flow.dart`
- [x] Rewrite `lib/data/transport/peer_channel.dart` as `PlainPeerChannel`
- [x] Remove `lib/ui/pairing/widgets/safety_number_card.dart` (didn't exist — equivalent in pairing_page.dart removed)
- [x] Update `PairingViewModel`: skip the safety state; after `pair_ok`, adopt the direct channel
- [x] Reduce `lib/pairing/crypto.dart` — keep only Ed25519 (168 → 32 lines)
- [x] `flutter analyze && flutter test` → all green (65 tests)

#### W1.C — relay
- [x] Confirm that `relay/` needs no changes (smoke test passed)
- [x] Update comments or docstrings mentioning "ciphertext Noise" → "opaque base64 payload"
- [x] `cargo build && cargo test` → green (10 tests)

### Wave 2 — Manual roundtrip

- [x] Build + start of the 3 sides
- [x] Pairing via QR works end-to-end → `paired` state on the Pi and chat screen in the app
- [x] `user_message` from the app appears on the Pi (already in `pi.sendUserMessage` mode)
- [x] Streaming `agent_chunk` arrives in the app
- [x] `tool_request` (Bash) → approval card in the app → `tool_result`
- [x] Pi closes (`/remote-pi stop`) → app sees offline in <5s
- [x] App closes → Pi stays `started`; app reopens and reconnects without a new QR (the Pi's auto-listener accepts the known peer)

### Wave 3 — Final cleanup

- [ ] Update `plan/03-protocol.md` DoD adding the 3 new types
- [ ] Update `plan/04-pairing.md` marking it as "rollback executed by plan 06"
- [ ] Update `plan/05-mvp-features.md` pending DoD (roundtrip)
- [ ] Update root `README.md`: "Trust model" paragraph — mention that the relay sees content in the MVP and that production self-hosts
- [ ] Single commit covering the rollback (split by subproject if it's large)

---

## Definition of Done

- [x] Wave 0 — 3 contracts updated + 3 new fixtures
- [x] Wave 1.A — pi-ext without Noise, all tests passing (49 ✓)
- [x] Wave 1.B — app without Noise, all tests passing (65 ✓)
- [x] Wave 1.C — relay confirmed intact (10 ✓)
- [x] Wave 2 — manual roundtrip 100% green (pairing + chat + approval + reconnect)
- [ ] Wave 3 — old plans flagged + README updated
- [x] Tasks #46, #47, #48, #49 marked as obsolete (replaced by this plan)

---

## Next plans

- **`plan/07-relay-deploy.md`** — where to host the public relay ("Open" decision in 00-decisions). Includes TLS 1.3 + cert pinning in the app — now the ONLY layer of protection against external MITM.
- **`plan/08-revoke-multi-session.md`** — revoke + support for multiple pairings per device.
- **`plan/09-e2e-restore.md`** *(optional)* — re-enable Noise XX **with** proper tooling (loopback test + wire dump replay + lockstep log). Prerequisite: MVP stable for 2+ weeks in real use. Don't block the MVP on it.

---

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| App's Bug B (double-dispatch post-pair) persisting | Without Noise the symptom changes: the app may send `pair_request` twice — the Pi must idempotently ignore the second (token already consumed → `pair_error{code: token_consumed}`). Validate in the Wave 2 manual test |
| Public relay (future) leaking content via logs | Explicit README + linter in the relay code rejecting `tracing::info!` that includes `ct` |
| A serious user finding "MVP without E2E" unacceptable and leaving | Double mitigation: (a) README highlights trivial self-host, (b) plan 09 documented as a clear roadmap to enable E2E |
| Bug 49 (app investigation) becoming junk | Reuse the diagnosis to adjust `ConnectionManager.adopt` even without Noise — the investigation wasn't wasted |

---

## Why this plan is NOT redundant with 04

Plan 04 *implemented* the E2E and stopped at Wave 2 (integrated roundtrip).
Plan 06 *reverts* that Wave 2 + Wave 1 of 04, redesigning the
pairing contract without crypto. **It does not delete** the plan 04 files
from `plan/` — they remain as historical record. Textual marking
("rollback executed by plan 06") preserves the decision history.
