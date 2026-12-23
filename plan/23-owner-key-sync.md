# Plan 23 — Owner-key synced via native Keychain

Goal: replace the "one Ed25519 key per device" model with the "one Ed25519 key per human, synced via a native ecosystem mechanism" model. Solves the three pains raised in conversation:

1. **Lost the device** → another device with the same Apple ID / Google account already has the key + pairing list.
2. **Changed phone** → device restore brings the synced Keychain; the app opens connected.
3. **Wants to use iPhone + iPad** → same key on both, both appear online simultaneously on the Pi side.

This plan does **not** propose E2E, does not use Secure Enclave (incompatible with sync), has no BIP-39 export, does not cover cross-ecosystem. All of that is additive roadmap.

---

## Context

Today (`app/lib/pairing/storage.dart`):
- `DeviceIdentity` Ed25519 generated in `loadOrCreateDeviceEd25519Key()`, saved in `flutter_secure_storage` under `dev.remotepi.device:ed25519`. Singleton per installation.
- `PeerRecord` per pairing, saved in `flutter_secure_storage` under `dev.remotepi.peers:<remote_epk>`.
- Nothing syncs between devices of the same human.

Today (`pi-extension/src/pairing/storage.ts`):
- `peers.json` indexed by `remote_epk` (pubkey of the paired app). One human with 2 devices = 2 distinct entries today.
- pi-extension doesn't distinguish "human" from "device" — it only knows pubkeys.

Today (`relay/src/peers/registry.rs`, plan 17):
- HashMap indexed by `(peer_id, room_id)`. Accepts N rooms per peer. Rejects a second connection with the same `(peer, room)` with `room_already_open`.
- The relay remains stateless. Plan 23 does **not** change the relay.

---

## Decisions fixed in this plan

| Decision | Value |
|---|---|
| Granularity | Single key per human. The Pi sees 1 peer per human, not 1 per device. Accepts loss of per-device revoke and per-device presence (consciously) |
| Sync | Native platform: iCloud Keychain (iOS) + Block Store (Android). No Secure Enclave. Ecosystem lock-in accepted |
| Curve | Keeps Ed25519. Key generated in Dart (`cryptography`) and persisted as an arbitrary blob — doesn't use `SecKey`/`KeyStore` as a key-handle |
| Cross-ecosystem | Not supported in this version. No BIP-39 export. No iPhone→Android migration |
| What syncs (plugin scope) | **Only the Owner Ed25519 keypair (64 bytes).** The plugin has a single responsibility: persist the key in the platform's synced storage. Peer management (list of paired Pis, revocation, propagation between devices) is the responsibility of **another layer** — probably `mesh_versions` on the relay (plan/24 under discussion). Renames/nicknames stay local |
| Fan-out | Client-side on the Pi via `subscribe_rooms` + `room_announced`/`room_ended` push (already exists on the relay). The relay gains no new logic |
| `room_id` on the app side | Derived from a persistent local UUID (generated on first open, saved in non-synced storage). Guarantees a unique `(peer_id, room_id)` across devices of the same human |
| Flutter plugin | New package in `app/packages/remote_pi_identity/`, with a Dart interface + iOS (Swift) + Android (Kotlin) impl via MethodChannel |
| Migration | **None.** Pre-release project, no legacy code to preserve. The current `DeviceIdentity` is simply replaced by `OwnerIdentity` in the refactor |
| Immutability of the Owner-key | The key is generated **once** and never rotates. No schema versioning. If `watch()` brings a key different from the local one (scenario: the user reset on another device), it accepts the new one as authoritative — treats it as "started from scratch". No prompt, no reconciliation |
| Sync on Android | **Block Store only** (solves P1 recovery + P2 device change). P3 simultaneous (iPhone+iPad live) is **iOS-only in the MVP.** Android without live sync between active devices — the fallback is manual re-pairing. Credential Manager / passkey deferred to an eventual `plan/26-android-live-sync.md` |
| Behavior without sync available | **Blocks first open** with a clear message. iOS: "Enable iCloud Keychain in Settings > [your name] > iCloud > Passwords and Keychain." Android: "Enable Google Backup in Settings > System > Backup." No "generate locally" fallback to avoid silent divergence with future sync |
| **Minimum iOS version** | **iOS 26.0** — the entire Apple ecosystem supported by Remote Pi is 26+. Allows using modern Keychain/CryptoKit APIs without fallback. Trade-off: cuts the iOS 17/18 base, consciously accepted in favor of cleaner code |
| **Minimum Android version** | **API 34 (Android 14)** as `minSdk`. Allows stable Credential Manager (future), full Material 3, modern biometrics, themed icons. Block Store works since API 23 — a high version doesn't change Block Store itself, but keeps the platform code lean |
| **Flutter version** | Flutter 3.41+ / Dart 3.11+ (keeps what the app already uses) |

---

## Decisions to close before Wave 1

- **Q4 — Size limits.** Block Store on Android is ~1KB. Fits ~10-15 peers with base64 + metadata. Strategy when it overflows: gzip compression? Multiple blobs per bucket? Cap at N peers? Eventually impacted by the decision on "own server for storage" (under discussion).

---

## Expected final structure

```
remote_pi/
├── app/
│   ├── packages/
│   │   └── remote_pi_identity/              ← novo plugin (passo 1)
│   │       ├── lib/
│   │       │   ├── remote_pi_identity.dart
│   │       │   └── src/
│   │       │       ├── owner_identity.dart
│   │       │       ├── owner_identity_store.dart
│   │       │       └── method_channel_store.dart
│   │       ├── ios/
│   │       │   └── Classes/RemotePiIdentityPlugin.swift
│   │       ├── android/
│   │       │   └── src/main/kotlin/.../RemotePiIdentityPlugin.kt
│   │       ├── test/
│   │       └── pubspec.yaml
│   ├── lib/pairing/
│   │   ├── storage.dart                     ← refactor (passo 2)
│   │   └── owner_identity_bridge.dart       ← novo: hidrata storage do plugin
│   ├── lib/transport/
│   │   └── relay_client.dart                ← `room_id` deriva de UUID (passo 3)
│   └── lib/config/utils/
│       └── device_id.dart                   ← novo: UUID local persistente
├── pi-extension/
│   └── src/transport/
│       └── peer_channel.ts                  ← fan-out por peer (passo 4)
│   └── src/session/
│       └── room_tracker.ts                  ← novo: cacheia rooms ativas por peer
└── plan/23-owner-key-sync.md                ← este arquivo
```

---

## Wave 1 — Flutter plugin `remote_pi_identity` (standalone)

**Strategy**: create the plugin as an **isolated** package, with its **own example app**, without touching `app/lib/` yet. The goal of this wave is to deliver a functional plugin + prove that sync works on real devices, before integrating it into the app. After this wave, we do an analysis before advancing.

**Location**: `app/packages/remote_pi_identity/`

**Expected structure**:

```
app/packages/remote_pi_identity/
├── lib/
│   ├── remote_pi_identity.dart            # barrel: exporta API pública
│   └── src/
│       ├── owner_identity.dart            # data class + (de)serialização
│       ├── owner_identity_store.dart      # interface abstrata
│       ├── method_channel_store.dart      # impl via MethodChannel
│       └── in_memory_store.dart           # impl pra testes/fakes
├── ios/
│   ├── remote_pi_identity.podspec
│   └── Classes/
│       ├── RemotePiIdentityPlugin.swift   # registra method channel
│       └── KeychainSyncStore.swift        # impl com kSecAttrSynchronizable
├── android/
│   ├── build.gradle
│   └── src/main/kotlin/dev/remotepi/identity/
│       ├── RemotePiIdentityPlugin.kt      # registra method channel
│       └── BlockStoreStore.kt             # impl com Block Store
├── example/
│   ├── lib/main.dart                       # app demo: load / save / watch / delete
│   ├── ios/Runner.xcodeproj/                # iOS 26 mínimo
│   ├── android/app/build.gradle             # minSdk 34
│   └── pubspec.yaml
├── test/
│   ├── owner_identity_test.dart            # serialização
│   └── in_memory_store_test.dart           # smoke
├── pubspec.yaml
├── CHANGELOG.md
└── README.md
```

### Dart API (public)

```dart
class OwnerIdentity {
  final Uint8List ownerPk;     // Ed25519 pubkey (32B)
  final Uint8List ownerSk;     // Ed25519 privkey (32B)

  Uint8List toBlob();                       // serialização canônica (64B fixos)
  static OwnerIdentity fromBlob(Uint8List); // throws on malformed
}

/// Erro lançado quando o storage sincronizado não está disponível
/// (iCloud Keychain desligado, conta Google sem backup, etc).
sealed class IdentityStoreError implements Exception {
  factory IdentityStoreError.syncUnavailable(String reason) = SyncUnavailable;
  factory IdentityStoreError.platform(String code, String message) = PlatformFailure;
}

abstract class OwnerIdentityStore {
  /// Returns null on first run. Throws IdentityStoreError if sync unavailable.
  Future<OwnerIdentity?> load();

  /// Persists identity and triggers platform sync.
  Future<void> save(OwnerIdentity identity);

  /// Emits when platform sync brings a new value (or first load on cold start).
  Stream<OwnerIdentity> watch();

  /// Wipes identity from synced storage (use sparingly — reset only).
  Future<void> delete();

  /// Indicates whether sync subsystem is currently available.
  /// Used by the app to decide between "block + show config message" vs proceed.
  Future<bool> isSyncAvailable();
}

/// Concrete impl that delegates to platform via MethodChannel.
class MethodChannelOwnerIdentityStore implements OwnerIdentityStore { ... }
```

**Out of the plugin's scope** (app/relay responsibility, decision under discussion):
- Peer list (paired Pis)
- Membership versioning (`mesh_versions`)
- Revocation propagation between devices

### iOS — Swift (impl in `KeychainSyncStore.swift`)

- `kSecClassGenericPassword`, service `dev.remotepi.owner.identity`, account `singleton`
- `kSecAttrSynchronizable = kCFBooleanTrue` (syncs via iCloud Keychain)
- `kSecAttrAccessible = kSecAttrAccessibleAfterFirstUnlock` (access after first unlock post-boot)
- `isSyncAvailable()`: checks whether the iCloud account is logged in and Keychain Sync is enabled via `FileManager.default.ubiquityIdentityToken != nil` and a test read attempt
- `watch()`: combination of
  - `NSUbiquitousKeyValueStore.didChangeExternallyNotification` as a "maybe changed" signal
  - Keychain read poll with debounce (~2s) whenever it returns to foreground
  - emits on the Stream only if the blob differs from the last emitted one
- **No `SecKey` / no Secure Enclave** — just a byte blob

### Android — Kotlin (impl in `BlockStoreStore.kt`)

- Dependency: `play-services-auth-blockstore:16.x+`
- `BlockstoreClient` via `Blockstore.getClient(context)`
- `storeBytes(StoreBytesData)`:
  - `setBytes(blob)`
  - `setShouldBackupToCloud(true)` — propagates via Google backup
  - `setKey("dev.remotepi.owner.identity")`
- `retrieveBytes(RetrieveBytesRequest)`:
  - request with the same key
  - returns null if Block Store doesn't have it yet
- `isSyncAvailable()`:
  - GMS installed: `GoogleApiAvailability.isGooglePlayServicesAvailable(context) == SUCCESS`
  - Google Backup active (verifiable via `BackupManager` or heuristic — Block Store fails gracefully if not)
  - Screen lock configured (Block Store requirement): `KeyguardManager.isDeviceSecure`
- `watch()`: foreground polling (~5s) — Block Store has **no** change callback. Sync only happens on new-device restore, so in normal use `watch()` almost never emits (expected)

### Example app (`example/`)

Minimal Flutter app demonstrating:
- "Generate identity" button → generates Ed25519 (using `cryptography`) + saves via plugin
- "Load identity" button → reads via plugin and displays pubkey + N peers
- "Add fake peer" button → adds an entry and re-saves
- "Delete" button → wipe
- "Sync available: yes/no" indicator via `isSyncAvailable()`
- Listener on `watch()` reacting to changes
- iOS: `Runner.xcodeproj` configured for iOS 26
- Android: `app/build.gradle` with `minSdk 34`, `compileSdk 35`+, `targetSdk 35`+

### Versions and platform configuration

**iOS** (`example/ios/Podfile` + `Runner.xcodeproj`):
```ruby
platform :ios, '26.0'
```
- `Info.plist`: no new permission required (Keychain sync is silent)
- The **Keychain Sharing** capability is NOT needed (we do not share with other apps)
- Entitlement `keychain-access-groups` optional, the default already suffices

**Android** (`example/android/app/build.gradle`):
```gradle
android {
    compileSdk 35
    defaultConfig {
        minSdk 34
        targetSdk 35
    }
}
dependencies {
    implementation "com.google.android.gms:play-services-auth-blockstore:16.4.0"
}
```

**Plugin pubspec** (`packages/remote_pi_identity/pubspec.yaml`):
```yaml
environment:
  sdk: ">=3.11.0 <4.0.0"
  flutter: ">=3.41.0"

flutter:
  plugin:
    platforms:
      ios:
        pluginClass: RemotePiIdentityPlugin
      android:
        package: dev.remotepi.identity
        pluginClass: RemotePiIdentityPlugin
```

### Acceptance criterion — Wave 1

- [ ] Plugin compiles isolated (`cd app/packages/remote_pi_identity && flutter pub get && flutter analyze` passes)
- [ ] Example app compiles on iOS (`flutter build ios --no-codesign` in `example/`) with `minIOSVersion = 26.0`
- [ ] Example app compiles on Android (`flutter build apk --debug` in `example/`) with `minSdk 34`
- [ ] Unit tests pass (`flutter test` in the plugin) — they cover serialization and in-memory store
- [ ] Example app running on **one** physical iOS device: cycle `Generate → Save → Reopen app → Load` returns the same blob
- [ ] Example app running on **one** physical Android device: same
- [ ] (Manual, optional for Wave 1) On **two** physical iOS devices with the same Apple ID: save on A → reopen B → `Load` on B returns the blob saved on A (validation of iCloud Keychain sync)
- [ ] Plugin README documents the API, requirements (iOS 26 / Android 14), and the requirement of iCloud Keychain enabled / Google Backup enabled
- [ ] CHANGELOG.md with initial version `0.1.0`

### Non-goals of Wave 1

- **Do NOT touch `app/lib/`**. The `DeviceIdentity` refactor is Wave 2.
- **Do NOT implement fan-out on the Pi**. It's Wave 3.
- **Do NOT do a roundtrip with pi-extension/relay**. Wave 1 validates the plugin alone.
- **Do NOT publish on pub.dev**. The plugin is internal (`path: ../packages/remote_pi_identity` in the app).
- **Do NOT cover P3 simultaneous on Android**. Block Store has no live sync. Document that limitation in the README.

---

## Wave 2 — Integration: app (2A) + relay broadcast (2C) in parallel

Architectural decision closed (2026-05-23): instead of UUID per device + client-side fan-out in pi-ext, we **relax the "1 connection per `(peer, room)`" invariant on the relay**. The relay starts accepting N connections on the same pair and broadcasting when delivering.

Reason: the invariant was conservative (inherited from the pre-rooms 1-device-per-peer model). It has no real security protection — whoever occupies the slot must pass challenge-response with the Owner-sk, so it already IS the legitimate identity. It formally reopens decision 08-Q2 which had been obsolete since plan 17.

Consequence: Wave 2 becomes **much smaller and simpler** than the UUID+fan-out alternative. pi-extension doesn't change.

### Wave 2A — App: plugin integration

**Location**: `app/lib/`

**Changes**:
- Add local dependency: `remote_pi_identity` in `app/pubspec.yaml` via `path: packages/remote_pi_identity`
- `OwnerIdentityStore` registered in the `auto_injector` (`config/dependencies.dart`)
- **Remove `DeviceIdentity`** from `app/lib/pairing/storage.dart`. The Owner-key comes from `OwnerIdentityStore.load()`. No migration — pre-release project.
- Wherever the Ed25519 sk was used (relay challenge-response), it now uses the plugin's Owner-sk
- **Onboarding**:
  - Checks `OwnerIdentityStore.isSyncAvailable()` on first open
  - `false` → blocks with a platform-specific explanatory screen (iOS: "Enable iCloud Keychain in Settings…"; Android: "Enable Google Backup in Settings…")
  - `true` + `load()` returns `null` → generates Owner-key + saves via plugin
  - `true` + `load()` returns identity → uses it directly
- Listener on `OwnerIdentityStore.watch()` at initialization: if sync brings an Owner-key different from the current one in memory, treats it as a reset (clears local `PairingStorage` and re-hydrates)
- **Peer list stays local** in `PairingStorage` (`flutter_secure_storage` without `synchronizable`). Manual re-pairing when changing devices is an explicitly accepted trade-off in this wave. Peer sync is deferred to mesh_versions (plan/24, under discussion).
- **`room_id` keeps `'main'` hardcoded** — broadcast on the relay solves it without UUID.

**Acceptance criterion**:
- App compiles + `flutter analyze` zero issues + `flutter test` passes
- First open on an iOS 26 device: generates Owner-key + persists via plugin
- Same app on a second device with the same Apple ID: reads identity from iCloud, opens connected with the same identity
- Manual re-pairing on a Pi: the Pi sees `remote_epk` = already-known Owner-pk → doesn't duplicate the entry in `peers.json`
- Block screen appears on a device without iCloud Keychain enabled

### Wave 2C — Relay: broadcast per pair

**Location**: `relay/src/`

**Changes in `peers/registry.rs`**:
- `senders: Mutex<HashMap<RoomKey, ConnEntry>>` → `Mutex<HashMap<RoomKey, Vec<ConnEntry>>>`
- `register()`: instead of returning `Err(())` on duplicate key, appends to the `Vec`. The `is_first_room` logic still marks "first room of that peer" to fire `peer_online` only once.
- `unregister()`: removes the specific conn by `conn_id` from the Vec; when the Vec empties, removes the whole entry from the HashMap. `room_ended` fires when the Vec empties (not when a single conn leaves alone).
- `forward()` gains a `from_conn_id: u64` parameter. Iterates the Vec and sends to each tx where `conn_id != from_conn_id` (skip-sender to avoid echo).
- `rooms_of()`, `is_online()`, `update_room_meta()`: adjust to iterate the Vec.

**Changes in `handlers/peer.rs`**:
- Where it calls `registry.forward(...)`, passes its own `conn_id` as `from_conn_id`.
- Removes the `room_already_open` error frame — it can't happen anymore.

**Tests**:
- Invert `duplicate_room_rejected` → `duplicate_room_accepted_and_broadcast`
- New: two conns on the same `(peer, room)`, forward with `from_conn_id=A` → only B receives
- New: three conns on the same `(peer, room)`, one disconnects, broadcast works for the two remaining
- Adjust `two_rooms_same_peer_both_accepted` and `stale_unregister_is_noop`

**Acceptance criterion**:
- `cargo build` passes
- `cargo clippy -- -D warnings` passes
- `cargo test` passes, with new tests covering broadcast
- `PeerRegistry` docstrings updated explaining the new model
- Relay README (behavior section) updated if it mentions the old invariant

### Explicit Wave 2 trade-offs

- **Accidental duplicate reconnection** (same conn reconnects without closing the old one): today it forces cleanup via `room_already_open`. Without it, the old conn keeps receiving orphan broadcasts until the heartbeat (25-50s) kills it. Mitigation: the client always closes the old WS before reconnecting.
- **Audit "which device did X" via relay disappears** even more. It was already hard; now it's impossible via the relay. If needed in the future, add an optional `client_id` in the envelope (not in scope).
- **No live sync of the peer list**: manual re-pairing when changing devices accepted. Sync comes with mesh_versions (plan/24).

### Wave 2D — Pi-extension (zero change)

pi-extension is not touched in this wave. It sends `{peer: OwnerPK, ct}` as today (default `room: 'main'`). The relay broadcasts to all conns on that pair. Multiple devices with the same Owner receive a copy.

---

## Wave 3 (future, open) — membership sync

If/when `plan/24-mesh-sync.md` (under discussion) is approved, it brings:
- `mesh_versions` signed on the relay (SQLite)
- App publishes a new version when adding/removing a peer; the Owner-sk signs it
- pi-ext proactively fetches and closes the connection if revoked
- A new iPad with the same Apple ID downloads the peer list automatically

This wave exists to solve: automatic sync of the peer list between devices, propagated revocation (an offline PC stays secure when it comes back), and membership auditing.

It is not a dependency of Wave 2 — it can be planned and dispatched separately when pain justifies it.

---

## Wave 4 — End-to-end roundtrip (after Wave 2 + optionally Wave 3)

Full scenario: iPhone paired with Pi-A and Pi-B; iPad with the same Apple ID installs the app, downloads the Owner-key via iCloud; **with Wave 2 only**: re-pairs Pi-A and Pi-B manually; **with Wave 3 too**: peers arrive automatically. Messages from the Pi arrive simultaneously on both devices via broadcast on the relay.

---

## Definition of Done

### Wave 1 — Standalone plugin
- [x] Q1, Q2, Q3, Q5 closed
- [x] Q4 trivially resolved (64-byte blob — no cap/compression needed)
- [x] Plugin `remote_pi_identity` created in `app/packages/remote_pi_identity/`
- [x] `flutter analyze` and `flutter test` pass in the plugin (17 green tests after trim)
- [x] Builds compile: `flutter build ios --no-codesign` + `flutter build apk --debug` in the example
- [x] Plugin README documents the API + platform requirements + known limitations
- [x] CHANGELOG.md version 0.2.0 (post-Wave 1.5 trim)
- [x] **Manual validation** — complete and functional on physical devices (iOS 26 + Android 14)

### Wave 2A — App: plugin integration
- [x] `DeviceIdentity` removed completely
- [x] `OwnerIdentityStore` registered via `auto_injector`
- [x] Owner-sk used for relay challenge-response
- [x] Onboarding blocks first open when `isSyncAvailable() == false`
- [x] `watch()` listener treats "Owner-key changed via sync" as a local reset
- [x] `PairingStorage` stays local (peers don't sync in this wave)
- [x] `room_id: 'main'` kept — broadcast on the relay solves it

### Wave 2C — Relay: broadcast per pair
- [x] `senders` becomes `HashMap<RoomKey, Vec<ConnEntry>>`
- [x] `register()` accepts N connections on the same pair
- [x] `forward()` gains `from_conn_id` and does skip-sender
- [x] `unregister()` removes by `conn_id`, cleans the entry when the Vec empties
- [x] `room_already_open` frame removed from the handler
- [x] Tests: new broadcast + skip-sender cases + adjustments to existing ones (36 green tests)
- [x] `cargo clippy -- -D warnings` passes
- [x] Relay docstrings + README reflect the new model

### Wave 3 (future, open) — mesh_versions / peer sync
- [ ] Decision on `plan/24-mesh-sync.md` closed
- [ ] (If approved) implemented and validated

### Wave 4 — End-to-end roundtrip
- [x] Full scenario passes on physical iOS devices
- [x] Two devices with the same Apple ID connected simultaneously, both see messages from the Pi via broadcast
- [x] `00-decisions.md` updated: 08-Q2 marked as revised with a reference to this plan

---

## Non-goals (explicit)

- **No Secure Enclave / StrongBox**. The key is a blob in the standard synced Keychain. Trade-off accepted.
- **No cross-ecosystem**. Born Apple, stays Apple. Born Android, stays Android.
- **No per-device revoke**. Revoke is of the entire Owner-key (regenerate and re-pair everything).
- **No BIP-39 export / mnemonic**. Recovery depends entirely on platform sync. If the user loses the only device without a second device on the Apple ID and also loses the Apple account, they lose everything. Accepted as a trade-off.
- **No change on the relay**. Zero lines in `relay/`.

---

## Next plans

- **`plan/24-key-recovery-export.md`** (eventual) — add BIP-39 export as a complementary layer for the user who wants total sovereignty or cross-ecosystem. Only if real pain appears.
- **`plan/25-per-device-identity.md`** (eventual) — if "loss of granularity" becomes pain (selective revoke, per-device audit, per-device presence), implement the Owner-signs-sub-keys model preserving this plan's UX.
