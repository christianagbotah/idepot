# iDepot Mobile (Android / iOS) — React Native field terminal

Shared contracts (`@idepot/contracts`), offline engine (`@idepot/offline`),
hardware HAL (`@idepot/hardware`) and print templates
(`@idepot/print-templates`) with the React Native surface: login + device
pairing, sync status UX (Online / Syncing n pending / Attention m
conflicts), conflict review, camera barcode entry and salesrep sale capture
arrive as scoped follow-ups on this scaffold.

**Financial rule:** the mobile app NEVER posts authoritative financials —
offline captures flow through `POST /api/sync/push` and are applied by the
server-side Posting Coordinator or land in an explicit conflict queue.

## Layout

```
App.tsx                          login, device registration, sync status UI, conflict review
src/offline/expo-sqlite-storage  OfflineStorage adapter over expo-sqlite
```

## Build prerequisites (per host OS)

- Android: Android Studio SDK + emulator/device; `npm run android`
- iOS: macOS + Xcode + CocoaPods; `npm run ios`
- Full project init (`react-native init` native folders, Podfile,
  gradle wrapper) is a scoped follow-up when the mobile CI runners are
  agreed — the app logic here compiles against the shared packages.

## Honest capability statement

Per the Phase 6 handoff: builds are verified where runners exist; platform
limitations are stated rather than papered over. **No Android APK or iOS
build is claimed by this repository until CI evidence exists.**

**Current policy (2026-12-02):** all builds must use authorized Lightworld Central CI/CD platform runners; the archived workflow is a reference recipe only.

## Directive 009 round (2026-11-30): buildable managed workflow

- `app.json` (expo config: package/bundle identifiers, expo-sqlite
  plugin) + pinned `expo ~52.0.0` matching `expo-sqlite ^14` and
  `react-native 0.76.5` — `expo prebuild` and the Gradle build are now
  genuinely runnable.
- `docs/ci/historical-github-actions/mobile.yml`: unsigned Android release APK (Gradle
  on ubuntu-latest) and unsigned iOS xcarchive (xcodebuild with
  CODE_SIGNING_ALLOWED=NO on macos-latest). Store signing activates
  automatically when the owner configures the documented secrets
  (Play App Signing keystore / Apple Distribution + provisioning).
  Until then: unsigned artifacts with SHA-256 checksums, release notes
  must say so.
