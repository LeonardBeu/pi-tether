# Plan 27 — Pre-publish closure cycle

Goal: close 4 polish stages that still separate Remote Pi from the first heavy pre-publish testing round. None is a new feature; everything is refinement on the foundation already delivered (plans 23+24+25).

**Status (2026-05-24)**: initial skeleton. Wave B **decision pending** (interview in progress). Remaining waves ready for execution.

---

## Wave A — Pairing polish on mobile

**Status**: ready to dispatch.

- After a successful pairing, the app asks the user for a **nick** for the paired PC (instead of a generic "Pi")
- App **shows the harness** that PC is running — today always `Pi coding agent`; the future will open it to Claude Code, OpenCode via MCP on the same protocol
- Harness comes from pi-extension via `pair_ok` (new field `harness: {name, version}` in the payload)
- Persists in PairingStorage; reflects on the Home (PiCard or similar)

**Touches**: `app/lib/ui/pairing/`, `app/lib/data/pairing/`, `pi-extension/src/index.ts` (in `_handlePairRequest`/`pair_ok`)

**DoD**:
- [ ] After pair, modal asks for nick; nick mandatory (default fallback "Pi" if skipped)
- [ ] PiCard shows label "via Pi coding agent" (or another future harness)
- [ ] mesh_versions reflects the updated nick (publish on save)
- [ ] `flutter test` covers nick input + harness display

---

## Wave B — Decision: relay via local UDS

**Status**: ✅ **decision closed 2026-05-24** — broker-gateway DISCARDED. Alternative path via wrappers.

### Interview decisions (recorded)

- **P1 — Ed25519 identity**: Option A (1 PC = 1 Pi-key; ssh-agent pattern) confirmed as the direction, but does NOT require broker-gateway now
- **P2 — Single motive for broker-gateway**: onboarding of new harnesses (Claude Code, OpenCode via MCP) with election among them
- **P3 — Addressed latency**: UDS ~10-50µs vs WS to the relay 1-50ms vs cross-PC 100ms+. The UDS hop is <0.1% overhead, statistically invisible. NOT a real problem

### Final decision: wrappers instead of broker-gateway

Instead of refactoring pi-extension into a centralized broker-gateway, future support for new harnesses stays via **wrappers**:

```
remote-pi pi          → pi-extension today (hosts the UDS broker + WS to the relay)
remote-pi claude      → wrapper spawns claude code + registers as UDS peer on the broker
remote-pi opencode    → same for opencode
remote-pi <harness>   → extensible pattern via wrapper script
```

Each wrapper:
1. Connects to the existing local UDS broker as a peer (harness name)
2. Spawns the real harness (stdio/API/MCP)
3. Translates the JSONL envelope ↔ harness dialect
4. Standalone-friendly: if the broker is offline, the harness runs directly without mesh

### Why wrappers > broker-gateway

| Criterion | Broker-gateway | Wrappers |
|---|---|---|
| pi-extension refactor | Large | Zero |
| Pi-key custody | Moves to a new daemon | Stays in pi-extension/Keychain |
| Hard dep between processes | Yes (broker SPOF) | No (wrapper runs standalone) |
| Protocol versioning | New broker↔agent API | Reuses the existing JSONL envelope |
| Harness onboarding | MCP spec + plugin discovery | 1 wrapper script |
| Election among harnesses | Yes, new infra | Already exists on the broker (leader_election.ts) |
| Isolable | No | Yes (delete the wrapper = remove the support) |

### Non-goals of this decision

- **Does not implement wrappers now** — stays as architectural direction for when concrete demand arises (some user asking for Claude Code on the mesh)
- **Does not become plan/28** yet — only records the decision. Plan/28 is born with real motivation
- **Pi-extension remains a monolith** (Pi session + broker host + WS to the relay). Acceptable: it is the primary use case
- **MCP plugin spec** stays to explore when a Claude Code wrapper starts — not worth speculating on the format today

---

## Wave C — Update plan/03-protocol.md

**Status**: ready to dispatch (docs refresh, not code).

`plan/03-protocol.md` was written before:
- ACK protocol event-driven (received|busy|denied) — plan/25 Wave 0
- Cross-PC envelope routing (`pi_envelope` / `pi_envelope_in`) — plan/25 Wave A
- Prefix `<pc>:<peer>` in naming — plan/25 Wave C
- `transport_error` as envelope vs custom WS error — plan/25 ACK protocol
- signed mesh_versions (Ed25519) — plan/24
- broker_remote + injectFromRemote — plan/25 Wave B

In-place update of plan/03, without renumbering. Add sections "ACK", "Cross-PC envelope routing", "Mesh membership". Mark obsolete parts with strikethrough + reference to the plan that replaced them.

**DoD**:
- [ ] New sections: ACK, Cross-PC, mesh_versions, broker_remote
- [ ] Obsolete excerpts with strikethrough + ref
- [ ] Wire format examples updated

---

## Wave E — Pi-key hardening cross-platform

**Status**: ready to dispatch.

**Context**: discovered 2026-05-24 in a security review — the Pi-secret is ALREADY in the Keychain via `keytar` (not in `identity.json` on disk as initially feared). BUT:
- `keytar` is deprecated (repo archived by Atom in 2022)
- Service name `dev.remotepi.mac` suggests cross-platform was never exercised
- `peers.json` (public metadata: Owner-pubkeys + nicks) still on disk without `chmod`

### E1 — Migrate to `@napi-rs/keyring` cross-platform

- Replace `keytar` with `@napi-rs/keyring` (maintained, NAPI-RS native, same conceptual API)
- Rename service `dev.remotepi.mac` → `dev.remotepi.pi` (neutral)
- Migration path: on boot, if the old keytar has an entry, read → rewrite via napi-rs → delete the old one
- Real smoke test:
  - macOS: Keychain (Apple Silicon delegates to the SE transparently)
  - Linux desktop: libsecret (GNOME Keyring / KWallet)
  - Windows: Credential Manager (DPAPI-backed)
- **Headless Linux fallback**: detects absence of a D-Bus session → file `~/.pi/remote/identity.json` with `chmod 0o600` + loud warning in the log (`PI_KEY_INSECURE_FALLBACK=true`)

### E2 — Hardening `peers.json` (privacy)

- `writeFile` with `mode: 0o600` on `peers.json`
- `mkdir` with `mode: 0o700` on `~/.pi/remote/`
- Atomic write: write to `peers.json.tmp` + `rename` (avoids corruption in a race)
- **Note**: peers.json is **only public metadata** (Owner-pubkeys + nicks); a leak is privacy, not impersonation. But basic hygiene

### E3 — Clone detection on the relay (mitigation)

- When the relay receives a 2nd `register` with the same Pi-pubkey coming from a different IP:
  - Structured log `tracing::warn!(peer=..., ip_a=..., ip_b=..., "possible clone")`
  - (Future) Push notification to the Owner-app via the mesh_versions Owner-pubkey
- Does not block (false positive: roaming wifi/4G, dual-NIC)
- Small change in `peers/registry.rs::register()`

### Key constraint (decision closed 2026-05-24)

> "It doesn't matter if these keys get lost in a hardware swap. We want one per PC."

Implication: **no Pi-key migration between PCs**. Swapping Mac/Linux/Windows = new Pi-pubkey, Owner re-pairs. That's why **Phase 2 (pure HW via Secure Enclave / TPM / CNG) was discarded** — the marginal gain doesn't justify the cross-platform complexity. Covers 95% of the threat model with Phase 1 (user-bound encrypted).

### Multi-pairing already works

The Pi-key is **one single key per PC**, immutable. Each additional Owner:
- Adds an entry in `peers.json` (1 per Owner)
- Adds the Pi-pubkey to their own `mesh_versions` on the relay
- The Pi-secret in the Keychain **doesn't change**

No multiplication of secrets — only Owner pubkeys aggregated in metadata.

### DoD Wave E

- [ ] E1: `@napi-rs/keyring` instead of `keytar`, smoke test on macOS + Linux + Windows
- [ ] E1: migration path from the old service `dev.remotepi.mac` → `dev.remotepi.pi`
- [ ] E1: headless fallback documented + warning
- [ ] E2: `peers.json` written with `0o600`; directory with `0o700`; atomic write
- [ ] E3: clone detection log on the relay
- [ ] `pnpm test` + `pnpm typecheck` on pi-extension; `cargo test` on the relay

---

## Wave D — pi-extension docs + Site (agent mesh)

**Status**: ready to dispatch.

- `pi-extension/CLAUDE.md` still says "WebSocket to the relay" as if it were an end in itself. Update to reflect: we are now an **agent mesh** running on N PCs, speaking via a unified envelope (local UDS + relay forward), with cross-device Owner-key, multi-Pi per Owner, pluggable harness (Pi today; Claude Code/OpenCode future)
- `site/` (landing + docs) needs to communicate the **agent mesh** as the value proposition. Copy: "your terminals talk to each other; the phone is just an authenticator"

**Touches**: `pi-extension/CLAUDE.md`, `site/app/` (pages), `site/components/`

**Constraint** (per memory `feedback_no_site_screenshots`): in `site/`, do NOT take screenshots; only `pnpm lint && pnpm build`

**DoD**:
- [ ] `pi-extension/CLAUDE.md` reflects mesh + multi-harness future
- [ ] Site copy updated (without claiming E2E — per memory `project_no_e2e_yet`)
- [ ] `pnpm lint && pnpm build` on the site OK

---

## Consolidated DoD

- [ ] Wave A delivered (pairing polish)
- [x] Wave B closed (broker-gateway DISCARDED; alternative path = wrappers, stays as architectural direction without plan/28 yet)
- [x] Wave C delivered (plan/03 updated 2026-05-24: alert header + "Post-MVP changes" section pointing to PROTOCOL.md)
- [x] Wave D partially delivered (Site 27-d + Extension README polish via 27-extension-combo + Relay README via 27-relay-readme + canonical PROTOCOL.md created at the root). **Pending**: residual cleanup of 2 E2E claims in `pi-extension/README.md` (lines 196-198 and 214) — flagged by the agent, stays as a short wave `27-readme-e2e-cleanup`
- [ ] Wave E delivered (Pi-key hardening cross-platform)
- [ ] Memory `project_pre_publish_cycle` updated with the final status
