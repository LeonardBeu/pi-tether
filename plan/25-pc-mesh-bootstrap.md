# Plan 25 — PC-mesh bootstrap: cross-PC session routing

Goal: extend the **local UDS broker** (plan/19) to reach sessions on **other PCs of the same Owner**, using the relay as Pi-to-Pi envelope transport. When PC-A needs to talk to a session, it decides between UDS (local) or relay forward (remote) transparently — the envelope is the same.

This is the **third paving** of the PC-mesh vision:
- plan/23 = Owner-key cross-device (shared identity)
- plan/24 = signed mesh_versions (membership notary)
- **plan/25 (this one) = cross-PC sessions via envelope forwarding**

Direct PC-to-PC (WebRTC/QUIC) stays out of scope. The relay is the only cross-PC transport in this round.

---

## Pre-existing pieces that make this cheap

| Piece | Where | What it does |
|---|---|---|
| Local UDS broker | `pi-extension/src/session/broker.ts` | Accepts local peers via UDS; routes envelope `{from, to, id, re, body}`; already has `list_peers`, `peer_joined`, `peer_left`, `broadcast` |
| JSONL envelope | `pi-extension/src/session/envelope.ts` | Immutable 5-field schema; UUID v7 time-sortable |
| Leader election | `pi-extension/src/session/leader_election.ts` | One broker per machine (winner of the CWD lock) |
| Multi-Pi in the app | already operable in production | App has N pairings with distinct PCs; sees sessions of each |
| Signed mesh_versions | `relay/src/mesh/` + `app/lib/data/mesh/` | Relay knows Pi-A and Pi-B belong to the same Owner (membership verifiable via Ed25519) |
| Authenticated WS Pi↔Relay | `relay/src/handlers/peer.rs` + `pi-extension/src/transport/relay_client.ts` | Each Pi already has a live channel with the relay; auth by Pi-pubkey |

**What is missing**: give the broker a second "peer type" (remote peers, reachable via relay) and give the relay a new "envelope forward between sibling Pis" route.

---

## Central insight

`Broker._resolveTargets(env)` today resolves `env.to` in the local map of UDS peers. For cross-PC, all it takes is:

1. **Naming**: introduce a composite address `<pc_label>:<peer_name>` (e.g. `casa:sess-3`). Local PC resolves `pc_label == self` → UDS; `pc_label != self` → relay forward
2. **Inventory**: each PC publishes its `peerNames()` to sibling Pis via relay. Local broker keeps a cache `remotePeers: Map<pc_label, string[]>`
3. **list_peers cross-PC**: now returns local + remote, all prefixed, making it explicit who lives where
4. **Forward**: relay accepts an envelope with `to_pc: pc_pubkey` (implicit authentication: both Pis in the same mesh_versions) and delivers to Pi-B's WS

No change to the envelope schema. No change to the agent-network protocol between local peers. Just one more "transport type" under the same abstraction.

---

## Cross-PC identification + UDS injection

Two decisions that affect the whole architecture: **how the destination knows who sent it** (so it can reply) and **how the envelope coming from the relay enters the local broker**.

### Rewriting `from` at the sender

Today the broker forces `env.from = conn.name` when receiving via UDS (anti-spoof defense between local peers). For cross-PC, the sender's **broker_remote** prefixes `from` with its own `pc_label` before packaging for the relay:

```
Session writes on the UDS:      {from:"sess-3", to:"trab:agent-1", ...}
Broker_A forces from:           {from:"sess-3", to:"trab:agent-1", ...}   (idempotent)
broker_remote_A rewrites:       {from:"casa:sess-3", to:"trab:agent-1", ...}
Relay wrapper:                  {type:"pi_envelope", to_pc:"K_B", envelope:{...}}
```

### Relay wrapper carries technical identity

Pi-A authenticates on the relay via WS with Pi-pubkey-A. When it sends `pi_envelope`, the relay appends `from_pc: <pubkey-a>` to the `pi_envelope_in` delivered to Pi-B:

```
Relay → Pi-B:  {type:"pi_envelope_in", from_pc:"K_A", envelope:{from:"casa:sess-3", to:"trab:agent-1", ...}}
```

`from_pc` is **technical ground truth** (pubkey verified by the relay). `envelope.from` is the **readable address** that goes to the destination. Both coexist on the wire but only `envelope` is injected into the broker.

### Anti-spoof on reception

broker_remote_B checks: does `envelope.from` start with the prefix `<pc_label>` corresponding to `from_pc`? Resolves via the siblings cache (`K_A → "casa"`). If it doesn't match (the sender lied about its own prefix), drop + log. Defense against a malicious or compromised Pi trying to impersonate another PC of the mesh.

### Strip prefix + privileged injection

Before injecting into the local broker, broker_remote_B removes the prefix from `to` (the local session doesn't need to know its own `pc_label`):

```
Received:        {from:"casa:sess-3", to:"trab:agent-1", ...}
Injected:        {from:"casa:sess-3", to:"agent-1",      ...}
```

Injection via `Broker.injectFromRemote(env)` — a new method that **skips** the `force from = conn.name` rule. Justification: that rule is anti-spoof defense between local UDS peers (who could lie about `from`); cross-PC has its own defense via the wrapper's `from_pc`.

### Reply is trivial

`agent-1` on PC-B wants to reply:

```
{from:"agent-1", to:"casa:sess-3", id:"r1", re:"u1", ...}
```

Broker_B sees prefix `casa:` → handoff to broker_remote_B → rewrites `from:"trab:agent-1"` → relay → broker_remote_A → injects → `sess-3` receives. No new logic — the prefix that came in A's original `from` is already the correct reply address.

### Audit

`audit.jsonl` marks cross-PC envelopes with an extra field `via:"relay"`. Local stays without that mark. Lets you distinguish the path in debugging.

---

## ACK protocol — `send` with delivery signal

Evolution of the agent-network protocol (plan/19) that **also benefits local UDS**, not just cross-PC. Without it, the sender only knows "broker accepted", not "peer is available to process". We implement it here because broker_remote (Wave B) needs to report status correctly from the start — adding it later would be rework.

### Motivation

Tools today:
- `agent_send` — fire-and-forget. Returns `{ok:true}` when the broker enqueued. Sender doesn't know if the peer received, processed, or is alive
- `agent_request` — send + wait reply (correlation via `re`). Blocks the LLM's turn until the peer replies or timeout

Problems:
- Confusing duplication for the LLM (which to use?)
- No "I'm busy" signal — cooperative coordination impossible
- `request` occupies the LLM's turn **waiting** — expensive and blocking

### Proposed model

**A single tool `agent_send`** that waits for a **fast ACK** (not the content reply) and returns the status:

| Status | Meaning | When |
|---|---|---|
| `received` | Peer is free and will process the message shortly | TS wrapper detects an idle session, marks turn_in_progress, enqueues for the LLM |
| `busy` | Peer is mid-turn — message **discarded** | Wrapper detects turn_in_progress=true |
| `denied` | Peer refused the message | Today hook only (no real code); future: blacklist via `~/.pi/remote/blacklist.json` |

The ACK is generated by the **Pi's TypeScript wrapper**, not by the LLM. Costs no tokens, requires no turn. Response time: microseconds local, ms cross-PC.

### Content reply is asynchronous and uses the same `send`

When the peer eventually processes the message (in its own natural turn), it replies with **another `send`** marking `re:<original-id>`. Sender sees the reply in the inbox on its next turn. No `agent_wait`, no `agent_request`.

```
A.send({to:"B", body:"X?", id:"u1"}) → wait ACK (5s)
                                     → received {via UDS or relay}
A continues its turn immediately

(B's natural turn, eventually)
LLM_B sees u1 in inbox → processes → B.send({to:"A", body:"42", re:"u1"})

(A's next turn)
LLM_A sees reply in inbox with re:u1 → correlates with its own send
```

If B never replies, A simply never sees a reply. No artificial timeout — the skill guides "if the answer didn't come in N turns, consider it lost".

### Wrapper invariants

1. **Turn mutex**: `busy=true` at turn start (LLM thinking OR tool executing); `busy=false` when the turn ends
2. **Atomicity**: check-and-mark is atomic. Two simultaneous messages to an idle session → the first gets `received`, the second gets `busy`
3. **Drop on busy**: message discarded (not enqueued). Sender owns the retry
4. **Received = commitment**: wrapper only answers received if it will deliver to the LLM on the next cycle
5. **ACK timeout = 5s default**. Wrapper responds in ms; 5s is absolute slack. Cross-PC can bump to 10s if relay latency justifies it (parametrizable)

### Retry policy (agent-network skill)

Sender LLM learns via skill:

| Received status | Recommended action |
|---|---|
| `received` | Continue. Reply (if it comes) will appear in a future turn |
| `busy` | Retry 2x with backoff (2s, 5s). If still busy → abandon or notify human |
| `denied` | Abandon immediately. Log for the human |
| `transport_error: offline` (cross-PC) | Peer is not connected. No immediate retry — the sibling may come back; try again in 1min or give up |
| `transport_error: not_authorized` (cross-PC) | Broken configuration. Abandon |
| Timeout without ACK | Treated as generic transport_error. Investigate |

Retries are the responsibility of the **LLM via skill**, not the broker. Keeps the broker dumb and predictable.

### Cross-PC implication (affects Wave A)

The `pi_envelope_error` I had designed in Wave A becomes a **subset** of the ACK:

- Relay-level (transport): `transport_error: offline | not_authorized | bad_envelope`
- Peer-level (Pi-B wrapper): `received | busy | denied`

Pi-B's wrapper generates the ACK envelope (`{body:{type:"ack", status:"received"}}`) which travels back via relay to Pi-A. Same status machine, same tool.

### Compatibility

- `agent_request` becomes deprecated. Sugared wrapper over `send` for one cycle — emits a warning in the log. Remove in a future plan
- Agents that used `request` need to migrate to the event-driven pattern (send + observe inbox). The updated skill covers this
- Wire backward-compat: old peer without ACK responder → sender sees 5s timeout → treats it as `transport_error: no_ack`

---

## Decisions fixed in this plan

| Decision | Value |
|---|---|
| Cross-PC transport | **Relay forward** (existing WS). Direct PC-to-PC deferred to the future |
| Global naming | `<pc_label>:<peer_name>`. `pc_label` comes from the Pi's nickname (assigned by the Owner at pairing). Nickname collision is already prevented in the app |
| PC technical address | Pi-pubkey (Ed25519). `pc_label` is UX; relay routes by pubkey |
| Forward authorization | Relay consults the Owner's `mesh_versions`. Pi-A can send to Pi-B if both are in the same signed list. 403 if not |
| Who initiates Pi-A↔Pi-B pairing | **Nobody explicitly.** The "connection" is virtual: relay routes packets based on mesh_versions + WS online state. No additional handshake between Pis |
| Inventory (sync) | Push via relay when the local broker changes (`peer_joined`/`peer_left`) + lazy pull when consulting `list_peers` cross-PC. No fixed polling |
| Cache TTL on remote inventory | **5min** (defensive). Proactive push eliminates staleness in practice |
| "Remote PC offline" error | Envelope with remote `to` and PC-B offline → local broker returns a **system error** to the sender (envelope with `body.type="route_error"`) |
| Plaintext cross-PC | Relay sees envelopes in the clear (same social trade-off as plan/24). Opaque encryption deferred to a future plan |
| Compatibility | Local envelopes (`to` without prefix) keep working unchanged. Prefixing is opt-in for cross-PC |

---

## Expected structure

```
remote_pi/
├── relay/
│   ├── src/
│   │   ├── handlers/
│   │   │   └── pi_forward.rs                   ← new: Pi↔Pi envelope forward handler
│   │   ├── peers/registry.rs                   ← expose "WS by Pi-pubkey" lookup
│   │   └── mesh/verify.rs                      ← reuse to check same-Owner
│   └── tests/pi_forward_test.rs
│
├── pi-extension/
│   ├── src/
│   │   ├── session/
│   │   │   ├── broker.ts                       ← _resolveTargets understands "<pc>:" prefix
│   │   │   ├── broker_remote.ts                ← new: remotePeers cache + push notify
│   │   │   └── envelope.ts                     ← unchanged
│   │   ├── transport/
│   │   │   └── pi_forward_client.ts            ← new: send_envelope_to_pi(pubkey, env)
│   │   ├── mesh/
│   │   │   └── siblings.ts                     ← already planned; sibling Pis cache
│   │   └── index.ts                            ← wire broker_remote at boot
│   └── src/extension.test.ts
│
├── app/
│   ├── lib/
│   │   ├── data/
│   │   │   └── mesh/                           ← already has it; no change
│   │   └── ui/
│   │       └── chat/                           ← future: optional cross-PC aggregation (Wave E)
│   └── test/
│
└── plan/
    └── 25-pc-mesh-bootstrap.md                 ← this file
```

---

## Wave 0 — ACK protocol on the local UDS broker

**Scope**: implement the ACK machine in the **local broker + Pi wrapper + tools** before touching cross-PC. Validate the event-driven model in a simple environment. Cross-PC (following waves) starts with a working ACK.

### Steps

1. **Pi wrapper tracks `turn_in_progress`**:
   - `pi.on("turn_start")` → mark true (including tools executing)
   - `pi.on("turn_end")` → mark false
   - Investigate whether `@mariozechner/pi-coding-agent` exposes these hooks; if not, instrument via SessionManager
2. **Broker.injectEnvelope** (delivery to the UDS peer) gains **ACK auto-reply**:
   - Before write on the destination peer's socket, synchronous dispatch: peer is busy? → reply ACK busy to the sender, drop envelope
   - Idle → mark peer busy, write on the socket (deliver the envelope), reply ACK received to the sender
   - Atomicity via simple lock (Node single-thread helps, but if there's async on the path use an explicit mutex)
3. **`agent_send` tool**: starts waiting for the ACK (Promise resolved when the ACK envelope arrives via `re:<send-id>`). Timeout 5s. Returns `{status: "received"|"busy"|"denied"|"timeout"}`
4. **Deprecation of `agent_request`**: stub that internally does `send + observe inbox by re`. Log warning. Document migration in the skill
5. **agent-network skill**: updated with:
   - Event-driven pattern (send returns status, reply comes asynchronously)
   - Retry matrix per status (received/busy/denied)
   - How to observe the inbox for a reply (in a future turn)

### Acceptance criterion

- `agent_send` returns `received` in <100ms when the peer is idle
- 2nd `agent_send` during the peer's turn returns `busy`
- Reply via another `send` with `re` arrives at the sender in a subsequent turn
- `agent_request` keeps working but emits a warning
- `pnpm test` covers the received/busy matrix + async reply

---

## Wave A — Relay: Pi↔Pi envelope forward handler

**Scope**: relay accepts a new WS message type from a Pi asking "forward this envelope to the Pi with pubkey X". Verifies via mesh_versions that both belong to the same Owner. Forwards to the recipient's WS.

### Protocol (sketch)

WS client (Pi-A) → Relay:
```json
{
  "type": "pi_envelope",
  "to_pc": "<pi-b-pubkey-base64>",
  "envelope": { "from": "casa:sess-3", "to": "trab:agent-1", "id": "...", "re": null, "body": {...} }
}
```

Relay → Pi-B (via WS):
```json
{
  "type": "pi_envelope_in",
  "from_pc": "<pi-a-pubkey-base64>",
  "envelope": { ... }  // verbatim
}
```

**ACK from Pi-B's wrapper** (generated by Wave 0's machine, travels back the same way):
```json
// Pi-B → relay → Pi-A
{
  "type": "pi_envelope",
  "to_pc": "<pi-a-pubkey-base64>",
  "envelope": { "from": "trab:_wrapper", "to": "casa:sess-3", "id": "<new>", "re": "<original-id>",
                "body": { "type": "ack", "status": "received" } }
}
```

**Transport errors** (relay didn't even reach Pi-B) — generated by the relay directly:
- `transport_error: offline` (no WS for to_pc)
- `transport_error: not_authorized` (not mesh-siblings)
- `transport_error: bad_envelope` (invalid envelope)

Format:
```json
// Relay → Pi-A
{
  "type": "pi_envelope_in",
  "from_pc": "<relay>",
  "envelope": { "from": "_relay", "to": "casa:sess-3", "id": "<new>", "re": "<original-id>",
                "body": { "type": "transport_error", "reason": "offline" } }
}
```

Advantage: everything arrives as a normal envelope with `re:<send-id>`. The `agent_send` tool on Pi-A already knows how to correlate (same machine as Wave 0).

### Decisions

- **Implicit Owner-pubkey**: can come from local cache (relay knows the Pi's Owner via the initial pair flow) or via a mesh_versions query. Decide: start via mesh_versions (simpler, no new in-memory state). Optimization comes later.
- **No offline queue**: if Pi-B is offline, fail immediately (route_error). Pi-A decides whether to retry or mark it as a failure for the user. Relay doesn't store.
- **No cross-PC broadcast in this round**: `to_pc` is unicast by Pi-pubkey. Multicast (envelope to all sibling Pis) stays as an evolution.

### Steps

1. **Add `pi_envelope` to the existing WS protocol** (Pi↔Relay). Reuse the current codec
2. **Handler `pi_forward.rs`**: parse + verify mesh membership + lookup Pi-B's WS + forward
3. **Verify via mesh_versions**: helper that loads the Owner's most recent blob from Pi-A and checks if to_pc is on the list. In-memory cache (TTL 60s) to avoid a SQLite hit per message
4. **Integration tests**:
   - happy path: Pi-A → Pi-B with both online + same-Owner → delivery
   - Pi-B offline → route_error
   - Pi-A and Pi-B on different Owners → 403
   - Malformed envelope → 400

### Acceptance criterion

- Endpoint functional via integration test in `relay/tests/`
- `cargo test` passes
- Additional latency ≤ 50ms p99 on loopback

---

## Wave B — Pi-extension: broker_remote (cache + push)

**Scope**: new `broker_remote.ts` module that keeps the `Map<pc_label, string[]>` cache of peers known on other PCs, fed by proactive push via relay and lazy pull when someone asks `list_peers`.

### Sub-components

1. **Cache**: `RemotePeers` with 5min TTL per entry. Manual refresh on receiving `pi_envelope_in` with `body.type="peers_update"`
2. **Local publisher**: when the local broker emits `peer_joined`/`peer_left`, `broker_remote` sends an envelope `{body: {type:"peers_update", peers: [...current]}}` to **all** sibling Pis (via Wave A — one forward per sibling). That envelope does NOT enter the destination's UDS broker — it is intercepted by `broker_remote` there
3. **Subscriber**: on receiving `peers_update` from a Pi-X, updates the cache `remotePeers["<pc_label>"]`
4. **Bootstrap**: at boot, after `siblings.ts` lists sibling Pis, sends `{body: {type:"peers_request"}}` to each. Each replies with `peers_update`
5. **PC label**: comes from the published manifest (plan/24 evolution: or simply from the nickname). Each Pi needs to know its own `pc_label`

### Steps

1. Implement `broker_remote.ts` with the API:
   - `getRemotePeers(pcLabel): string[]`
   - `getAllRemote(): Record<pcLabel, string[]>`
   - `onLocalPeersChanged(peers: string[])` — called by the broker
   - `handleIncomingPiEnvelope(env)` — interceptor for control envelopes (`peers_update`, `peers_request`, `route_error`)
2. Wire in `index.ts`: instantiate after local broker + after siblings are loaded
3. Hook on the local broker: emit changes when a peer enters/leaves
4. Tests with a mock of `pi_forward_client`

### Acceptance criterion

- Boot of Pi-B with Pi-A online → Pi-B has `remotePeers[<a>]` populated in ≤500ms
- `peer_joined` on Pi-A → Pi-B sees the update in ≤1s without polling
- Pi-A goes offline → Pi-B keeps the entry in the cache (TTL 5min), but an envelope for it will result in `route_error`
- `pnpm test` covers cache TTL + push + interception of control envelopes

---

## Wave C — Broker: routing by `<pc>:` prefix

**Scope**: extend `Broker._resolveTargets` to understand the prefix. Add a cross-PC send path via `pi_forward_client`.

### Steps

1. **Address parser**: helper `parseAddress(to: string) → {pcLabel, peerName} | null` (null if no prefix = local)
2. **In `_route`**:
   - No prefix OR prefix == self → current path (UDS)
   - Prefix != self → look up in `remotePeers`:
     - If peer exists → `pi_forward_client.send(pcPubkey, env)`
     - If peer doesn't exist (cache miss) → try refresh via synchronous `peers_request` with 2s timeout; failure → `route_error`
3. **Relay error reply**: `pi_envelope_error` arrives via WS → broker_remote injects a `route_error` envelope into the local broker (delivered to the original `env.from`)
4. **Extended list_peers**: when someone sends `{to: "broker", body: {type:"list_peers"}}`, broker returns local + remote prefixed (e.g. `["sess-1", "sess-2", "casa:sess-3", "casa:agent-1"]`)
5. **Backward-compat**: local peer with a name containing `:` keeps working if there is no `pc_label` with that name (parser checks first)

### Acceptance criterion

- Local envelope (`to: "agent-1"`) routed via UDS — no regression
- Cross-PC envelope (`to: "casa:sess-3"`) routed via relay → remote broker → final UDS
- `list_peers` returns aggregated inventory
- `pnpm test` covers the matrix: local/remote × happy/offline/malformed

---

## Wave D — Naming, lifecycle, observability

**Scope**: refine what appears for the user and for the dev.

### Steps

1. **PC label resolution**:
   - Pi knows its nickname (comes from pairing, persisted in `~/.pi/remote/identity.json`)
   - Slash command `/remote-pi config` shows the `pc_label` in use
   - Conflict (same nickname on 2 Pis) is already blocked in the app at pairing; defensive here too (warning at boot)
2. **CLI**: `pi remote peers` (or extended `pi remote status`) lists local + remote with grouping
3. **Extended audit.jsonl**: cross-PC envelopes get an extra field `via: "relay"` in the log; UDS stays without that mark
4. **Metrics (optional MVP)**: counters of forwards sent/received/errored

### Acceptance criterion

- `pi remote peers` shows clear `local:` and `remote:<pc_label>:` groups
- Audit log distinguishes UDS vs relay
- Tests cover the address parser + collision defense

---

## Wave E — App (minimal changes)

**Scope**: the app keeps talking to each paired Pi individually as today. This wave **requires nothing** from the app for cross-PC routing to work between Pis (typical use: agents on different PCs collaborating).

**Optional**: if the app wants to aggregate cross-PC sessions in a single view, it can issue `list_peers` cross-PC via any connected Pi. But that stays for plan/26 (sessions as visible entities in the app).

### Steps

- None mandatory in this round
- (Optional) Log: the extension's client could optionally display a "remote session on PC-X" badge if it wants; not core UX yet

### Acceptance criterion

- App keeps working unchanged (no regression)

---

## Definition of Done

### Wave 0 — ACK protocol (local)
- [ ] Pi wrapper tracks `turn_in_progress` via SDK hooks
- [ ] Broker delivers with ACK auto-reply (received/busy)
- [ ] `agent_send` waits for ACK with 5s timeout
- [ ] `agent_request` deprecated with warning
- [ ] agent-network skill updated (retry matrix + event-driven pattern)
- [ ] `pnpm test` covers received/busy/timeout + async reply

### Wave A — Relay forward
- [ ] `pi_envelope` added to the WS protocol
- [ ] Handler with verify via mesh_versions
- [ ] 4 integration tests (happy/offline/cross-Owner/malformed)
- [ ] `cargo test` passes

### Wave B — broker_remote
- [ ] Cache + TTL implemented
- [ ] Proactive push on local `peer_joined`/`peer_left`
- [ ] Interception of control envelopes
- [ ] `pnpm test` covers scenarios

### Wave C — Broker prefix routing
- [ ] `_route` understands `<pc>:` prefix
- [ ] Local/remote paths coexist
- [ ] Aggregated `list_peers`
- [ ] Backward-compat verified

### Wave D — Naming + observability
- [ ] `pc_label` derived from nickname and exposed
- [ ] `pi remote peers` lists cross-PC
- [ ] audit.jsonl marks via

### Wave E — App
- [ ] No regression (smoke test)

### End-to-end roundtrip
- [ ] PC-A and PC-B of the same Owner, both online
- [ ] Session `agent-1` on PC-A; session `agent-1` on PC-B (same local name, OK since prefixes differ)
- [ ] Agent on PC-A sends `{to: "<pc-b-label>:agent-1", body: {...}}` → agent on PC-B receives and replies
- [ ] Pi-B shuts down → PC-A receives `route_error` on the next send
- [ ] Pi-B comes back → cache updates via push in ≤1s

---

## Explicit trade-offs

- **No direct PC-to-PC.** Relay remains the physical broker. Cross-PC latency ≈ 2× RTT to relay. Acceptable until demand requires real P2P
- **No offline queue.** Pi-A envelopes to offline Pi-B → immediate failure. Owner-app has to handle the "PC unavailable" UX
- **Plaintext on the relay.** Same social trade-off as plan/24. Cross-PC encryption deferred to a future plan
- **Naming via nickname.** If the Owner renames a PC, addresses go stale temporarily. plan/24's LWW + proactive push mitigate, but a theoretical race exists
- **Mesh authorization via mesh_versions.** Relay must consult for every forward (with 60s cache). Acceptable cost for individual-use scale; revisit if it becomes a public service at scale
- **5 waves, medium scope.** Waves A + B + C are the core (~80% of the work). D and E are polish

---

## Non-goals

- **App aggregating cross-PC sessions.** Deferred to plan/26
- **Direct PC-to-PC.** Deferred to plan/27
- **Cross-PC multicast.** Cross-PC broadcast would be useful but isn't blocking. Future plan
- **Offline message queue.** Relay doesn't become a mail server. Accepted
- **Capability/role routing.** Only name routing (with prefix). More sophisticated stays out
- **Opaque cross-PC encryption.** Future plan

---

## Next plans

- **`plan/26-sessions-cross-pc-app.md`** — app aggregates cross-PC sessions in a single view. Reuses cross-PC `list_peers` + manifest for the "all your sessions on all your PCs" UX
- **`plan/27-pc-to-pc-transport.md`** — replace relay with WebRTC/QUIC when NAT allows. Relay becomes fallback. broker_remote gains a "transport plugin"
- **`plan/28-pc-mesh-encryption.md`** — encrypt cross-PC envelopes with a key derived from the Owner-sk. Relay stops seeing content (still routes by to_pc)
