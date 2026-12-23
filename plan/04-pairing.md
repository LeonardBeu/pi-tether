# Plan 04 — Pairing (E2E)

Goal: implement QR pairing + E2E crypto between the **app** (Flutter) and **pi-extension** (Node) via the **relay** (Rust). MVP model: **1 pairing = 1 session**.

Expected outcome at the end: running `/remote-pi` on a live Pi generates a QR, mobile scans it, the handshake closes, and the app talks to that session over an encrypted channel. When the Pi closes, the pairing marks offline. For another session, a new QR.

**This plan does not cover**: switch_session, multi-session list per project, project scope resolution, session history. All of that is out of scope (see `00-decisions.md`, section "Open").

---

## Context

Plan 03 delivered the messaging protocol with JSONL framing and outer envelope `{ peer, ct }`. The `ct` field is currently base64 of plaintext JSON — a placeholder. This plan enables real encryption.

Plan 02 and the 4 personas are already configured and the `.orchestration/` overlay was activated in Plan 03. This plan also touches the 3 subprojects (app + pi-extension + relay) — a natural trigger to use the orchestration overlay.

The scope decision (reverted today, 2026-05-18, from C → A) is in `00-decisions.md` with strikethroughs. Summary:

- Pairing is 1:1 with a Pi session
- No session manager, no project scope, no switch_session
- N sessions = N independent pairings
- When Pi closes, app shows offline (without reconnecting to the other session)

Accepted trade-offs:
- Power user must pair each session separately
- App does not resurrect a historical session — to "go back" to an old session, the dev opens Pi with `--session X` and runs `/remote-pi` again
- No `switch_session` in the protocol (reflect that in `contracts/protocol.md`)

Gain:
- pi-extension doesn't need to expose `SessionManager.list()` or `resume(id)`
- relay doesn't change — pubkey authentication is already per-peer, not per-project
- app UX simplifies: pairing list = session list, no complex state
- ~70% less code vs model C

---

## Fixed decisions (from `00-decisions.md`, still valid)

| Decision | Value |
|---|---|
| Symmetric cipher | ChaCha20-Poly1305 (libsodium `crypto_secretbox_*` or Noise transport) |
| Asymmetric cipher | Curve25519 (libsodium `crypto_kx_*` or Noise XX/IK) |
| Handshake protocol | **To be decided in this plan** between libsodium direct and Noise XX |
| QR validity | 60s, rotates, single-use |
| Forward secrecy | Ephemeral ECDH on each reconnection |
| Safety number | 6 emojis bilateral (Signal-style). Optional, shown after handshake |
| Identity | Pubkey, no username |
| Auth on the relay | Challenge-response (relay signs nonce with its key; peer responds with a signature using its pubkey) |
| Mac storage | `~/.pi/remote/peers.json` (public: pubkeys + names) + Keychain (private: long key) |
| Mobile storage | Keychain (iOS) / Keystore (Android) — peer's pubkey + mobile's long key |
| TLS 1.3 + cert pinning | Mandatory in the app against the relay |
| Pairing lifetime | Persistent until revoke (revoke is not in the MVP — only anticipated) |

---

## Decisions closed in this plan (2026-05-18)

**Q1: handshake protocol → Noise XX (Path C)**

Chosen stack:
- **Node** (pi-extension): `noise-protocol` (npm) — pure Noise XX implementation, no libp2p coupling
- **Dart** (app): `cryptography` (dint.dev) as base + implement Noise XX manually following the [official spec](https://noiseprotocol.org/noise.html) in ~200 LOC. There is no mature pure-Dart Noise XX lib (`noise_protocol_framework` has only 69 downloads/wk — risky for critical crypto)
- **Rust** (relay): `ed25519-dalek` for challenge-response. The relay **does not participate** in Noise — it only authenticates peers and routes ciphertext

Mandatory validation:
- Official Noise test vectors for the manual Dart
- Node↔Dart roundtrip on localhost before declaring done

**Q2: Dart crypto package → `cryptography` (dint.dev)**

309k downloads/week, X25519 + ChaCha20-Poly1305 + HKDF + Ed25519 all present. Hybrid (platform crypto + Dart fallback). Replaces what was pre-considered (`sodium_libs`).

---

## Expected final structure

```
remote_pi/
├── .orchestration/
│   ├── contracts/
│   │   ├── protocol.md                    ← (já existe — atualizar, passo 6)
│   │   └── pairing.md                     ← passo 1 (fonte de verdade)
│   └── tasks/                             ← novo, gerado pelo orquestrador
│       ├── 04-01-contract.md
│       ├── 04-02-pi-extension.md
│       ├── 04-03-app.md
│       ├── 04-04-relay-auth.md
│       └── 04-05-roundtrip.md
├── pi-extension/
│   └── src/pairing/                       ← passo 2
│       ├── qr.ts                          ← gera QR (token + pubkey + relay URL)
│       ├── handshake.ts                   ← responde Noise XX como responder
│       ├── crypto.ts                      ← wrapping libsodium
│       ├── storage.ts                     ← ~/.pi/remote/peers.json + Keychain
│       └── pairing.test.ts                ← roundtrip
├── app/
│   └── lib/pairing/                       ← passo 3
│       ├── qr_scanner.dart                ← câmera + parse
│       ├── handshake.dart                 ← inicia Noise XX como initiator
│       ├── crypto.dart                    ← wrapping
│       ├── storage.dart                   ← Keychain/Keystore via flutter_secure_storage
│       └── pairing_test.dart              ← unit
└── relay/
    └── src/auth/                          ← passo 4
        ├── mod.rs
        ├── challenge.rs                   ← challenge-response no connect
        └── auth_test.rs                   ← unit
```

Note: the relay authenticates the pubkey at WS connect time, but **does not decrypt the payload**. E2E crypto is between app and pi-extension. The relay sees only `{ peer, ct }`.

---

## Step 1 — `.orchestration/contracts/pairing.md`

**Purpose**: source of truth for pairing. App, pi-extension and relay implement derived types.

**Minimum content**:

```markdown
# Contrato — Pareamento

## QR payload

URI scheme: `remotepi://pair?...`

Campos (query string, URL-encoded):
- `t` — token efêmero (16 bytes, base64url). Single-use. Válido por 60s.
- `pk` — pubkey de longo prazo do Mac (Curve25519, 32 bytes, base64url)
- `r` — URL do relay (ex: `https://relay-rp1.jacobmoura.work`)
- `n` — nome legível da sessão (ex: `remote_pi/feature/protocol`). UTF-8, max 80 chars.

QR rotaciona a cada 60s no terminal do Pi. Cada QR aceita 1 scan.

## Handshake (Noise XX, papéis fixos)

- **Initiator**: app (mobile)
- **Responder**: pi-extension (Mac)
- Roteado via relay (que vê só ciphertext do handshake)

Sequência:
1. App escaneia QR, valida `t` ainda não expirou
2. App conecta no relay com sua pubkey efêmera
3. App envia mensagem 1 do Noise XX → relay roteia pro Mac (identificado por `pk` do QR)
4. Pi-extension valida `t`, responde mensagem 2 com sua pubkey de longo prazo
5. App envia mensagem 3 com sua pubkey de longo prazo + autenticação
6. Ambos derivam chaves de sessão (rx + tx)
7. Token `t` é marcado consumido em pi-extension

## Safety number

Após handshake completo, ambos lados derivam um número de segurança bilateral:
- 6 emojis de um alfabeto de 256 (ex: lista emoji-256 já publicada)
- Derivação: HKDF(handshake_hash, "remotepi/safety/v1", 6 bytes) → 6 emojis
- Exibido no app e no terminal do Pi
- Usuário compara visualmente; se bater = sem MITM

## Storage pós-handshake

### No Mac (`~/.pi/remote/peers.json`)
```json
{
  "peers": [
    {
      "name": "iPhone do Jacob",
      "remote_pk": "<base64>",
      "session_id": "<uuid>",
      "session_name": "remote_pi/feature/protocol",
      "paired_at": "2026-05-18T19:00:00Z"
    }
  ]
}
```

### No Mac (Keychain)
- Chave de longo prazo (privada) — singleton por Mac
- Bridge: comando `security add-generic-password ...`

### No mobile (Keychain/Keystore)
```
service: dev.remotepi.peers
account: <session_id ou hash do remote_pk>
data: {
  "remote_pk": "...",
  "local_pk": "...",
  "local_sk": "...",     # chave longa do mobile
  "session_name": "...",
  "relay_url": "...",
  "paired_at": "..."
}
```

## Reconexão

Em cada reconexão:
- ECDH efêmero (nova chave temporária a cada sessão de WS) garante forward secrecy
- Identidade autenticada pela chave de longo prazo (não muda)
- Se `remote_pk` não bate com o salvo → mostra erro "fingerprint mudou — possível MITM ou re-pareamento manual necessário"

## Revoke (não implementado no MVP — apenas previsto)

- Mac: remover entrada de `~/.pi/remote/peers.json` + revogar via `/remote-pi revoke <nome>`
- Mobile: remover entrada do Keychain/Keystore via UI de settings
- Sem propagação remota — cada lado limpa seu próprio storage
```

**Acceptance criterion**: file exists, read by the orchestrator as `contracts/pairing.md`, referenced by steps 2-4.

---

## Step 2 — pi-extension: QR + handshake + storage

**Location**: `pi-extension/src/pairing/`

**Purpose**: generate an ephemeral QR, respond to the Noise XX handshake coming from the app, persist the peer.

**New commands exposed by Pi**:
- `/remote-pi` — generates QR (60s, rotates until someone pairs or the cancel command)
- `/remote-pi list` — lists persisted peers
- `/remote-pi revoke <nome>` — anticipated in the contract, leave as `TODO` in the MVP

**Dependencies to install** (pi-extension/package.json):
- `noise-protocol` — pure Noise XX (decided)
- `qrcode-terminal` — render QR in the terminal
- `keytar` — Node Keychain wrapper
- `tweetnacl` or `@noble/ed25519` — only to sign the relay's challenge (Ed25519 separate from Noise's X25519)

**Acceptance criterion**:
- `/remote-pi` on a running Pi displays a scannable QR (~30 chars/side)
- QR is regenerated every 60s
- Mobile scans → handshake closes → safety number appears on both sides
- `~/.pi/remote/peers.json` gains an entry
- Roundtrip test in `pairing.test.ts` simulates a local app with Noise initiator and closes the handshake

---

## Step 3 — app: scanner + handshake + storage

**Location**: `app/lib/pairing/`

**Purpose**: scan the QR, start Noise XX, derive the safety number, persist the pairing in the Keychain.

**Dependencies to install** (`app/pubspec.yaml`):
- `mobile_scanner` — modern QR scanner (replaces legacy `qr_code_scanner`)
- `flutter_secure_storage` — Keychain/Keystore wrapper
- `cryptography` — X25519, ChaCha20-Poly1305, HKDF, Ed25519 (decided — see Q2)

Noise XX is implemented by hand over `cryptography`, in `lib/pairing/noise.dart`, following the spec literally. Official Noise test vectors (in `app/test/noise_vectors.dart`) guarantee compatibility with the Node side.

**Minimal UI** (already seen in the mockup):
- "Pair device" screen with QR viewfinder
- After scan: safety number screen (6 emojis) with "Confirm" and "Different" buttons
- Success: goes straight to the chat screen for that session (there is no list in the MVP — 1:1)

**Acceptance criterion**:
- App scans a valid QR → handshake closes in <3s on localhost
- Expired QR shows error "QR expired, generate another on the Mac"
- Safety number appears and matches the Pi terminal's
- Pairing saved in Keychain (verified with `flutter_secure_storage.readAll()`)
- Next app open reconnects automatically to the saved peer

---

## Step 4 — relay: challenge-response (peer authentication)

**Location**: `relay/src/auth/`

**Purpose**: authenticate the pubkey before allowing the WS to establish a channel. The relay does not decrypt the payload — it only prevents unauthenticated peers from being routed.

**Mechanism**:
1. Client opens WS, sends `{ "type": "hello", "pubkey": "..." }`
2. Relay responds `{ "type": "challenge", "nonce": "<32 bytes random>" }`
3. Client signs `nonce` with its long-term private key and sends `{ "type": "auth", "sig": "..." }`
4. Relay validates the signature with the declared `pubkey`
5. If valid → adds peer to routing. If not → closes WS

**Crypto**: Ed25519 (libsodium `crypto_sign_*`) — separate from the Curve25519 used for X25519/Noise. Convention: Ed25519 for identity, X25519 for key agreement.

**Relay dependencies** (`Cargo.toml`):
- `ed25519-dalek` or `dalek-cryptography` — Ed25519 verification
- `rand` (already has it) — nonce

**Acceptance criterion**:
- Client without `hello` → WS closes in <100ms
- Client with invalid signature → WS closes
- Client with valid signature → messages route to the destination peer
- Test `auth_test.rs` covers the 3 cases

---

## Step 5 — Integrated roundtrip (3 sides)

**Purpose**: validate that everything connects end-to-end with real encryption.

**Scenario**:
1. Start local relay (`cargo run` in the relay)
2. Start pi-extension on a local Pi (`pi --no-auto-quit` + `/remote-pi` command)
3. App on an iOS simulator scans the QR
4. Handshake closes, safety number matches
5. App sends `user_message`, pi-extension receives via encrypted channel
6. Pi processes, returns streaming `agent_chunk`
7. App renders
8. Kills the Pi → app shows offline in <5s

**Acceptance criterion**:
- The scenario above runs end-to-end without errors
- Wireshark/tcpdump on the relay confirms `ct` is opaque (not JSON-readable)
- Restarting the app reconnects automatically without a new pairing
- 2 Pi terminals in the same folder = 2 distinct QRs = 2 independent pairings (no interference)

---

## Step 6 — Reflect changes in `contracts/protocol.md`

**Purpose**: remove types that were reverted along with the scope decision.

**Remove** from protocol.md (if present):
- `switch_session` type
- `list_sessions` type in the multi-session shape
- Fields related to `project_scope`

**Keep** (related to 1:1 pairing ↔ session):
- `user_message`, `agent_chunk`, `tool_request`, `approval`, `error`, `ping`/`pong`

**Acceptance criterion**:
- `contracts/protocol.md` reflects only the types of MVP A
- Fixtures in `contracts/fixtures/` remove any multi-session scenario
- pi-extension, app and relay implement derived types with no dead code

---

## Definition of Done

- [x] `.orchestration/contracts/pairing.md` written (step 1)
- [x] Q1 and Q2 decided in explicit conversation (Noise XX + SHA-256, `cryptography` on Dart)
- [x] `.orchestration/contracts/emoji_alphabet_256.txt` canonical (shared between Dart/Node)
- [x] `pi-extension/src/pairing/` implemented (step 2) — Noise XX SHA-256 + cacophony test vector passes
- [x] `app/lib/pairing/` implemented (step 3) — manual Noise XX over `cryptography`
- [x] `relay/src/auth/` implemented (step 4) — Ed25519 challenge-response
- [ ] Integrated roundtrip passes (step 5) — **parking** (decision to skip for now, resume when doing manual testing)
- [x] `contracts/protocol.md` updated for 1:1 (step 6 — done before Wave 1)
- [x] `~/.pi/remote/peers.json` persists correctly on the Mac (validated in Extension unit test)
- [ ] Mobile reconnects automatically after reopening the app (depends on step 5)
- [ ] 2 Pi terminals = 2 independent pairings (depends on step 5)
- [ ] Safety number matches visually in at least 1 manual test (depends on step 5)
- [ ] Final commit per wave (orchestrator): `pairing: e2e crypto + qr + storage`

---

## Execution notes

1. **Use the `.orchestration/` overlay** activated in plan 03. Each subproject receives its task via `[ORCH:04-NN]` and writes `results/04-NN.md`.
2. **Wave 0**: step 1 (contract). Wave 1: steps 2+3+4 in parallel. Wave 2: step 5 (roundtrip, sequential). Wave 3: step 6 (reflect changes in the protocol, sequential).
3. **Don't roll manual crypto** — if in doubt, stop and ask. "Don't invent a protocol" is a fixed principle.
4. **Cert pinning in the app** — add it when the relay has real TLS (probably in plan 06 when deciding hosting). In the local MVP, leave pinned to the dev cert (mkcert) and document it.

---

## Next plans

- **`05-mvp-features.md`** — app features beyond pairing: chat UI, inline approval cards, streaming indicator, settings, revoke. Complete UX of what we already have encrypted.
- **`06-relay-deploy.md`** — where to host, TLS, costs, self-hosted fallback. Includes real cert pinning and domain.
- **`07-v2-multi-session.md`** (eventual, **only with real demand**) — revert to C: project scope, multi-session list, switch_session. Check beforehand whether the decision to cut it for the MVP was correct.
