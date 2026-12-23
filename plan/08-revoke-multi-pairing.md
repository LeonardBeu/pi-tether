# Plan 08 — Revoke + Multi-pairing

## Context

After the E2E rollback (plan 06) the MVP runs 1 pairing = 1 session. But:

- `/remote-pi revoke` is an explicit stub ("not implemented in MVP. Remove from
  peers.json manually") — hostile UX.
- App `SettingsViewModel` ALREADY has `revoke()` that deletes locally, but the UI shows
  only `peers.first` (`SettingsReady{peer}`) — invisible to a user with
  multiple pairings.
- `ConnectionManager.boot()` loads `peers.first` — there is no switcher, even
  with N entries in storage.
- Old decision (`00-decisions.md`): "Pairing lifetime: until someone
  revokes. Command `/remote-pi revoke <name>` (not in the MVP, but anticipated)" +
  "Parallel work emerges from the architecture: N paired Pi processes = N
  sessions in the app". This plan honors both.

Storage on the 2 sides **already supports N peers** (arrays). It's only missing UX and
a Pi-side slash command.

---

## Open questions

Before dispatching, close Q1–Q5. Proposed decisions in **bold**;
change if you disagree.

### Q1 — Multi-pairing in the app

Can the app have N Pis paired simultaneously?

- **A) Yes** (list in Settings, quick switcher between active sessions) — proposed
- B) No (just 1, a new QR replaces the previous) — simpler but loses "parallel work"

> I recommend A. It's already the conceptual model of `00-decisions.md` ("parallel
> work emerges from the architecture: N Pi = N sessions").

### Q2 — Multi-device on the Pi

Can 1 Pi have N devices (iPhone + iPad + another phone) **connected
simultaneously**?

- A) Yes, broadcast (messages go to all active devices)
- B) Yes, but only 1 active at a time (paired ↔ idle on the others)
- **C) Not connected simultaneously — only 1 device can be `paired` on the Pi at any moment**; other paired devices stay dormant in `peers.json` — proposed

> I recommend C. Model A requires broadcast/fan-out; B requires "active
> device" negotiation. Both complicate the `idle/started/paired` state machine.
> C is the status quo (`_peerChannel` is a singleton) + storage already allows
> multiple known peers — just "first come, first pairs"
> with switching by disconnection.

### Q3 — Pi revoke command

Syntax for `/remote-pi revoke`?

- A) By name (`/remote-pi revoke "iPhone do Jacob"`) — fragile with quotes
- **B) By epk-shortid (`/remote-pi revoke aB12CD34`)** + tab completion listing existing shortids — proposed
- C) By index (`/remote-pi revoke 0`) — fragile when the list changes

> I recommend B. shortid (first 8 chars of the base64 epk) is already what appears
> in `_cmdList`/logs. Tab completion enumerates the existing ones — no need to
> type a name with spaces.

### Q4 — Revoke UX in the app

- **A) Swipe-to-delete in the list + confirmation modal ("Revoke X?")** — proposed
- B) Bulk select with checkbox
- C) Just a "Revoke all" button

> I recommend A. iOS/Android conventional. The modal explains that reconnecting
> needs a new QR.

### Q5 — Cross-side signalling

When the app revokes, does the Pi need to know **immediately**?

- A) Yes — app sends inner `revoke_pair` to the Pi before deleting locally
- **B) No — implicit propagation: the next reconnection of the revoked device falls into `error{unknown_peer}`** — proposed (status quo)

> I recommend B. Keeps the old principle ("no remote propagation, each side
> cleans its own"). Adding `revoke_pair` to the inner requires a round-trip + reply
> with timeout, a complication that doesn't pay off. UX in the app: warn
> "Pairing revoked on this device. The Mac still trusts it until someone
> runs `/remote-pi revoke <id>` there."

---

## Expected structure (assuming the proposed answers)

### Inner envelope (no changes)

Plan 08 **does not touch `protocol.md`** — all flows fit in the existing
types. `unknown_peer` (already documented) signals an undone pairing.

### App — new UI in `lib/ui/settings/`

Settings today shows just 1 peer. Reformat to a list.

```
ui/settings/
├── settings_page.dart                # Lista de peers + botão "Pair new"
├── states/
│   └── settings_state.dart           # Loading | NoPeer | List(peers, activeEpk)
├── viewmodels/
│   └── settings_viewmodel.dart       # load() | revoke(epk) | switchTo(epk)
└── widgets/
    ├── widgets.dart                  # barrel
    ├── peer_list_item.dart           # tile + dismissible
    └── revoke_confirm_dialog.dart    # modal
```

`SettingsReady` becomes `SettingsList{ peers: List<PeerRecord>, activeEpk: String? }`.
`activeEpk` is the peer currently in the `ConnectionManager`. The UI marks this one with
an "active" icon and offers "Switch" on the others.

### App — `ConnectionManager` gains `switchTo`

```dart
Future<void> switchTo(PeerRecord peer) async {
  await disconnect();
  await _connect(peer);
}
```

Trivial — `_connect` already exists; `switchTo` is just a sequence. Storage
keeps order (most recent peer first, or custom ordering).

### App — revoke flow

```
SettingsList → swipe peer → modal "Revogar X?" 
  → confirm:
    if activeEpk == peer.epk:
      await connectionMgr.disconnect()
    await storage.deletePeer(peer.epk)
    → reload SettingsList
  → cancel: nada
```

### Pi-extension — `/remote-pi revoke <shortid>`

Implement `_cmdRevoke`:

```typescript
async function _cmdRevoke(arg: string, ctx) {
  const shortid = arg.trim();
  if (!shortid) { ctx.ui.notify("Usage: /remote-pi revoke <shortid>"); return; }
  
  const peers = await listPeers();
  const matches = peers.filter(p => p.remote_epk.startsWith(shortid)
                                 || p.remote_epk.slice(0, 8) === shortid);
  if (matches.length === 0) { ctx.ui.notify(`No peer matching '${shortid}'`); return; }
  if (matches.length > 1)  { ctx.ui.notify(`Ambiguous shortid — multiple matches`); return; }
  
  const peer = matches[0];
  await removePeer(peer.remote_epk);
  
  // Se for o device atualmente pareado, vai pra idle
  if (_state === "paired" && _appPeerId === peer.remote_epk) {
    _goIdle(`Revoked active peer ${peer.name}`);
  }
  
  ctx.ui.notify(`[remote-pi] Revoked: ${peer.name} (${peer.remote_epk.slice(0,8)}…)`);
}
```

Tab completion:

```typescript
getArgumentCompletions: async (prefix) => {
  const peers = await listPeers();
  return peers
    .map(p => p.remote_epk.slice(0, 8))
    .filter(s => s.startsWith(prefix))
    .map(s => ({ value: s, label: `${s} (${peers.find(p => p.remote_epk.startsWith(s))?.name})` }));
}
```

### Pi-extension — `unknown_peer` in `routeClientMessage`

Today `routeClientMessage` is called **only when the peer is paired**.
If a revoked device tries to reconnect, it falls into the auto-listener with
an unknown peer → silently ignored (correct status quo).

But if the Pi REVOKED while the device was paired and the message is already
in flight: `_goIdle` disconnects the channel before the message reaches
`routeClientMessage`. Idempotent.

**No change in `protocol.md`.** Expected post-revoke behavior:
- App revokes → next reconnect rejected with `unknown_peer` (already
  implemented in plan 06, just the UI needs to handle it)
- Pi revokes → device drops to offline. Next reconnect also
  `unknown_peer`.

---

## Steps with acceptance criteria

### Wave 0 — Decisions (orchestrator-only)

- [x] Close Q1–Q5 above with the user (A-C-B-A-B on 2026-05-19)
- [x] Update `plan/00-decisions.md` registering Q1–Q5 as closed
- [x] (no change in contracts)

### Wave 1 — Subprojects in parallel

#### W1.A — pi-extension
- [x] Implement real `_cmdRevoke` (shortid validation, dedup, ambiguity, idle if revoking the active peer)
- [x] Tab completion enumerating existing shortids
- [x] Update `_cmdList` to show shortid + name + "(active)" if paired with that peer
- [x] Tests: valid / invalid / ambiguous shortid revoke / active peer revoke (must go idle) — 6 new tests
- [x] Update the description of `registerCommand("remote-pi revoke", ...)` (remove "TODO")
- [x] `pnpm typecheck && pnpm build && pnpm test` green (55 tests)

#### W1.B — app
- [x] Refactor `SettingsState`: `SettingsList{peers, activeEpk}` instead of `SettingsReady{peer}`
- [x] Refactor `SettingsViewModel`: `load()`, `revoke(epk)`, `switchTo(epk)`
- [x] Add `ConnectionManager.switchTo(peer)`
- [x] Refactor `SettingsPage` to a list with swipe + confirmation modal
- [x] "Pair new" button in the Settings AppBar → navigates to `/pair`
- [x] Handling of `error{code: unknown_peer}` in `SessionRepository`: emits an event the ChatPage uses for a banner
- [x] `flutter analyze && flutter test` green (72 tests)
- [x] Test coverage: list with N peers, switch between them, revoking the active one disconnects, revoking the inactive one only deletes

#### W1.C — relay
- [x] **No change.** Confirm: smoke test (`cargo test`) still green (10 tests).

#### W1.D — app: Home screen + new navigation (added 2026-05-19)

**Motivation**: today `/boot` redirects to `/chat` if there's a saved peer. With
multi-pairing, that's confusing — which of the N peers becomes the chat? The correct
UX is a **home** (session list, WhatsApp-style) serving as the entry
point, with tap to open the session and a `+` button to pair new ones.

Settings keeps existing, but becomes a secondary screen accessible via the home
menu (focused on revoke/admin).

##### Route changes

```
ANTES                          DEPOIS
/boot → /chat ou /pair         /boot → /home ou /pair
/chat                          /home          ← lista de sessões (nova)
/pair                          /chat          ← chat do peer ativo
/settings                      /pair
                               /settings      (acessível via menu da home)
```

Redirect:
- `/boot` → `/home` (if there's ≥1 peer) or `/pair` (if none)
- `/home`: tap on a peer → `switchTo(peer)` + `context.go('/chat')`
- `/home`: `+` button in the AppBar → `context.go('/pair')`
- `/home`: menu (3 dots) → `Settings` → `context.go('/settings')`
- `/chat`: AppBar with back button → `context.go('/home')`

##### New feature `lib/ui/home/`

```
lib/ui/home/
├── home_page.dart                    # AppBar + ListView + FAB '+'
├── states/
│   └── home_state.dart               # Loading | NoPeer | List(peers, activeEpk, statusByEpk)
├── viewmodels/
│   └── home_viewmodel.dart           # load, openSession(epk)
└── widgets/
    ├── widgets.dart                  # barrel
    └── session_tile.dart             # avatar + name + status dot + last activity
```

`HomeState.List` is similar to `SettingsList` but with **semantic differences**:

- `statusByEpk`: `Map<String, PeerOnlineStatus>` (online/offline/retrying) — to
  show a green/gray/yellow dot on the tile (comes from `ConnectionManager` testing
  each peer? Or only the active one? **Recommendation: only the active one** — others stay "offline"
  by default, MVP). More info below.
- No swipe-to-delete (revoke stays in Settings — home focuses on chatting)
- Bigger, more visual tile; circular avatar (initial of the name or an icon)

##### `HomeViewModel`

```dart
class HomeViewModel extends ViewModel<HomeState> {
  HomeViewModel(this._storage, this._conn) : super(const HomeLoading()) {
    _load();
    _statusSub = _conn.statusStream.listen((_) => _refreshActive());
  }

  Future<void> _load() async { /* like SettingsViewModel */ }

  Future<void> openSession(String epk) async {
    final peers = await _storage.listPeers();
    final target = peers.firstWhereOrNull((p) => p.remoteEpk == epk);
    if (target == null) return;
    await _conn.switchTo(target);
    // chamador navega pra /chat após o switch
  }
}
```

##### Status dot per peer — simple MVP

- Active peer: real status from the `ConnectionManager` (online/retrying/offline)
- Inactive peers: always "offline" (gray)
- We will **not** open parallel connections just to color the tiles — it's a waste
  of battery. If the user wants to see whether a peer is online, they can just tap it
  (it becomes active, connects, status updates).

##### `+` button and onboarding

- AppBar trailing: `+` icon → `/pair`
- When `HomeState.NoPeer` (all revoked or first time): central card with
  CTA "Scan QR" + icon (same UX as the Settings empty state today)

##### Routing and injection

- Update `lib/routing/app_router.dart`: add `/home` route, change redirect
- Add `_injector.addViewModel<HomeViewModel>(HomeViewModel.new)` in `config/dependencies.dart`
- Add `ViewmodelProvider<HomeViewModel>()` in the `MultiProvider` of the `/home` route
- Update `/chat`: AppBar with back button → `/home` (instead of pop)
- Update `PairingViewModel`: after `pair_ok`, navigate to `/home` (instead of `/chat` directly) — the user chooses whether to open the session immediately or see the list

##### W1.D tasks

- [x] Create `lib/ui/home/` with states/viewmodels/widgets/page
- [x] `HomeViewModel.openSession(epk)` calling `ConnectionManager.switchTo`
- [x] `SessionTile` with avatar (initial), name, secondary sessionName, status dot
- [x] Update `lib/routing/app_router.dart`: new `/home` route, redirect changed
- [x] Update `config/dependencies.dart` injecting `HomeViewModel`
- [x] `ChatPage` AppBar: back button navigates to `/home`
- [x] `PairingViewModel` (or `PairingPage`): after `pair_ok`, redirects to `/home`
- [x] Home menu (3-dots) with "Settings" item → `/settings`
- [x] Tests: `test/ui/home/home_viewmodel_test.dart` — load, openSession (calls switchTo), refresh on status stream (6 tests)
- [x] `flutter analyze && flutter test` green (78 tests)
- [x] Known debt fix: back from `/settings` does `context.pop()` but the route is reached via `context.go`, so the stack is empty → splash. Swap to `context.go('/home')`

### Wave 2 — Manual multi-pairing roundtrip

**Prerequisite**: W1.A, W1.B, W1.C and **W1.D** merged + apps restarted.

- [ ] Fresh boot: app opens straight at `/home` with the peer list (not `/chat`)
- [ ] Tap on active peer → goes to `/chat` of that peer
- [ ] AppBar of `/chat` has a back button that returns to `/home`
- [ ] Tap on `+` at `/home` → goes to `/pair`
- [ ] After successful pairing, redirects to `/home` (not straight to the chat)
- [ ] Pair app with Pi A (cwd_a)
- [ ] Stop `/remote-pi stop` on A, open Pi B in cwd_b, pair
- [ ] `/home` shows 2 peers; Pi B active (green dot)
- [ ] Tap on Pi A → switchTo → /chat of Pi A (green dot migrates)
- [ ] Go back to `/home` → 3-dots menu → Settings
- [ ] Settings (already redone in W1.B): swipe Pi A → modal → revoke → empty list? No — only Pi B is left
- [ ] Go back to `/home`: now only Pi B
- [ ] On Pi B: `/remote-pi list` shows the app (with `(active)`)
- [ ] On Pi B: `/remote-pi revoke <shortid>` → app receives error{unknown_peer} → banner on /chat

### Wave 3 — Polish

- [ ] Decision closed in `00-decisions.md` (move Q1–Q5 to "closed")
- [ ] Update `README.md`: "Multi-pairing" paragraph describing the model
- [ ] Commit covering plan 08

---

## Definition of Done

- [x] Q1–Q5 closed
- [x] W1.A pi-ext: `/remote-pi revoke <shortid>` functional + tab completion + tests
- [x] W1.B app: Settings with list, switcher, revoke by swipe, unknown_peer banner
- [x] W1.C relay: smoke green
- [x] pi-ext fix: auto-listener emits `error{unknown_peer}` for unknown peers' non-`pair_request`
- [ ] W1.D app: Home screen + new route + ChatPage/PairingPage redirecting to /home
- [ ] W2: manual multi-pairing roundtrip 100% (with the new home UX)
- [ ] W3: 00-decisions updated + README updated + commit

---

## Next plans

- **`plan/07-relay-deploy.md`** — postponed by user decision (end of the roadmap)
- **`plan/09-e2e-restore.md`** *(optional)* — re-enable Noise XX
- **`plan/10-push-notifications.md`** *(v2)* — APNs/FCM for approvals to arrive even with the app closed

---

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Switching between peers gets slow (`disconnect → connect`) | Accept the initial latency; optimization (parallel channel) only if it feels annoying |
| User revokes the active peer and the UI ends in an inconsistent state | `SettingsViewModel.revoke(epk)` checks if it's active and calls `disconnect()` before the `deletePeer` |
| 2 devices try to pair on the Pi at the same time (race in `idle → paired`) | Pi has a singleton `_state` — a second `pair_request` received while the first is processing naturally falls into `pair_error{token_consumed}`. Idempotent |
| Pi revokes a peer but peers.json gets corrupted if the write fails | `removePeer` is already atomic (file rewrite). If robustness is wanted, write to `.tmp` + rename, but overkill for the MVP |
| User gets confused between "active" vs "paired" | Settings UI marks active with a green dot + text "Active now". The modal explains the difference |
| Bug 49 (app double-dispatch) resurfaces with `switchTo` | `disconnect()` cancels the old channel via `CancelToken` before the new `_connect` — pattern already validated in Wave 2 of plan 06 |
