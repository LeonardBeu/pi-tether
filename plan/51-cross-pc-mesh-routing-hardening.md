# Plan 51 — Canonical cross-PC mesh routing

**Status:** upstream review fixes validated and approved; rollout, publication and deployment remain out of scope
**Subprojects:** `pi-extension/` and `relay/`

## Context

Cross-PC routing used nickname/prefix as if it were technical identity.
That made the view asymmetric across machines: each receiver could know a
different nickname for the same Pi-key, causing unrouteable destinations,
presentation spoofing and timeouts without reliable diagnosis.

The fix separates two things:

- **technical identity:** the canonical 32-byte Ed25519 public key;
- **presentation:** a local alias computed by the receiver.

The Relay still mediates traffic; there is no direct P2P nor E2E. TLS protects
transit, but the Relay operator can observe current content.

## Scope

- Canonicalize Pi/PC identity in the Relay and the Extension.
- Allow a route only when a single blob correctly signed by an Owner
  directly lists both Pi-keys; that does not prove the Owner paired with or
  controls either one.
- Generate deterministic, unambiguous local aliases.
- Prevent a forged local registration from shadowing a known remote
  alias, while preserving exactly-registered absolute Windows addresses as local.
- Deliver reliable Relay errors without changing the public statuses.
- Make topology reads, SelfRevoke and deadlines fail-closed.
- Roll out Relay `0.3` first and Extension `0.6` afterwards.
- Keep the legacy wire label accepted by upstream for one release to reduce the
  mixed-version window without turning label into identity.

## Out of scope

- Changes in the Android/iOS app, Cockpit or Site.
- Pairing, short IDs, room IDs or `peers.json` format changes.
- Relay SQLite migration or schema change.
- Persistent anti-rollback floor across restarts or persistent SelfRevoke
  coordination across processes; tracked in
  [#73](https://github.com/jacobaraujo7/remote_pi/issues/73).
- Capability negotiation or label compatibility beyond the limited one-release
  shim accepted for this PR.
- E2E encryption or P2P transport.
- Image/package publication or automatic deployment.

## Expected structure

### Relay

- A shared decoder accepts only the 32-byte Ed25519 key and produces
  standard RFC 4648 Base64 with padding.
- `pi_forward` uses the connection's authenticated key as `from_pc` and a
  canonical key as `to_pc`.
- The authorization check considers a route eligible when a single correctly
  signed blob directly lists source and destination; that is not proof of
  pairing or Owner control.
- A malformed member invalidates that Owner's entire contribution.
- Per-sender cache is limited to 1,024 entries, shares positive sets,
  keeps single-flight and recovers poisoned locks without panic.
- Positive grants expire within 60 seconds and negative misses in 1 second.
- Full SQLite reads leave the async runtime via `spawn_blocking`.
- Reserved errors use only `offline`, `not_authorized` or `bad_envelope`.

### Extension

- Pi-key and Owner-key are normalized only after the required
  cryptographic checks.
- The topology contains only siblings of valid Owners that include the local Pi.
- Aliases are computed locally by the receiver and never used as proof of
  identity or authorization.
- The broker offers the known remote alias before the local fallback; an
  exactly-registered absolute Windows address stays local even with the `:` of
  the drive.
- Registration requires the legacy empty `cwd` or a bounded absolute
  POSIX/Windows/UNC path without NUL, CR or LF.
- Received frames use the authenticated `from_pc` and render `envelope.from`
  with the receiver's local alias.
- Only `_relay` errors with the exact outer shape and grammar settle pending operations.
- Forged errors stay common content and gain no authority.
- Topology reads have a finite deadline and distinguish authoritative absence,
  invalid data and unavailability.
- SelfRevoke removes the correct raw record and detaches the active canonical
  channel; its current anti-rollback floor is valid only during the instance's life.

## Final contract

### Canonical identity

Identity is standard Base64 with padding of the 32 raw bytes of the Ed25519 key.
URL-safe or unpadded input may be accepted for normalization, but every
comparison and technical output uses the canonical form.

Nicknames, aliases and prefixes never replace the technical key.

### Local aliases

- UTF-8 bytes outside `[A-Za-z0-9._-]` are encoded as uppercase `%HH`.
- `~<base64url-prefix-of-the-key>` resolves collisions.
- The prefix grows adaptively until unique.
- Absence of nickname uses `pc-<key-prefix>`.
- Each receiver can render different aliases for the same key.

### Authorization

The implementation allows `A → B` only when it finds a blob correctly signed by
an Owner that directly lists A and B. That verifies signature and
content, but does not prove the Owner paired with or controls any Pi. `{A,B}`
and `{B,C}` blobs do not authorize `A → C`. A contribution with any invalid member
grants no authorization.

### Cache

- Maximum positive TTL: 60 seconds.
- Per-sender negative miss: 1 second to coalesce bursts without rescanning the whole
  table on every nonexistent target.
- Maximum 1,024 senders, with prune by expiration and oldest eviction.
- Failures and unavailable storage never become a cached positive grant.

### Addressing

The public address is `[<local-alias>:]<cwd>@<agent>`. Callers must copy the
full `list_peers` value without parsing, reconstructing, decoding or altering case. Known remote alias
wins over forged local registration; an exactly-registered absolute Windows
address remains local.

### Errors and ACK

Public statuses remain:

- `received` for accepted delivery;
- `denied` for reliable `not_authorized` or `bad_envelope`;
- `timeout` for reliable `offline` or real silence;
- `sent` for broadcast without ACK.

Only an authenticated outer from `_relay`, with a valid reserved envelope, a closed
reason and a correlatable UUID, can settle pending state. The ACK sender must
match the registered destination and settlement occurs at most once. Only on
that reliable path, the new Extension normalizes the Relay old's legacy lowercase
32-hex ID; common envelopes keep requiring a strict UUID.

### Topology and SelfRevoke

- A successful strict read is the only authoritative evidence.
- Unavailable storage never means an empty set.
- Authoritative absence removes trust; invalid data is isolated.
- Active Owner reconciliation detaches revoked private channels.
- A valid concurrent re-pair cannot be erased by a stale removal.
- The in-memory anti-rollback floor restarts with the process; `issued_at` is
  informational and membership does not expire. Thus, pre-revocation
  membership can be repeated after restart. Safe persistence is outside this plan and is
  tracked in [#73](https://github.com/jacobaraujo7/remote_pi/issues/73).

## Steps and acceptance criteria

### 1. Canonical Relay

- Validate hello, membership and forwarding at the same 32-byte boundary.
- Cover standard/URL-safe Base64, padding, length and invalid characters.
- Prove direct, non-transitive authorization independent of the Owners' order.
- Prove full invalidation of the contribution with a malformed member.
- Prove TTL, refresh on miss and the exact error grammar.

**Acceptance:** Relay unit and integration tests pass; fmt, clippy and release
build pass; no payload, key or signature is logged.

### 2. Canonical Extension

- Implement deterministic, bijective aliases per key.
- Give precedence to a known remote alias without breaking an exactly-registered
  absolute Windows local address.
- Normalize inbound by the authenticated `from_pc`.
- Implement a finite deadline and strict read classification.
- Preserve public statuses and reliable error settlement.

**Acceptance:** encoding, topology, remote broker, envelope, tools, MCP and
round-trip tests pass without changing pairing, room ID or storage schema.

### 3. Revocation and reconciliation

- Remove the matching raw record without normalizing the whole file.
- Detach the channel by canonical identity.
- Reconcile active Owners only after an authoritative strict snapshot.
- Preserve state on outage/non-authoritative invalidity.

**Acceptance:** absence, malformed isolation, outage retention and re-pair race have
public/durable regressions.

### 4. Compatibility and rollout

- Update the Relay to `0.3` first; old Extensions can consume the new Relay's
  UUID errors. Then coordinate updating the Extension/MCP participants
  able to lead to `0.6` and minimize old and new Extensions mixed.
- The new Extension accepts the legacy ID only on the reliable `_relay`
  error toward an old Relay or Relay rollback; that is not the reason Relay-first is safe.
- For one release, the wire uses the raw signed nickname selected or, absent,
  the first 8 characters of the canonical Base64 standard-with-padding Pi-key. The shim
  covers mixed-version with equal, unique views without `:`; delimiters,
  collisions or divergent views can be silently dropped by the
  old Extension. Update all Extension/MCP participants in the same
  maintenance window.
- Rollout, rollback and any physical/hardware validation are separate
  operational actions, with no delivery claim in this plan.

**Acceptance:** automated new↔new validations and the covered new↔old cases
pass; there is no claim of deployment, hardware or full mixed-label
interoperability.

### 5. Scope cleanup

- Remove duplicated contracts and plans.
- Restore pairing public short IDs to the existing EPK prefix.
- Keep only public-behavior tests, real regressions and security
  contracts; remove private-state matrices, wording and callback order.
- Centralize technical details in `PROTOCOL.md` and keep READMEs concise.

**Acceptance:** the final diff contains no mobile/schema/pairing change,
exploratory tests or duplicated operational documentation.

## Definition of Done

- [x] Canonical technical identity implemented and validated on both sides.
- [x] Receiver-local aliases and safe precedence implemented and validated.
- [x] Direct authorization, contribution invalidation and bounded cache validated.
- [x] Reliable errors, ACK bound to destination and bounded roster validated.
- [x] Strict topology, SelfRevoke and in-memory floor validated without claiming
  persistence across restarts.
- [x] Extension `0.6.0` passes tests, typecheck and build.
- [x] Relay `0.3.0` passes fmt, tests, strict Clippy and release build.
- [x] Documentation establishes Relay-first and describes the trust model without proving
  pairing from blob content alone.
- [x] Changed tests are durable regressions and not implementation gates.
- [x] Two independent reviews find no blocker/high/medium.
- [x] Fixes are approved before commit and push.

## Next steps

The limited mixed-version shim was accepted upstream and incorporated into this plan.
Final validation, independent reviews and approval for commit/push were
completed. Persistent floor remains deferred and tracked in
[#73](https://github.com/jacobaraujo7/remote_pi/issues/73); capability negotiation
remains separate work. Publication, deployment, rollback and hardening of the
artifact verifier remain separate actions.
