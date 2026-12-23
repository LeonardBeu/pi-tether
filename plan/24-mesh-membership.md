# Plan 24 — Owner membership persisted on the relay

Goal: persist the **list of peers (Pis) + nicknames** that belong to an Owner in a stateful store on the relay, signed by the Owner-key, with automatic recovery when reinstalling the app or changing devices. Directly resolves the scenario observed after Wave 2 of plan/23: "I reinstalled the app, the identity came back via iCloud, but peers disappeared → app goes to welcome".

This is the **first concrete paving** of the PC-mesh vision (see memory `project-vision-pc-mesh`). Here the relay stops being stateless and becomes a "notary of authenticated copies": it stores blobs signed by the Owner-sk, and any client verifies locally.

---

## Context and relation to plan/23

After Wave 2 of plan/23:
- Owner-key syncs via iCloud Keychain / Block Store (plugin `remote_pi_identity`)
- Peer list lives **only locally** in `flutter_secure_storage` (without `synchronizable`)
- Manual re-pairing when reinstalling/changing devices was a trade-off **accepted as temporary**

This plan closes that gap, keeping the Owner-key where it is (platform) and moving membership to the relay as a signed authority.

### What changes in the nature of the relay

Today (post-plan 23):
- Stateful for rooms/presence in memory (not persisted)
- No disk
- `~1k LOC Rust`

After this plan:
- Stateful for rooms/presence in memory **+ persistence of mesh_versions in SQLite**
- One-table schema
- ~150-250 new LOC

Stays **neutral**: the relay validates the signature but never decides membership — it only stores what was signed by the Owner. Compromising the relay allows denying service, not forging membership (no Owner-sk).

Formal revision of a fixed decision: the `00-decisions.md` line "Relay stateless" gets a strikethrough with a note pointing to this plan.

---

## Decisions fixed in this plan

| Decision | Value |
|---|---|
| Authority | Owner-key (Ed25519) is the single source of truth. Relay verifies the signature, never decides membership |
| Storage on the relay | **SQLite** (one table `mesh_versions`). Embedded, no extra server. Self-hosting stays trivial |
| Versioning | Monotonically increasing (`version: int`). Anti-rollback: client rejects a version lower than the last one seen locally |
| Concurrency | **Last-write-wins** (LWW). Two devices editing at the same time → the last to publish wins. The client that lost re-fetches and notices the overwrite. Accepted for MVP for simplicity |
| Blob content | **Plaintext signed** — relay stores signed JSON but in the clear. Relay knows the social topology (who owns which Pis, nicknames). Coherent with public relay model + self-hosting recommendation |
| Encrypt nicknames? | **No in the MVP.** Documented trade-off. The "opaque encrypted blob" variant stays as an evolution if real demand appears |
| HTTP endpoint | `POST /mesh/<owner_pk_hash>` (write), `GET /mesh/<owner_pk_hash>` (read). HTTP separate from the WebSocket — the relay already exposes `/health` on a separate port, analogous model |
| Identification | `owner_pk_hash = sha256(owner_pk)` in the URL. Raw `owner_pk` in the body for verification |
| Who publishes | Any device with the Owner-sk (in plan/23 all mobile devices have it via Keychain). The signature proves authorization |
| Pi-extension | Consumes mesh_versions at startup + periodically (polling). If it is no longer listed, it disconnects (self-revoke) |
| SQLite backup | Relay's operational concern. Not the responsibility of the protocol plan |

---

## Decisions closed (2026-05-23, defaults for Wave 1)

- **Q1 — Polling frequency**: **60s in foreground** + on-demand read at boot, WS reconnect, and mutations. Push via WS stays as a future optimization.
- **Q2 — Version retention**: **only the last version per `owner_pk_hash`** (UPSERT). No history in the MVP.
- **Q3 — First mesh_versions**: client always `GET`s before `POST`ing. If the relay returns `404`, it assumes `current_version = 0` and publishes `version: 1`. Initial concurrency resolved via LWW (last wins).
- **Q4 — Size limit**: **defensive cap of 500KB** on the relay (responds `413 Payload Too Large` if body is above). Client imposes no cap of N peers — trusts that 500KB is absolute slack in practice.
- **Q5 — Client that lost the LWW**: detects it by comparing the published blob with the blob returned in the next poll. **Logs a warning + silently accepts the loss.** No automatic retry in the MVP.

---

## Expected final structure

```
remote_pi/
├── relay/
│   ├── Cargo.toml                            ← adds rusqlite, sha2, ed25519-dalek (already has it)
│   ├── src/
│   │   ├── lib.rs
│   │   ├── main.rs                           ← initializes SQLite + mounts HTTP router
│   │   ├── mesh/                             ← new module
│   │   │   ├── mod.rs
│   │   │   ├── store.rs                      ← SQLite wrapper (upsert/get by hash)
│   │   │   ├── handler.rs                    ← HTTP handlers GET/POST
│   │   │   ├── verify.rs                     ← Ed25519 validation + monotonic version
│   │   │   └── types.rs                      ← MeshBlob, MeshVersion structs
│   │   └── handlers/...
│   ├── tests/mesh_test.rs                    ← integration: post + get + anti-rollback
│   └── migrations/
│       └── 001_mesh_versions.sql             ← initial schema
├── app/
│   ├── lib/
│   │   ├── data/mesh/                        ← new module
│   │   │   ├── mesh_client.dart              ← HTTP client against the relay
│   │   │   ├── mesh_blob.dart                ← canonical (de)serialization + signature
│   │   │   └── mesh_sync_service.dart        ← orchestrates publish/consume + poll
│   │   ├── pairing/storage.dart              ← PairingStorage becomes a cache; source is MeshClient
│   │   └── config/dependencies.dart          ← registers MeshClient + MeshSyncService
│   └── test/data/mesh/...
├── pi-extension/
│   ├── src/
│   │   ├── mesh/                             ← new module
│   │   │   ├── client.ts                     ← HTTP fetch + Ed25519 verify
│   │   │   └── self_revoke.ts                ← poll + self-disconnect
│   │   └── index.ts                          ← starts mesh client at bootstrap
│   └── src/mesh/client.test.ts
└── plan/24-mesh-membership.md                ← this file
```

---

## Mesh blob structure (canonical)

```json
{
  "version": 18,
  "issued_at": 1747958400000,
  "owner_pk": "<base64>",
  "members": [
    {
      "remote_epk": "<base64>",
      "relay_url": "https://relay-rp1.jacobmoura.work",
      "paired_at": "2026-05-15T10:30:00Z",
      "nickname": "Mac do trabalho"
    },
    ...
  ]
}
```

Signed wrapper (what goes in the POST body and in the database):

```json
{
  "blob": "<base64 of the JSON above, canonicalized — keys sorted, no spaces>",
  "sig": "<base64 of the Ed25519 sig over blob bytes>"
}
```

Canonicalization matters for deterministic verification — different JSON serializers can produce different bytes for the same logical object. Decision: use JSON with keys sorted alphabetically + separators `,` and `:` without spaces. Same rule in Dart, Rust, TypeScript.

---

## HTTP API

### `POST /mesh/<owner_pk_hash>`

Request body:
```json
{
  "blob": "<base64>",
  "sig": "<base64>"
}
```

Server:
1. Decodes `blob` (base64 → JSON bytes)
2. Parses to extract `owner_pk` and `version`
3. Verifies `sha256(owner_pk) == owner_pk_hash` in the URL
4. Verifies `Ed25519::verify(blob_bytes, sig, owner_pk)`
5. Reads current version from the database. If it exists and `new_version <= current_version` → 409 Conflict
6. UPSERT in the table
7. 200 OK with `{version, updated_at}`

Responses:
- `200 OK` — stored
- `400 Bad Request` — invalid JSON, broken base64, non-numeric version
- `403 Forbidden` — invalid signature or owner_pk_hash mismatch
- `409 Conflict` — version is not greater than current (caller must re-fetch and retry)
- `413 Payload Too Large` — blob > 500KB (defensive)

### `GET /mesh/<owner_pk_hash>?since=<version>`

Optional query `since`. If `current_version <= since`, returns 304 Not Modified (client already has the latest).

Response body (200):
```json
{
  "blob": "<base64>",
  "sig": "<base64>",
  "version": 18,
  "updated_at": 1747958400000
}
```

Responses:
- `200 OK` — returns current version
- `304 Not Modified` — client is already up to date
- `404 Not Found` — owner_pk_hash was never published

**Notes**:
- Endpoint requires no authentication — anyone who knows `owner_pk_hash` can read. But only whoever has the Owner-sk can forge a signed version. "Public but verifiable" model, coherent with `assetlinks.json` or DNS TXT records.
- Rate limit per IP + per owner_pk_hash recommended (same posture as the WS relay).

---

## SQLite schema

```sql
CREATE TABLE IF NOT EXISTS mesh_versions (
    owner_pk_hash TEXT PRIMARY KEY,
    owner_pk      BLOB NOT NULL,    -- raw 32 bytes to avoid re-derivation
    version       INTEGER NOT NULL,
    blob          BLOB NOT NULL,    -- canonical JSON bytes
    sig           BLOB NOT NULL,    -- 64 bytes Ed25519
    updated_at    INTEGER NOT NULL  -- ms epoch
);

CREATE INDEX idx_mesh_updated ON mesh_versions(updated_at);
```

Single table, UPSERT by `owner_pk_hash`. Simple, atomic, sufficient.

---

## Waves

### Wave 1 — Relay: SQLite + HTTP endpoints + verify

**Location**: `relay/src/mesh/`

**Changes**:
- Add `rusqlite` dependency (with bundled SQLite — no external dep)
- Add `sha2` to compute `owner_pk_hash`
- `ed25519-dalek` already exists (used in challenge-response)
- New `mesh/` module:
  - `store.rs` — `MeshStore::new(path)` opens a connection; `upsert(owner_pk_hash, blob, sig, version)`; `get(owner_pk_hash, since)`
  - `verify.rs` — `verify_blob(blob_bytes, sig, owner_pk) -> Result<MeshHeader, VerifyError>` returning extracted version + owner_pk
  - `handler.rs` — HTTP handlers using the same framework as `/health` (probably `axum` or `hyper` directly)
  - `types.rs` — `MeshBlob`, `MeshEnvelope` structs
- In `main.rs`: initializes `MeshStore` + mounts endpoints on the relay's HTTP port (same as `/health`, or a new port — ops decision)
- Migration applied idempotently at boot
- Tests in `relay/tests/mesh_test.rs`: valid post → get → post v2 → get returns v2; post v1 after v2 → 409; invalid signature → 403; hash mismatch → 403

**Acceptance criterion**:
- `cargo test` passes covering the paths above
- `cargo clippy -- -D warnings` passes
- Endpoint manually reachable via `curl` on the local relay

### Wave 2 — App: mesh client + publish + consume

**Location**: `app/lib/data/mesh/`

**Changes**:
- `MeshClient` — HTTP client using `dio` (already in the app); methods `post(envelope)`, `get(ownerPkHash, since)` returning `Result<MeshEnvelope, AppException>`
- `MeshBlob.signWith(ownerSk)` — builds the signed envelope
- `MeshBlob.verify(ownerPk)` — validates sig
- `MeshSyncService`:
  - `publish(peers, nicknames)` — fetches current version, builds v+1, signs, posts
  - `pullAndApply()` — fetches, validates, updates local `PairingStorage`
  - `startPolling(interval: 60s)` — calls `pullAndApply` periodically while the app is in foreground
  - `pullOnDemand()` — called by the router at key moments (boot, WS reconnect, deep link)
- `PairingStorage`: becomes a local cache hydrated by `MeshSyncService`. Local mutations (pair a new Pi, rename, revoke) publish via `MeshClient`. Network failure → stays pending, retried on the next poll.
- `dependencies.dart`: registers `MeshClient` + `MeshSyncService` in `auto_injector`
- App boot: if `OwnerIdentity.load()` returned an identity **and** `MeshSyncService.pullOnDemand()` returns non-empty → home; otherwise → welcome with "pair your first Pi"

**Acceptance criterion**:
- App reinstalled on an iOS 26 device: identity recovers + peers recover → straight to home
- Peer rename reflects on another device of the same Apple ID after ~60s
- Network failure on publish: changes locally, stays pending, retried on the next poll
- `flutter test` + `flutter analyze` zero issues

### Wave 2D — Pi-extension: multi-channel broadcast (2026-05-23)

Architectural decision closed in this session: revise 08-Q2 of the registry in a direction complementary to Wave 2C. Now **pi-extension** supports **N owners connected simultaneously**, all sharing the same agent session.

Reason: the user has no privacy requirement between Owners paired on the same Mac. The mental model "mesh network watching the session" is coherent with the PC-mesh vision. The current catch-22 ("to pair a new one, you need stop, but stop disconnects the current one") gets resolved.

**Changes**:
- `_appPeerId: string | null` → `_activePeers: Map<string, PeerChannel>` in pi-extension/src/index.ts
- State machine: `idle` → `started`. Removes `paired` state (becomes a derived metric `_activePeers.size > 0`)
- `_cmdPair`: always allows generating QR (no rejection when there is another active)
- `_cmdList`: shows `online/offline` status per peer (no longer "active")
- `_handleSessionSync`: receives sender channel as a parameter; responds via the channel that sent it (not via singleton)
- Helpers: `broadcastToActive(msg)` + `sendToSpecific(peerId, msg)`
- Auto-listener: routes received messages to the right channel via sender peer_id in the envelope
- `_messageBuffer` stays shared (session state is global, all owners see the same history)

**Trade-offs explicitly accepted**:
- Race on simultaneous typing — agent processes in arrival order
- Approval conflict — first to approve wins
- No origin indicator on messages (can be added later via optional metadata if it becomes a pain)
- Owner offline during a session — misses what happened, mirror cache recovers on reconnect

**Acceptance criterion**:
- Two different Owners paired, both connected simultaneously
- Pi-ext sends `agent_chunk` → both apps render in parallel
- New Owner connects → receives full history via session_sync
- `/remote-pi pair` generates QR even if an owner is already connected
- `/remote-pi revoke <id>` deactivates only that owner; the rest continues
- Tests cover multi-channel broadcast + session_sync sender-routing

---

### Wave 3 — Pi-extension: self-revoke

**Location**: `pi-extension/src/mesh/`

**Changes**:
- `MeshClient` (TypeScript) — HTTP fetch, Ed25519 verification with `@noble/ed25519`
- `SelfRevoke` — periodic polling (60s) for each Owner it knows about (reads from `peers.json` the set of distinct `owner_pk`s). If it itself (`my_pubkey`) is no longer in `members` of that Owner → revokes that local pairing + disconnects
- Integration into pi-ext bootstrap: starts poll after WS connection is established
- 404 handling: Owner never published mesh → assumes "all OK for now", continues. Owner may never publish if it's an old client — backward-compat preserved

**Acceptance criterion**:
- Pi-ext running, app revokes via another device of the same Owner → pi-ext detects in ≤60s and disconnects
- Pi-ext keeps working if the Owner never published mesh_versions (old client)
- `pnpm test` covers verify + self-revoke logic

### Wave 4 — End-to-end roundtrip

**Scenario**:
1. iPhone pairs Pi-A and Pi-B; nicknames "Work Mac" and "Home Mac"
2. App publishes mesh_versions v3 (after pairs and renames)
3. iPad with the same Apple ID installs app → identity comes down via iCloud → `pullOnDemand` fetches mesh → sees 2 peers → straight to connected home
4. iPhone revokes Pi-A → publishes v4
5. iPad (in foreground): next poll (≤60s) detects v4 → removes Pi-A locally
6. Pi-A (offline during revoke): when it comes back, next poll detects it left `members` → self-revoke + disconnect

**Acceptance criterion**:
- The scenario above runs end-to-end without extra manual action beyond the expected ones
- LWW trade-off documented if there is concurrent editing

---

## Definition of Done

### Wave 1 — Relay
- [ ] SQLite migration applied at boot
- [ ] POST /mesh with Ed25519 validation + monotonic version
- [ ] GET /mesh with `since` filter
- [ ] Integration tests cover all status codes
- [ ] `00-decisions.md` updated: "Relay stateless" gets strikethrough referencing this plan

### Wave 2 — App
- [ ] `MeshClient` + `MeshSyncService` implemented
- [ ] Boot fetches mesh before deciding welcome vs home
- [ ] Local mutations (pair/revoke/rename) publish automatically
- [ ] 60s polling in foreground
- [ ] Reinstalled app + identity came back → peers come back → straight to home

### Wave 3 — Pi-extension
- [ ] Mesh client + self-revoke implemented
- [ ] Pi-ext exits gracefully upon detecting revocation
- [ ] Backward-compat with Owners without mesh_versions preserved

### Wave 4 — Roundtrip
- [ ] End-to-end scenario validates on physical devices
- [ ] Documented in the app: "your Pi list syncs via relay"
- [ ] memory `project-vision-pc-mesh` updated: mesh_versions stops being roadmap, becomes foundation

---

## Explicit trade-offs

- **Relay stops being stateless.** Becomes "neutrally stateful" — it doesn't decide, only stores signed data. The registry's "Relay stateless" decision goes through strikethrough.
- **Social topology visible to the relay operator.** Who owns which Pis + nicknames in the clear. Mitigation: self-hosting. The "encrypted blob" variant stays as `plan/27` if demand appears.
- **LWW can silently lose concurrent edits.** Accepted for simplicity. Rare scenario in practice (two devices editing exactly the same second).
- **Polling instead of push.** ~60s of latency for propagation. Acceptable for the use case. Push via WebSocket stays as a future optimization.
- **404 when the Owner never published**: backward-compat with old clients. Pi-ext doesn't block — it just has no mesh to consult.

---

## Non-goals

- **No support for multiple Owners per Pi.** Each Pi can be paired with 1 Owner (identity model of plan/23). Multi-tenancy is out of scope.
- **No version history.** Only the last version stays in the database. An audit log is separate roadmap if it becomes a requirement.
- **No blob encryption.** Plaintext signed. The encrypted variant stays as an evolution.
- **No structured rate limiting in the MVP.** Trusts the relay's overall posture. Worth revisiting when launching publicly.

---

## Next plans

- **`plan/25-pc-mesh-bootstrap.md`** — use the `mesh_versions` primitive to authorize new PCs on the PC-to-PC mesh. The phone signs the new PC's entry in the membership; other PCs recognize it via Owner-sig. WebRTC or QUIC for P2P transport.
- **`plan/26-android-live-sync.md`** (optional) — `MeshSyncService` on Android starts using Drive App Folder instead of polling on the relay for lower mobile-to-mobile sync latency.
- **`plan/27-mesh-encryption.md`** (optional) — if social topology on the relay becomes a problem, move to an opaque encrypted blob with a key derived from the Owner-sk.
