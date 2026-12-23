# Pi Tether — Relay (Rust)

WebSocket server that authenticates connections by `peer_id`, routes App↔Pi
traffic, authorizes and forwards Pi→Pi envelopes, and keeps signed membership
metadata from the Owner in SQLite.

## Stack

- Rust 1.94+ (edition 2024)
- Runtime: `tokio` (full features)
- WebSocket: `tokio-tungstenite`
- Serialization: `serde` + `serde_json`
- Logging: `tracing` + `tracing-subscriber` (do NOT use `println!`)

## Commands

- `cargo build` — dev build
- `cargo build --release` — optimized build
- `cargo run` — run locally
- `RUST_LOG=info cargo run` — with visible logs
- `cargo clippy -- -D warnings` — strict lint (must pass before committing)
- `cargo fmt` — format
- `cargo test` — tests

## Conventions

- **Errors**: `anyhow::Result<()>` in `main`, `thiserror::Error` in internal libs
- **Async**: everything via `tokio::spawn` / `tokio::select!`, no `std::thread`
- **Logging**: spans with `tracing::info_span!` in handlers, `info!`/`warn!`/`error!`
- **No `unwrap()`** in production code. Use `?` and propagate
- **No unnecessary `clone()`** — pass `&` when possible

## Security and content policy

- On App↔Pi traffic the outer `ct` stays opaque and is never decoded.
- Pi→Pi `pi_envelope`s and Owner-signed membership are parsed in memory only
  as needed for routing and authorization.
- No envelope body, key material, or signature may be logged or persisted as
  message payload.
- SQLite persistence is limited to Owner-signed membership authorization
  metadata; message traffic is never persisted.
- A route is eligible when any correctly signed Owner blob directly lists both
  canonical Pi keys. This does not prove the Owner paired with or controls any
  Pi, nor does it offer a stronger trust guarantee. There is no
  transitivity between overlapping blobs.
- The positive authorization cache may retain a revoked permission for at most
  60 seconds; negative sender misses are cached for 1 second and the cache is
  bounded.
- Rate limiting per `peer_id` and per source IP.

## Upgrade

- Deploy Relay 0.3 first: old Extensions consume its UUID errors. Then
  coordinate Extension 0.6 and minimize mixed Extensions, since mixed-wire
  labels are deferred. The 0.6 shim covers an old Relay or rollback; it is not
  the reason Relay-first is safe.
- Rollout procedures are centralized in
  [Plan 51](../plan/51-cross-pc-mesh-routing-hardening.md).

## Do NOT

- Do not use `println!` (use `tracing`)
- Do not use `.unwrap()` or `.expect()` on production paths
- Do not log message content, full keys, or signatures
- Do not add traffic/payload persistence; only Owner-signed membership
  metadata belongs in SQLite
- Do not commit `target/` (already in the root .gitignore)

## Orchestrated mode

If you receive a prompt starting with `[ORCH:<task-id>]`, read
`../.orchestration/INSTRUCTIONS.md` before any other action. That marker
means another agent is coordinating the work and has specific rules (where to
write results, do not commit, etc.).
