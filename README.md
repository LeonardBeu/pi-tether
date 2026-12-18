<h1 align="center">Pi Tether (fork)</h1>

<p align="center">
  Control your <a href="https://github.com/earendil-works/pi">Pi coding agent</a> from your phone.
  Pair with a one-time QR code and chat with your local agent — even when you're away from your computer.
</p>

---

## What's in this repo

| Package | Stack | Role |
|---|---|---|
| `pi-extension/` | Node/TS | Pi host extension: relay transport, pairing, session sync, local agent mesh (UDS broker), daemon fleet |
| `relay/` | Rust (axum) | Stateless WebSocket fan-out relay; SQLite only for mesh membership |
| `app/` | Flutter (iOS/Android) | Owner client: pairing, chat UI, local Hive cache |

`PROTOCOL.md` is the canonical wire contract between extension, relay, and app. `plan/` holds the numbered design docs and `plan/00-decisions.md` the decision register.

Forked from <https://github.com/jacobaraujo7/pi_tether>; cockpit, marketing site, and manifest server removed.