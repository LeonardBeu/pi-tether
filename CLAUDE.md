# Remote Pi (fork) — agent guide

Monorepo with three subprojects: `pi-extension/` (Node/TS Pi host extension), `relay/` (Rust WebSocket relay), `app/` (Flutter owner client).

- Read `PROTOCOL.md` before touching wire/protocol code — it is the canonical contract.
- Read `plan/00-decisions.md` before proposing architecture changes (stateless relay, no E2E, persistent pairing). Decisions there are closed; revisit only with strong evidence.
- Each subproject has its own `CLAUDE.md`/`README.md` with build/test instructions; run them from the subproject directory.
- This root folder is for planning docs (`plan/NN-<slug>.md`), not code.