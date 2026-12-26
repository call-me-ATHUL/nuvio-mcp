# nuvio-mcp

Dependency-free stdio MCP server (Node ≥18, no npm installs) to **control the
Nuvio app** (`com.nuvio.app`, v1.0.1 observed) on a wired Android phone via
adb — and to pull its APK splits for reverse engineering once connected.

Built because the phone (`moto g56 5G`, Android 16) disconnected from USB
mid-check on 2026-12-25: app/deeplink facts are observed in
[RE_NOTES.md](RE_NOTES.md), APK-level RE is pending reconnect. Everything
here works over plain adb (`am`/`input`/`uiautomator`/`screencap`), so the
non-debuggable Play Store build is fully launchable and UI-drivable.

## Setup

1. Phone: connect by USB cable, unlock, enable **USB debugging**
   (Settings → Developer options), accept the “Allow USB debugging” prompt.
   Verify on the laptop:
   ```bash
   adb devices -l        # expect the moto g56 5G with state `device`
   adb shell pm list packages | grep nuvio
   ```
2. No build step. Run / test:
   ```bash
   node ~/Projects/nuvio-mcp/server.mjs   # stdio MCP server
   node ~/Projects/nuvio-mcp/test/smoke.mjs   # fake-adb test suite (no phone needed)
   ```
3. Register in the **live** OpenCode config
   (`~/opencode/config/opencode/opencode.json`, `mcp.servers`):

   ```jsonc
   "nuvio": {
     "type": "local",
     "command": ["node", "/home/athul/Projects/nuvio-mcp/server.mjs"],
     "environment": {
       "ADB_PATH": "/usr/bin/adb"
       // optional — your seed-watch deeplink (see below):
       // "NUVIO_SEED_WATCH_URL": "stremio:///...watch deeplink..."
     }
   }
   ```

   Config files are watched — no restart needed; start a new OpenCode session
   (or reload) so `nuvio_*` / `adb_*` tools appear. Do **not** edit the stale
   `~/.config/opencode/opencode.json`.

## Tools

| Tool | What it does |
|---|---|
| `adb_devices` | `adb devices -l`, parsed |
| `adb_device_info` | model, Android release/SDK, codename, `wm size/density` |
| `nuvio_app_info` | version/SDK/installer/codePath/splits + manifest deeplink schemes |
| `nuvio_launch` | `am start` a `com.nuvio.app/*` component (default `.launcher.AppIconDefault`) |
| `nuvio_stop` | `am force-stop com.nuvio.app` |
| `nuvio_open_url` | open a deeplink in Nuvio — allowlist only: `stremio://`, `nuvio://`, `https://nuvio.tv/*` |
| `nuvio_watch` | “seed watch” entry point: `url` arg, else `NUVIO_SEED_WATCH_URL` env, else actionable error |
| `adb_input_tap` / `adb_input_swipe` / `adb_keyevent` / `adb_input_text` | touch/keyboard input (text rejects shell metacharacters) |
| `nuvio_ui_dump` | UIAutomator dump → nodes with text/content-desc/bounds/center/clickable |
| `nuvio_tap_text` | tap the bounds center of the first node matching visible text |
| `adb_screenshot` | PNG via `exec-out screencap -p` → `~/opencode/tmp/opencode/nuvio/` |
| `nuvio_logcat` | `logcat -d` filtered to nuvio/AndroidRuntime (or your substring) |
| `nuvio_pull_apk` | pull base + split APKs to `apks/<timestamp>/` with sha256 — step 1 for RE |
| `adb_shell` | bounded generic `adb shell`, denylist: `rm`, `pm clear/uninstall`, `install`, `reboot`, `format`, `mkfs`, `dd`, `settings put` |

Typical agent flow: `adb_devices` → `nuvio_app_info` → `nuvio_launch` →
`nuvio_ui_dump` → `nuvio_tap_text "Search"` → `adb_input_text` →
`adb_screenshot` to verify.

## “Seed watch” assumption

The request said *“set it up for seed watch”* without naming an addon/profile
(no interactive clarification was possible). So this MCP does **not** guess or
hardcode any addon/stream URL: pass your deeplink to `nuvio_watch {url}` or
set `NUVIO_SEED_WATCH_URL` once (snippet above). If “seed watch” is a specific
addon installed inside Nuvio, control it through the normal UI tools
(`nuvio_ui_dump` / `nuvio_tap_text`) — its name will show up in the dump.

## Environment

- `ADB_PATH` / `NUVIO_ADB` — adb binary (default `adb` from PATH)
- `ADB_SERIAL` — target device serial when more than one is attached
- `NUVIO_SEED_WATCH_URL` — deeplink opened by `nuvio_watch`

## Reverse engineering (next steps, phone reconnected)

1. `nuvio_pull_apk` → splits land in `apks/<timestamp>/` with sha256s.
2. REA `inspect_android_package` on `base.apk` (manifest, exported
   activities/deeplinks, classes) — findings appended to `RE_NOTES.md`.
3. Confirm the `stremio://` path grammar Nuvio actually routes
   (search/detail/play) against the pulled manifest/code before adding
   higher-level `nuvio_search`/`nuvio_play` tools.

## Tests

`node test/smoke.mjs` spawns the server against a fake adb script and checks
tool listing, parsing, bounds-center math, tap-by-text argv, deeplink
allow/deny, input guards, screenshot and APK-pull hashing — no phone needed.
Live-phone verification (launch/dump/screenshot on the real moto g56) is
pending the USB reconnect described above.
