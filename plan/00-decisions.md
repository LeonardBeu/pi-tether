# Decisions already made

This file is a **record** (not an executable plan). It lists decisions closed in exploratory conversation before/during bootstrap. **Do not revisit without strong evidence that the decision was wrong** — propose re-discussion as an explicit task, not silently.

The `00-` numbering is intentional: this file loads before the numbered plans when someone runs `ls plan/`.

---

## Origin / positioning

- **Product target**: attack the [Pi coding agent](https://github.com/earendil-works/pi). Not Claude Code (already has official Remote Control), not OpenCode (already has 5+ community mobile apps), not Goose/Aider (small market).
  - **Reason**: Pi is Claude Code's most relevant open-source competitor, has public RPC + SDK, and **no dedicated mobile app exists** (only `TelePi` via Telegram).
- **Do not copy MuxAgent**: it already covers commercial multi-harness. We fight for the **Pi-only, open source, quality** niche.

## Architecture

| Decision | Reason / note |
|---|---|
| **No daemon in the MVP** | Only the `/remote-pi` extension active while Pi runs. We rejected a resident daemon: high complexity, moderate gain. When Pi closes → mobile sees offline |
| **Extension > wrapper** | Pi has an extension API (TypeScript runtime extensions). Happy made a wrapper only because Claude Code is closed-source — Pi doesn't need to repeat that |
| **Optional auto-start** | Config `pi-remote.autostart=true` connects to the relay automatically when Pi opens. Without needing to type `/remote-pi` every time |
| **Stateless relay** | No persistence. Forwards ciphertext between two peers identified by pubkey. ~200 lines of Rust |
| **Open-source + self-hostable relay** | Credibility commitment. A paranoid user runs their own. It doesn't become a single point of compromise |

## Cockpit — agent engine (closed 2026-08-12 — plan 58)

| Decision | Reason / note |
|---|---|
| **`pi --mode rpc` DEPRECATED as the Cockpit engine** | ~~Cockpit spawns `pi --mode rpc` as the agent engine (plan 37, decision B/C)~~ **reverted**. The Cockpit became **terminal-first**: harnesses (Pi, Claude Code, Codex CLI) run as ordinary **terminal programs**, not via harness RPC. The `enableAgent` flag is born **OFF** (pure terminal); RPC was one more coupling with no gain for the real flow |
| **Structured domains = `cockpit-server`, not RPC** | Terminals/files/git/databases (local via sidecar loopback, remote via SSH) run on **`cockpit-server`** (Dart AOT, plan 58) — its own JSONL protocol, not `pi --mode rpc`. Local-only (decision B of plan 37) reopened: the Cockpit reaches remote hosts over SSH |
| **No immediate removal of the RPC code** | Deprecation is of **direction**, not big-bang: the harness RPC (`lib/app/cockpit/data/rpc/`) and the docs (`docs/rpc-protocol.md`) stay in the repo while anyone uses them; new features should not depend on `pi --mode rpc` |

## Pairing

| Decision | Reason / note |
|---|---|
| **Persistent, not ephemeral** | Peers saved in `~/.pi/remote/peers.json` (Mac) + Keychain/Keystore (mobile). We rejected per-session ephemeral and per-pairing ephemeral — hostile UX. Pair-once, reconnect-forever |
| **No account in the MVP** | QR only for pairing. Optional account deferred to v2 if real demand appears (multi-device sync, recovery) |
| **Ephemeral QR (60s, rotates)** | Short window reduces the risk of a photo/screenshot leaking. Single-use token |
| **Optional safety number** | 6 emojis bilateral (Signal-style), to visually confirm the pairing wasn't MITM'd |
| **Forward secrecy** | Ephemeral ECDH on each reconnection. Long-term key (Curve25519) only to authenticate identity |
| **Identity = pubkey** | No username. Auth on the relay via challenge-response (relay signs nonce, peer responds with signature from the private pubkey) |
| **Pairing lifetime** | Until someone revokes. ~~Command `/remote-pi revoke <name>`~~ Command `/remote-pi revoke <shortid>` (8 chars of the epk) + tab completion — closed 2026-05-19 (plan 08 Q3) |
| **Revoke in the app (closed 2026-05-19, plan 08 Q4)** | Peer list in Settings with swipe-to-delete + confirmation modal |
| **Cross-side signalling on revoke (closed 2026-05-19, plan 08 Q5)** | Implicit propagation: revoked side clears local storage; the other side detects via `error{unknown_peer}` on the next reconnection. No new `revoke_pair` type in the protocol |

## Visibility scope

| Decision | Reason / note |
|---|---|
| ~~**Project scope via git root**~~ | ~~Paired app sees only sessions of the project where `/remote-pi` ran. Detection: walk up the tree looking for `.git`, `package.json`, `pyproject.toml`, `Cargo.toml`. Fallback: exact cwd~~ |
| ~~**Rejected**: exact-cwd (loses root sessions when entering `src/`) and whole-Mac (leaks personal projects)~~ | |
| ~~**Global pairing, view per project**~~ | ~~Long-term key is per Mac (singleton). Session list filters by the project scope of the running Pi~~ |
| **Pairing = 1 session (MVP)** | Reverted 2026-05-18. Reason: slim down the MVP. QR generated by `/remote-pi` is specific to the current Pi session. App sees only that session. No project scope, no session manager, no multi-session listing per project. Multi-session is reconsidered in v2 (`plan/07-v2-multi-session.md` when real demand appears) |

## Multi-instance (several Pis)

| Scenario | Behavior |
|---|---|
| **App paired with N Pis (closed 2026-05-19, plan 08 Q1)** | Yes — `peers.json` (Mac) and Keychain (mobile) are already lists. App shows all in Settings with a switcher. Only 1 active at a time in the `ConnectionManager` |
| ~~**Pi paired with N devices (closed 2026-05-19, plan 08 Q2)**~~ | ~~Option C: storage supports N (`peers.json`), **but only 1 device connected simultaneously** (`_peerChannel` is a singleton). Other pairings stay dormant. Broadcast/multi-active model cut for complexity~~ — **revised 2026-05-23 (plan 23 Wave 2C)**: the relay's "1 conn per `(peer, room)`" invariant relaxed for broadcast. Devices with the same Owner-key (plan 23) can coexist connected and receive the same message from the Pi. `_peerChannel` remains a singleton in pi-ext because the broadcast happens on the relay — pi-ext sends 1 envelope, relay distributes. Skip-sender via `from_conn_id` avoids echo |
| 2 Pi terminals in the same folder | Each generates its own QR → 2 independent pairings. Zero conflict (kept — compatible with MVP 1-pairing-1-session) |
| ~~Pi A asked `switch_session X`, X is LIVE on Pi B~~ | ~~`AgentSessionRuntime.resume(X)` throws `SessionLockedError`. App shows "in use on another terminal"~~ (reverted 2026-05-18: no switch_session in the MVP) |
| ~~Pi in a subfolder (`projeto-a/src`)~~ | ~~Resolves project root = `projeto-a/` via marker → same set of sessions~~ (reverted 2026-05-18: no project scope in the MVP) |
| App listing pairings | Each item = one active pairing = one session. State: **online** (Pi running) or **offline** (Pi closed/unreachable). No "history", no "on another Pi", no multi-instance state colors. |

## UI / product

| Decision | Reason / note |
|---|---|
| ~~**Peer → Project → Session hierarchy**~~ | ~~Not a tree as home. Inbox of approvals + active sessions + recent~~ (reverted 2026-05-18) |
| **Flat hierarchy: Pairing ↔ Session (1:1)** | Pairing list = session list. No project layer. Replaces the previous hierarchy. |
| ~~**Historical session = read-only**~~ | ~~Tap opens the full history. "Continue this session" button fires `switch_session` → becomes active on the Pi → unlocks write~~ (reverted 2026-05-18: no historical-session concept in the MVP) |
| ~~**Mobile can activate a historical session**~~ | ~~The dev doesn't need to resume in the terminal. App sends `switch_session` and the Pi process does `AgentSessionRuntime.resume()`~~ (reverted 2026-05-18: no switch_session in the MVP) |
| ~~**Rename at 3 levels**~~ | ~~Peer in Keychain (local), Project in `~/.pi/remote/projects.json` (syncs to other paired phones), Session in JSONL metadata (syncs bidirectionally with the CLI)~~ (reverted 2026-05-18) |
| **Rename pairing only** | Local in the mobile Keychain/Keystore. Default name = cwd where Pi ran (e.g. `remote_pi · feature/protocol`). No 3 levels. |
| **Parallel work** | Emerges from the architecture: N paired Pi processes = N sessions in the app. App shows all with swipe between them |
| **Gesture switcher** | UX recommendation: swipe from the left edge toggles between the last N pairings |

## Approval / operational security

| Decision | Reason / note |
|---|---|
| **No push notification in the MVP** | Cut to eliminate APNs bureaucracy ($99/yr cert), FCM SDK, push token mgmt. Reconnection = on-demand when the user opens the app |
| ~~**Auto-approve read-only**~~ | ~~`Read`, `Glob`, `Grep` run without prompt. The agent flow doesn't stall on safe things~~ Revoked 2026-05-19 (plan 10.2) |
| ~~**Mandatory approval**~~ | ~~`Bash`, `Edit`, `Write` always stop. App shows diff/command before approving~~ Revoked 2026-05-19 (plan 10.2) |
| ~~**Default timeout 60s**~~ | ~~`on_timeout=abort`. Conservative: if the user didn't answer, don't execute~~ Revoked 2026-05-19 (plan 10.2) |
| **Approval system removed from pi-ext (closed 2026-05-19, plan 10.2 revised)** | Tool calls execute directly. Reason: the Pi SDK has no native `requiresApproval` field per tool, and our hardcoded gate (Bash/Edit/Write) forced approval on ALL custom tools from packages, generating noise and not scaling. When the Pi ecosystem standardizes permissions, reconnect via a future plan. App keeps dormant infra (`ToolRequest` type + approval card) for forward-compat. `tool_result` keeps being sent for transparency |
| **When push comes back (v2)** | Additive. Current schema doesn't change. Relay decorates `tool_request` with push fire (when permissions come back) |

## Crypto / E2E (summary — detail in plans 04 and 06)

| Decision | Reason / note |
|---|---|
| **libsodium / Noise** | Curve25519 + ChaCha20-Poly1305. Can be Noise XX/IK (WireGuard/WhatsApp standard) or libsodium directly. **Don't invent a protocol** |
| ~~**Handshake = Noise XX (closed 2026-05-18)**~~ | ~~Stack: Node uses `noise-protocol` (npm, pure low-level Noise); Dart uses `cryptography` (dint.dev, 309k downloads/wk) + Noise XX implemented following the spec literally in ~200 LOC; relay only does Ed25519 challenge-response (`ed25519-dalek`), without participating in Noise. Mandatory validation via official Noise test vectors + roundtrip Node↔Dart on localhost. Reason: there is no mature pure-Dart Noise XX lib (`noise_protocol_framework` has 69 dl/wk — too much risk for crypto).~~ |
| **E2E removed in the MVP (closed 2026-05-19)** | Plan 06 executes the Noise XX rollback. Reason: the handshake became a debugging bottleneck (weeks lost in bugs between Dart and Node), and the relay is open-source + self-hostable — a paranoid user runs their own over VPN/Tailscale. MVP runs over plaintext + Ed25519 auth + TLS on transport. Reactivating Noise is an additive roadmap (optional plan 09), with a prerequisite of debugging tooling (loopback test + wire dump). Explicit trade-off: the operator of the public relay sees message content — accepted for the closed MVP beta. |
| **Dart crypto package (closed 2026-05-18)** | `cryptography` (dint.dev). Has X25519, ChaCha20-Poly1305, HKDF, Ed25519. ~~Hybrid platform-crypto + Dart fallback. Replaces `sodium_libs` which was pre-considered.~~ After the rollback (2026-05-19) used only for Ed25519 (auth on the relay). X25519/ChaCha/HKDF leave the app. |
| **Relay NEVER decrypts** | ~~Sees only `{ peer, ct, size, timestamp }`. Logs forbidden from containing payload (even encrypted)~~ Post-rollback: the relay remains opaque to `ct` (never calls `JSON.parse(ct)`), but `ct` is base64 of plaintext JSON. Logs still forbidden from including `ct` — principle kept. |
| **TLS 1.3 mandatory** | Layer 1 (transport). ~~E2E is layer 2. Defense in depth~~ Post-rollback: TLS is the ONLY layer of protection against external MITM until E2E comes back (optional plan 09). Cert pinning in the app becomes more important. |
| **Cert pinning in the app** | Blocks MITM via compromised CA |
| **No quantum-safe** | Curve25519 falls to a stable quantum computer. Switch to Kyber when it becomes a real problem (not 2026) |
| **`ct` in the protocol MVP (plan 03)** | It is base64 of plaintext JSON. ~~until plan 04 enables real encryption.~~ Permanent after plan 06 (E2E rollback). Allows re-enabling Noise in the future just by changing `ct` generation/parsing — envelope shape intact. |

## Threat model — what we do NOT protect

To be honest from the start:

- **Compromised Mac** → the attacker is the Pi. Game over
- **Compromised phone** → the attacker has the Keychain. Game over
- **User approving a malicious command** → the system obeys. UI shows the diff, but if you tap Approve without reading, it's your problem
- **Traffic analysis** → relay knows size/timing. ~~Doesn't leak content, but leaks patterns ("Jacob active at 10pm")~~ Post-E2E-rollback (plan 06): relay sees size/timing **and content**. Mitigation: trivial self-host + roadmap to re-enable E2E (optional plan 09)
- **Public relay operator (post-E2E rollback)** → sees all message content (code, shell commands, outputs). Accepted in the MVP beta. A serious user should self-host the relay (open-source, ~200 LOC Rust)
- **Quantum** → see the line above

## Process / meta

| Principle | Application |
|---|---|
| **Don't create subagents before there's content** | Local reviewers were denied for now — only stubs in the subprojects |
| **Don't create abstraction before needing it** | Aggressive YAGNI. Applied to: no protocol versioning, no `--persist` flag on `/remote-pi`, no pairing recovery |
| **A subagent is only worth it with 3 criteria** | Rich prompt + structured output + isolated context. Otherwise it's overhead |
| **CLAUDE.md silent about siblings** | Persona lives in the project. Only acceptable coupling: the `[ORCH:<id>]` trigger → reads `.orchestration/INSTRUCTIONS.md` |
| **Plan/ is the orchestrator's cockpit** | Subagents don't navigate high-level plans. They receive decomposed tasks |

---

## Open — don't decide without a reason

These decisions were **deliberately deferred**. When someone wants to close one, open an explicit discussion.

| Item | When to decide |
|---|---|
| ~~Flutter state management (Riverpod / bloc / signals_flutter)~~ | ~~When the app's 1st feature requires shared state~~ — closed 2026-05-18: custom `ViewModel<T>` (single-field emit) + `provider` + `auto_injector`. Infra already exists in `app/lib/ui/core/viewmodel/viewmodel.dart` and `app/lib/config/dependencies.dart`. Convention: sealed states in `ui/<feature>/states/`, `_injector.addViewModel<T>(T.new)` in setup, `ViewmodelProvider<T>()` in the router. |
| ~~libsodium package for Dart (`sodium_libs`, `cryptography`, other)~~ | ~~Plan 04 (pairing)~~ — closed 2026-05-18: `cryptography` (dint.dev) |
| Where to host the relay | Plan 06 |
| Protocol versioning (`v` field) | When protocol v2 emerges and requires migration |
| Optional user account | When multi-device pain appears |
| Push notifications | v2, after MVP validated |
| Multi-relay / federation | Probably never. Only if the public relay becomes a bottleneck |
| Native apps (Swift/Kotlin) instead of Flutter | Probably never. Reconsider only if Flutter limits critical features (e.g. deep iOS Keychain integration). **Desktop: reconsidered and kept Flutter — decided in plan 37, validated in production (Cockpit 1.13.0; plan closed 2026-07-19)** |

---

## Distribution (closed 2026-06-12 — plans 43/44/45)

| Decision | Reason / note |
|---|---|
| **Mobile app: DUAL distribution** | iOS = **App Store**; Android = **Play Store** (AAB) **+ direct APK** (`RemotePi.apk` on GitHub Release `app-v*`, offered at the site's `/download`). The phrase "we don't need to upload to the stores" meant not *depending* on them — the stores remain channels. Store-ready artifacts verified at `1.1.0+5` (Apple Distribution-signed IPA + release-signed AAB), manual build via the App agent; CI covers only the direct APK |
| **Cockpit (desktop): out of stores** | Notarized DMG (macOS) + unsigned EXE (Windows, SmartScreen documented) + deb/rpm (Linux x64+arm64) via GitHub Release `cockpit-v*` |
| **Binary hosting** | GitHub Releases assets (tags prefixed per product; monorepo ok as pure storage). VPS **without SSH** → `rp-s3` serves only the `latest.json` per product; the user positions the manifest manually = **publication gate** |
| **Updates** | ~~No auto-update.~~ **(revised 2026-06-27 — plan 47)**: Cockpit **macOS/Windows** gain **self-update** via Sparkle/WinSparkle (package `auto_updater`): downloads in background, "restart to install" card, swap + relaunch. **Linux keeps manual notify.** The manual publication gate on rp-s3 **continues** (now also covering `appcast-{macos,windows}.xml`). Site (`/download`) + in-app card (Cockpit and Android app) keep reading `latest.json` as fallback / the Linux+Android path; card can appear for store install (no origin detection) |

---

## How to update this file

- **New decision closed in conversation** → add a bullet in the right section
- **Reverted decision** → don't delete the original bullet; **strike it through** (`~~text~~`) and add the new one below with date and reason
- **Decision left open** → goes to "Open"
- **Do NOT** edit this file silently during implementation. Decisions exist in explicit conversation

---

## Fork (2026-12-18) — scope and thinking

| Decision | Reason / note |
|---|---|
| **Fork scope: pi-extension + relay + app** | cockpit/site/rp-s3/branding removed; app kept as the only protocol client and relay test harness |
| **Thinking feature adopted (plan 73)** | Ported from the upstream stash; capability gates preserve old apps; relay unchanged |
| **Unique thinking row ids per block** | Fixes `thinking_$inReplyTo` collision on turns with multiple thinking blocks (stash review) |
| **Thinking capability updated per sync** | add when `thinking:true`, delete otherwise — no stickiness |
| **PWA before native** | No way to deploy iOS; web is the primary path (web port plan: ~6–8 small edits) |
