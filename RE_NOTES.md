# Nuvio RE notes — com.nuvio.app

Evidence labels: **Observed** = seen live via adb on the user's phone.
**Unknown** = not yet established. Static APK analysis had not run yet when
this file was written (phone disconnected mid-check, see below).

## Observed (2026-12-25, live adb)

- Phone: Motorola moto g56 5G, serial `ZT3232FSZS`, product/device `bogota`,
  Android 16, screen 1080x2400 @ 390dpi. USB id `22b8:2e76`.
- Host adb: `/usr/bin/adb` 37.0.0.
- App: `com.nuvio.app` **v1.0.1 (versionCode 160)**, minSdk 32, targetSdk 36,
  installer `com.android.vending` (Play Store), first/last update 2026-12-20.
  Flags: `HAS_CODE ALLOW_CLEAR_USER_DATA LARGE_HEAP` — **not debuggable**.
- Splits (`pm path`): `base.apk`, `split_config.arm64_v8a.apk`,
  `split_config.ar.apk`, `split_config.en.apk`, `split_config.xxhdpi.apk`.
- codePath `/data/app/~~ifrWAAwqlYYjJlVF02vpiw==/com.nuvio.app-EGY9bdnhHvGZBSeJIsaZJg==`,
  dataDir `/data/user/0/com.nuvio.app`.
- Launcher activities ( alternate-icon scheme): `.launcher.AppIconDefault`,
  `.launcher.AppIconCopper`, `.launcher.AppIconArcticBlue`,
  `.launcher.AppIconEmerald`, `.launcher.AppIconRoseGold`,
  `.launcher.AppIconGraphite`. At one check the foreground activity was
  `com.nuvio.app/.launcher.AppIconCopper`.
- Exported `.LinkActivity` deeplink filters (VIEW + BROWSABLE):
  - `stremio://` (no host restriction seen in filter dump)
  - `nuvio://` and `nuvio://auth`
  - `https://nuvio.tv/*`
  Inference: Nuvio is a Stremio-compatible client (honours `stremio://` links).
- Control feasibility: `am start`, `input tap/text`, `uiautomator dump` all
  reachable over adb on this non-debuggable app (home-screen dump confirmed
  the Nuvio launcher icon; in-app dump to be re-verified after reconnect).

## Unknown / pending (needs phone reconnected)

- APK internals: classes, network endpoints, addon handling, playback path.
  Next step: `nuvio_pull_apk` tool → REA `inspect_android_package` on
  `base.apk` (+ splits), or apktool/jadx. The phone **dropped off USB
  mid-check** (adb empty, no `22b8` device in `lsusb`) — reconnect by cable,
  unlock, enable USB debugging, then pull.
- Exact `stremio://` path grammar Nuvio accepts for search/detail/play
  (e.g. `stremio:///search?...`) — not invented by the MCP; pass
  caller-supplied deeplinks to `nuvio_open_url` / `nuvio_watch`.
- What the user's "seed watch" setup is inside Nuvio (addon/profile name or
  deeplink). The MCP models it as `NUVIO_SEED_WATCH_URL` (env) or a `url`
  argument; set it once known.

## Method / limits

- Static-first: manifest/deeplink facts above come from `dumpsys package`,
  not from running app code. No app data was read, cleared, or modified.
- The MCP's `nuvio_pull_apk` only pulls the user's own installed splits to
  `apks/<timestamp>/` under this project for interoperability RE.
