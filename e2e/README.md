# Pi Tether e2e harness

Runs the whole product locally — the Rust relay serving the built Flutter web
app — against a **fake Pi extension** (`mock/`), and drives it with Playwright.
No real extension, no pairing QR: the browser is seeded via localStorage.

## Prerequisites

- Node 24+ with `pnpm` (this package has its own lockfile; not a workspace member).
- Rust/cargo **plus** MSVC: `scripts/cargo.cmd` wraps cargo with
  `vcvars64.bat` from `C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools`
  (a plain shell lacks the linker env).
- Flutter SDK on PATH (`flutter build web`).
- `npx playwright install chromium` once.

## Run

```
pnpm -C e2e install
pnpm -C e2e build:relay        # cargo build --release via vcvars wrapper
pnpm -C e2e build:app          # flutter build web (build:app:release for --release)
pnpm -C e2e test               # playwright test (workers=1)
```

Manual dev run (relay + mock, no tests): `scripts/run-local.cmd` (Windows) /
`scripts/run-local.sh` — prints http://127.0.0.1:3100 and how to point a real
extension at it (`PI_TETHER_RELAY=http://127.0.0.1:3100`).

Ports: relay `3100`, mock control `3199`; override with `E2E_RELAY_PORT` /
`E2E_MOCK_PORT` (see `ports.ts`). Playwright `globalSetup.ts` starts relay +
mock, waits for readiness, and kills both trees (`taskkill /T /F`) on every exit.

## The mock Pi extension

`mock/index.ts` (no framework): ed25519 keypair, WS client to the relay with the
real handshake (`hello` → `challenge` → `auth`), and an HTTP control plane:

- `GET /health`
- `POST /scenario {"name": ..., "args": ...}` — apply a scripted behavior
- `GET /state` — app connected?, last received inner messages, pending
  approvals/prompts, recorded responses, cancels, model sets, mock pubkey/room.

Built-ins: `echo_stream`, `tool_cycle`, `ask_user_select`, `ask_user_confirm`,
`ask_user_notify`, `history` (arms a `session_history` reply for the next
`session_sync`), `models`, `cancel_then_done`, `delayed_stream`.

Auto mode (default ON): typing `@<scenario> ...` in the chat runs that scenario
replying to that message id — that is how specs trigger behavior.

## Adding a scenario

1. Add a case in the `scenario` switch in `mock/index.ts` (keep it a small
   function; record anything the spec asserts into `state` so `GET /state`
   exposes it).
2. Expose new state fields in the `/state` payload + `MockState` in
   `tests/seed.ts`.
3. Write the spec: `seedApp` + `waitAppConnected` + `bootChat` (`tests/helpers.ts`),
   type `@scenario` via `sendChat`, assert UI with `semanticsText`/`clickSemantics`
   and mock state with `getMockState`.

## localStorage seed keys (the QR-pairing bypass)

`tests/seed.ts` writes these via `addInitScript` before first paint:

| Key | Value | Proof |
|---|---|---|
| `dev.pitether.peers:<remoteEpk>` | PeerRecord JSON `{remote_epk, session_name, relay_url, paired_at, nickname, room_id}` | `app/lib/pairing/storage.dart:8` (`_kPeersService`); `<remoteEpk>` suffix = **base64url unpadded** pub key (`app/lib/data/transport/epk_encoding.dart`) |
| `prefs.selected_peer_epk` | `<remoteEpk>:<roomId>` (epk first, `:room` suffix optional) | `app/lib/data/preferences/preferences.dart:27` + comment at :22-27 |
| `prefs.relay_url` | `http://127.0.0.1:3100` | `app/lib/data/preferences/preferences.dart:28` |
| `prefs.onboarding_completed` | `true` | `app/lib/data/preferences/preferences.dart:29` |
| `pi_tether.owner_identity` | base64url keypair blob — the app mints it on first boot; leave it alone | `app/packages/pi_tether_identity/lib/src/web_owner_identity_store.dart` |

The mock's room id is computed exactly like `pi-extension/src/rooms.ts`
`roomIdFor(cwd, name)` and stamped on every inbound frame, because the app
demuxes by `room`.

## Known app gaps surfaced by the specs (not test bugs)

- Tool approval: the Allow/Deny controls were removed from the tool card
  (`app/lib/ui/chat/widgets/tool_request_card.dart:8-18`); `vm.approveTool`
  (`chat_viewmodel.dart:327`) has no UI trigger, so `approve_tool` can never
  leave the app (`tool.spec.ts` carries the `test.fixme`).
- User bubble is a `SelectableText` whose text never reaches the semantics
  tree (screen readers miss it); specs assert the send path via the mock.