# 44 — App: mobile distribution — stores (App Store + Play Store) and direct APK

## Context

The mobile app (`app/`) has iOS on the App Store (its own submission plan) and
Android on the **Play Store**, which **remains a channel**. This plan adds an
extra Android channel: **direct APK**, in the same model as plan 43 (cockpit) —
GitHub Release on its own tag, downloadable asset, offered on the site's `/download`.

### Decisions (2026-06-12)

| Topic | Decision |
|---|---|
| Channel | Signed APK as a GitHub Release asset. ⚠️ **Revision 2026-06-12**: the **Play Store is KEPT** as a channel — the direct APK is **additional**, not a replacement ("we don't need to publish to the stores" ≠ "leave the store"). The site offers both paths (store + `/download`). The in-app update notice may appear even for store installs — **no** install-origin detection (user decision: it's fine) |
| Tag | **`app-v<version>`** (separate from `cockpit-v*`; version matches `app/pubspec.yaml`) |
| Asset name | **`RemotePi.apk`** (+ `SHA256SUMS`) |
| Signing | Release keystore `remotepi-release.jks` (alias `remotepi`). Original kept in iCloud (`~/Library/Mobile Documents/com~apple~CloudDocs/Flutterando/RemotePi/Android/`), gitignored working copy in `app/android/signing/` |
| Secrets | `ANDROID_KEYSTORE` (jks base64), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_PASSWORD`, `ANDROID_KEY_ALIAS` — **registered on 2026-06-12** |
| Store builds | ⚠️ **Correction 2026-06-12 (via App agent)**: distribution is **dual** — besides the direct APK, the app goes to **both stores** (iOS App Store + Android Play Store, which consumes **AAB**). Store-ready artifacts built and verified on `1.1.0+5`: IPA signed with Apple Distribution, AAB signed release and release APK. Store builds are a separate flow (manual / App agent); `app-release.yml` keeps covering only the direct APK |

## How it works

`.github/workflows/app-release.yml` (written on 2026-06-12, YAML validated):
validates tag↔pubspec → restores keystore/`key.properties` from the secrets →
`flutter build apk --release` → **verifies the APK certificate's SHA-256
fingerprint against the keystore** (the app's Gradle silently falls back to
debug keys if `key.properties` is missing — the job fails in that case) → creates
the `app-v*` release with `RemotePi.apk` + `SHA256SUMS` (`--latest=false`).

## App manifest (mirror of plan 43's contract)

The workflow generates and attaches an app-specific `latest.json` — **same schema** as
the cockpit (step 4 of plan 43), with 1 artifact:

```json
{ "version": "1.1.0", "date": "…", "notes": "…",
  "artifacts": [ { "platform": "android", "arch": "universal", "format": "apk",
                   "url": "…/releases/download/app-v1.1.0/RemotePi.apk",
                   "sha256": "…", "size": 0 } ] }
```

Manual gate identical to the cockpit's: put the `latest.json` in
`/Users/flutterando/app/data/` on the rp-s3 host (volume `/data/app`, already in
the docker-compose) → served at
`https://rp-s3.jacobmoura.work/downloads/app/latest.json`.

## Steps

### 1. Manifest in the workflow + volume on rp-s3 (root)

> **Status 2026-06-12**: done — `app-release.yml` generates/attaches the `latest.json`
> and the rp-s3 compose mounted `/data/app`.

### 2. App section on the site's `/download` page (site/)

New section "Remote Pi — App (Android)" consuming the app manifest (configurable
URL, mock + graceful fallback, same pattern as the cockpit). Instructions:
download `RemotePi.apk`, allow unknown-app installation, sha256.

**Acceptance**: `pnpm lint && pnpm build` green; the section renders from the mock when the
manifest doesn't exist.

### 3. In-app update notice on Android (app/)

Mirror of step 7 of plan 43, **Android-only** (iOS updates via the App
Store): silent manifest check at startup, discrete dismissible card,
dismissal persisted per version, tap downloads the `RemotePi.apk` directly (fallback
to the `/download` page).

**Acceptance**: `flutter analyze` zero issues; unit tests for semver/parse;
nothing appears on iOS nor with manifest unavailable/equal/lower.

## Definition of Done

- [x] Android secrets registered in the repo
- [x] Workflow `app-release.yml` written and validated (syntax), generating `latest.json` + APK + SHA256SUMS
- [x] Volume `/data/app` on rp-s3
- [x] APK section on the site's `/download` page
- [x] In-app update notice on Android (dismissible card, direct download)
- [ ] First real release: tag `app-v1.1.0` → APK in the release, signature verified, installs on a device; manifest on rp-s3 and site/card announcing it
- [x] Store-ready artifacts verified on `1.1.0+5` (IPA Apple Distribution + AAB release) — manual builds via the App agent
- [ ] Store submissions (App Store Connect / Play Console) — the user's flow
