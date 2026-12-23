# 54 — DB connection over SSH tunnel

## Context

Database connections on a private server are usually not directly accessible:
Postgres/MySQL listens on the remote host's `localhost` (or behind a bastion) and
access goes through SSH. Today the Cockpit DB tab (plans 51/52/53) only speaks direct TCP,
so those databases simply don't enter `.cockpit/databases.json`.

This plan adds an **optional per-connection SSH tunnel** — the connection is still
described by the database URL, and the tunnel is a separate block that, when present,
rewrites the destination to a local listener before any driver is touched.

Decided in a conversation on 2026-07-27:

| # | Decision |
|---|---|
| **A** | **Sew at the chokepoint**: the tunnel is applied at the end of `DbQueryService._resolve`, rewriting the `DbConnection`'s host/port to `127.0.0.1:<local port>`. Drivers (`AnakiDbDriver`, `NoSqlRunnerImpl`), views, sessions and CLI **don't change** — the service's 6 public paths already pass through there |
| **B** | **The tunnel lives in the main isolate.** The drivers run inside `Isolate.run` and sockets are not sendable; the isolate only sees `127.0.0.1:<port>`. That is also what lets the tunnel survive the drivers' ephemeral model (`open→query→close`) |
| **C** | **Transport = `dartssh2`** (pure Dart), not the `ssh -L` binary. macOS/Windows/Linux parity is a requirement, and the binary only *probably* works on Windows: it is a Feature on Demand (removable), validates the private key's **ACL** (not `chmod`) and `ssh-agent` is a service that is off by default. Accepted cost: we do **not** inherit `~/.ssh/config`, `ProxyJump`, `known_hosts` or the agent |
| **D** | **Key authentication only** in v1 (User + Key path). Password auth is out — a serious bastion usually has `PasswordAuthentication no`, and cutting that removes a whole segmented control from the dialog. `dartssh2` supports password if one day it is needed |
| **E** | **Passphrase**: detects an encrypted PEM when choosing the file — the field only appears if needed. Clean key = connection without any secret. Encrypted: "Save passphrase" opt-in → `DbSecrets` (the same OS vault already used by database passwords). Without saving: prompt 1× per session in the GUI, **honest error in the CLI** (the agent has no way to ask) |
| **F** | **`ssh-agent` out of scope**: `dartssh2` doesn't speak the protocol, and implementing it would require a Unix socket (POSIX) + named pipe (Windows, unsupported in `dart:io`) — it would break exactly the parity that motivated decision C. Saving the passphrase in the vault is the equivalent substitute (it is the same Keychain that `ssh-add --apple-use-keychain` uses) |
| **G** | **Host key via TOFU**: the first connection shows the fingerprint and asks for confirmation; stored in our own store. A later change = refusal with a loud warning. Accepting blindly would be silent MITM on a tunnel whose reason to exist is security |
| **H** | **Secret never in `databases.json`.** The key's *path* goes in (it is a reference, versionable in a team repo); the passphrase goes to the vault; the key's content is never copied into Cockpit |
| **J** | **Mongo goes via SOCKS5, the others via port-forward** (2026-07-27, after the first real use). It is not a preference: the Mongo driver discovers the replica set members via `hello` and starts dialing the **hostnames the server announces** — one fixed local port only reaches the first node, and `mongodb+srv://` doesn't even do that. With SOCKS the driver chooses the destination and the tunnel only routes. It is the same design as MongoDB Compass (`@mongodb-js/ssh-tunnel` is a SOCKS5 server over `ssh2`, not a `-L`). Uses dartssh2's own `SSHClient.forwardDynamic()` (equivalent to `ssh -D`; NO AUTH + CONNECT, loopback-only) |
| **K** | **Depends on the driver with SOCKS5 enabled.** The MongoDB drivers spec defines `proxyHost`/`proxyPort`; in the Rust `mongodb` crate this exists since 3.5.0 behind the optional `socks5-proxy` feature. **Resolved on 2026-07-27**: `anaki_mongodb` 0.1.5 published with the feature on, `cargo-zigbuild` cross-build green on the 5 platforms (`fast-socks5` is pure Rust, no C). Validated by Anaki: direct connection keeps working and, against a dead proxy, the error is now `error occurred when connecting to a proxy host: Connection refused` — meaning the option is truly consumed, no longer rejected by the parser |
| **I** | **SQLite has no tunnel** — it is a local path. The section disappears from the dialog on that engine. Remote SQLite (sshfs) is a non-goal |

## Expected structure (cockpit/)

- `domain/entities/ssh_tunnel_config.dart` — value object (`host`, `port`,
  `user`, `keyPath`, `savePassphrase`) + `toJson`/`fromJson`
- `domain/contracts/ssh_tunnel.dart` — `SshTunnel` (`ensure`/`closeAll`) and
  `SshHostKeyStore` (TOFU)
- `data/db/ssh_tunnel_impl.dart` — `dartssh2` + local `ServerSocket`, per-config
  cache, idle TTL
- `data/db/ssh_host_key_store_impl.dart` — known fingerprints (Hive)
- `domain/entities/db_connection.dart` — `ssh` field, JSON round-trip,
  `copyWith`, badge in `displayTarget`
- `domain/services/db_query_service.dart` — tunnel application in `_resolve`
- `ui/widgets/db_connection_dialog.dart` — inline "SSH Tunnel" section
- `ui/widgets/ssh_host_key_dialog.dart` — fingerprint confirmation (TOFU)
- `cockpit_module.dart` — new binds
- Docs: `.cockpit/databases.json` in the `cockpit-cli` skill + the embedded copy in
  `install-skill`

## Steps

1. **Entity + persistence**. `SshTunnelConfig` and the `ssh` field on
   `DbConnection`, serialized as a sibling object of `url`. `fromJson` without the
   block → `null` (backward-compatible with every existing `databases.json`).
   Acceptance: `toJson`/`fromJson` round-trip test, including legacy JSON without
   `ssh`; a tunneled connection's `displayTarget` shows the real target (not the
   `127.0.0.1`).

2. **Contract + host key store**. `SshTunnel.ensure(config, {passphrase})
   → TunnelEndpoint(host, port)` and `SshHostKeyStore` (`known(host)` /
   `trust(host, fingerprint)`), with a Hive impl. Acceptance: unit test of the store
   (unknown → null; trusted → returns it; a different fingerprint is detectable
   by the caller).

3. **`SshTunnelImpl`**. Connects via `dartssh2` with `SSHKeyPair.fromPem(pem,
   passphrase)`, validates the host key against the store in `onVerifyHostKey`, opens
   `ServerSocket.bind(loopbackIPv4, 0)` and bridges each accepted connection to
   `client.forwardLocal(dbHost, dbPort)`. **Per-config cache**: one tunnel serves N
   queries (a handshake per query would cost ~1s each); idle TTL tears it down. `closeAll`
   on dispose / workspace switch.
   Acceptance: integration test against a local SSH server (or a marked skip)
   proving that a TCP connection on the local port reaches the destination; a second `ensure`
   with the same config does **not** reopen.

4. **Encrypted PEM detection**. Helper that reads the file and answers whether it requires
   a passphrase (`ENCRYPTED` in the classic PEM; `openssh-key-v1` with cipher ≠ `none`).
   Acceptance: unit test with clean-key and encrypted-key fixtures.

5. **Sew into `DbQueryService`**. At the end of `_resolve`: if `conn.ssh != null`,
   resolve the passphrase (vault → in-memory cache → prompt callback, in that
   order), `ensure`, and return `conn.copyWith(url:)` with rewritten host/port.
   The prompt is an injected callback — **absent on the CLI path**, which fails with
   `DbQueryException('ssh_credential_required', …)` instead of hanging.
   Acceptance: test with a fake `SshTunnel` proving the 6 public paths
   (`query`, `schema`, `runStatements`, `redisCommand`, `redisBatch`,
   `mongoCommand`) receive the rewritten URL; and that without prompt and without vault the error
   is the kind above, not a timeout.

6. **Dialog UI**. "SSH Tunnel" button below the database fields (hidden on
   SQLite) → **expandable inline section**, not a sub-dialog: the user needs to see
   the database host/port while configuring, because with a tunnel the Host field starts to
   mean "localhost *of the SSH server*" — that is the feature's #1 confusion.
   Fields: Host · Port (22) · User · Key path (picker; default
   `~/.ssh/id_ed25519`, else `id_rsa`, if they exist) · Passphrase + "Save
   passphrase" **only when step 4 detects an encrypted key**. Once configured, the
   button becomes a `SSH · user@host` chip with "×" to clear. Discreet line:
   *"Agents can only use this connection if the passphrase is saved."*
   Acceptance: create/edit/clear a tunnel with faithful round-trip in `databases.json`;
   a clean key shows no passphrase field.

7. **TOFU dialog**. Unknown fingerprint → dialog with host + fingerprint
   (SHA256, OpenSSH format) and Trust/Cancel. Change of a known fingerprint
   → refusal with an explicit possible-MITM warning, no inline accept option.
   Acceptance: first connection asks; second doesn't; a swapped fingerprint is refused.

8. **Docs**. The `ssh` block documented in the `.cockpit/databases.json` snippet of
   the `cockpit-cli` skill (the file in `~/.claude/skills/` **and** the embedded copy in
   `cockpit_cli.dart`), including the rule that the agent requires a saved passphrase.

## Non-goals

- SSH password auth (decision D) — reopen only under real demand
- `ssh-agent`, `~/.ssh/config`, `ProxyJump`, system `known_hosts` (C/F)
- SQLite over SSH / sshfs (I)
- Reverse tunnel, multi-hop
- SOCKS authentication (loopback-only + client in the same process)

## DoD

- [x] `DbConnection` carries the `ssh` block with faithful round-trip; legacy JSON intact
- [x] `SshTunnelImpl` opens/caches/tears down the tunnel; a second `ensure` reuses it
- [x] Key without passphrase connects without touching the vault (GUI and CLI)
- [x] Key with passphrase saved in the vault connects in the GUI and the CLI
- [x] Key with unsaved passphrase: prompt 1× per session in the GUI; error
      `ssh_credential_required` in the CLI (never hangs)
- [x] A new host key asks for confirmation; a changed one is refused
- [x] The 6 `DbQueryService` paths work tunneled (SQL + Redis + Mongo)
- [x] Dialog: create/edit/clear tunnel; section absent on SQLite
- [x] `cockpit-cli` skill documents the `ssh` block
- [x] `flutter analyze` zero issues; `flutter test` green
- [ ] Manual E2E: Postgres behind a bastion, on the three OSes (macOS mandatory;
      Windows/Linux best-effort in the first round)
- [x] **anakiORM: `socks5-proxy` feature enabled** — `anaki_mongodb` 0.1.5
      on pub.dev (2026-07-27), cross-build green on the 5 platforms
- [x] Cockpit bumped to `anaki_mongodb` 0.1.5; regression test
      (`mongo_socks_support_test`) proves, on **our** dylib, that `proxyHost` is
      consumed ("connecting to a proxy host") and not rejected by the parser
- [ ] Manual E2E: Atlas (`mongodb+srv`) behind a bastion

Implemented 2026-07-27 (cockpit/). Implementation notes:

- **Chokepoint confirmed**: the seam is ~3 lines in `_resolve` +
  `_tunneled()`. No driver, view, session or CLI handler was touched.
- **`SshKeyInspector`**: an extra contract not foreseen in the plan. It arose because
  `domain/` cannot import `data/` — the question "does this key require
  a passphrase?" needed to cross the boundary, and the dialog (ui/) also
  needs it without talking to `data/`. Impl `SshKeyPemInspector`, injected into the
  service and exposed to the UI via `DatabaseViewModel`.
- **`withEndpoint` doesn't carry the tunnel along** (`ssh: null` in the copy): the
  redirected connection is already *inside* it; propagating it would invite tunneling
  the tunnel.
- **`_opening`**: two queries fired together on the same connection share
  one handshake (in-flight open dedup), instead of opening two tunnels.
- **`mongodb+srv` refused** with an explicit error — the seed list would resolve the
  real hosts and the driver would go out over the network ignoring the tunnel. Better to refuse than
  to "work" by leaking around it.
- **Host key forgotten when the connection is deleted** — an orphan bastion
  fingerprint is junk with the appearance of a security decision.
- **Test button fixed along the way** (found on the first real use): it called the
  driver directly, bypassing the tunnel — it validated a host the real query would never
  use. It became `DbQueryService.ping()`, which tunnels just like the real execution and
  now also **tests Redis/Mongo** (before, the SQL registry returned null and
  the message was the misleading "arrives with the anakiORM integration"). The
  passphrase typed in the dialog takes precedence over the vault's, otherwise testing
  a new key would validate the old one.
- **Tests**: 27 new (`ssh_tunnel_config_test`, `db_query_service_ssh_test`)
  proving round-trip, the 6 tunneled paths, the passphrase matrix and the
  error translation. Total suite 584 green, `flutter analyze` without new issues,
  `flutter build macos` ok.

## Risks

- **`dartssh2` without `~/.ssh/config`**: if a need for `ProxyJump` or
  aliases appears, the account tips toward the `ssh` binary. The `SshTunnel` interface is the
  single swap point — migrating doesn't touch `DbQueryService`, the dialog or the drivers.
- **Local port race**: `bind(port: 0)` keeps the listener (doesn't close and
  reopen), so there is no window for another process to take the port.
- **Tunnel drops mid-use**: `ensure` validates the live client before returning
  the cached endpoint; dead → reopens.

## Next plans

- Password auth + `~/.ssh/config`, if the demand appears
- Reusing `SshTunnel` outside the DB (e.g.: remote LSP) — nothing planned
