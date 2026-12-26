#!/usr/bin/env node
// nuvio-mcp — dependency-free stdio MCP server to control the Nuvio app
// (com.nuvio.app) on a wired Android phone via adb.
// Scope: launch/stop, validated deeplinks (stremio://, nuvio://, https://nuvio.tv),
// tap/swipe/key/text, UI dump + tap-by-text, screenshot, logcat, APK pull for RE.
// "Seed watch": caller-configurable deeplink via NUVIO_SEED_WATCH_URL env or the
// `url` arg of nuvio_watch. No third-party addon/stream URL is hardcoded.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const SERVER = { name: 'nuvio-mcp', version: '0.1.0' };
const PROTOCOL = '2025-06-18';
const PACKAGE = 'com.nuvio.app';
const ADB_BIN = process.env.ADB_PATH || process.env.NUVIO_ADB || 'adb';
const PROJECT_DIR = path.dirname(new URL(import.meta.url).pathname);
const SHOT_ROOT = '/home/athul/opencode/tmp/opencode/nuvio';
const NO_DEVICE_HINT =
  'no Android device reachable via adb. Reconnect the phone by USB cable, unlock it, ' +
  'enable USB debugging (Settings > Developer options), and accept the "Allow USB debugging" prompt, then retry.';

function fail(message) {
  const e = new Error(message);
  e.isToolError = true;
  return e;
}

function checkInt(v, name, { min = 0, max = 100000 } = {}) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw fail(`${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(v)}`);
  }
  return n;
}

function serialArgs(serial) {
  const s = serial || process.env.ADB_SERIAL || '';
  if (!s) return [];
  if (!/^[A-Za-z0-9._:\-]+$/.test(s)) throw fail(`invalid serial: ${JSON.stringify(s)}`);
  return ['-s', s];
}

// Run adb without a shell. Never throws on nonzero exit; resolves {code, stdout, stderr}.
function runAdb(args, { serial, timeout = 20000, binary = false } = {}) {
  const full = [...serialArgs(serial), ...args];
  return new Promise((resolve) => {
    execFile(ADB_BIN, full, { timeout, maxBuffer: 32 << 20, encoding: binary ? 'buffer' : 'utf8' }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout ?? (binary ? Buffer.alloc(0) : ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

async function adbText(args, opts = {}) {
  const { code, stdout, stderr } = await runAdb(args, opts);
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout);
  if (code !== 0) {
    const msg = `${text}\n${stderr}`.trim();
    if (/no devices|device .* not found|failed to get feature/i.test(msg)) throw fail(NO_DEVICE_HINT);
    throw fail(`adb ${args.join(' ')} failed (${code}): ${msg.slice(0, 600)}`);
  }
  return text.trim();
}

async function adbShell(cmd, opts = {}) {
  return adbText(['shell', cmd], opts);
}

async function listDevices(serial) {
  const { stdout } = await runAdb(['devices', '-l'], { serial });
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout);
  const devices = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('List of devices')) continue;
    const parts = t.split(/\s+/);
    devices.push({ serial: parts[0], state: parts[1] ?? '', detail: parts.slice(2).join(' ') });
  }
  return devices;
}

// ---- deeplink validation ---------------------------------------------------

function validateDeeplink(url) {
  if (typeof url !== 'string' || !url || /\s/.test(url)) throw fail(`invalid deeplink: ${JSON.stringify(url)}`);
  let u;
  try { u = new URL(url); } catch { throw fail(`invalid deeplink URL: ${JSON.stringify(url)}`); }
  const ok =
    u.protocol === 'stremio:' ||
    u.protocol === 'nuvio:' ||
    (u.protocol === 'https:' && (u.hostname === 'nuvio.tv' || u.hostname === 'www.nuvio.tv'));
  if (!ok) {
    throw fail(
      `deeplink refused: ${url}. Only stremio://, nuvio:// and https://nuvio.tv/* are opened in Nuvio ` +
      `(observed exported schemes of ${PACKAGE}). A generic https addon URL would open the browser, not the app.`,
    );
  }
  return url;
}

// ---- tools -----------------------------------------------------------------

const TOOLS = [
  {
    name: 'adb_devices',
    description: 'List adb devices (`adb devices -l`). Returns serial, state (device/unauthorized/offline) and detail string per device. Empty list means the phone is not connected/authorized.',
    inputSchema: { type: 'object', properties: { serial: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'adb_device_info',
    description: 'Info for the connected phone: model, Android release/SDK, device codename, screen size and density (wm).',
    inputSchema: { type: 'object', properties: { serial: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'nuvio_app_info',
    description: `Parsed package info for ${PACKAGE}: version, SDK levels, installer, code/data paths, APK splits (pm path), and deeplink schemes declared in the manifest (dumpsys).`,
    inputSchema: { type: 'object', properties: { serial: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'nuvio_launch',
    description: `Launch Nuvio via am start. Default component ${PACKAGE}/.launcher.AppIconDefault; any other component must still be inside ${PACKAGE}. Returns the foreground activity after an optional wait.`,
    inputSchema: {
      type: 'object',
      properties: {
        serial: { type: 'string' },
        component: { type: 'string', description: `e.g. ${PACKAGE}/.launcher.AppIconCopper` },
        waitMs: { type: 'integer', minimum: 0, maximum: 10000, default: 2500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'nuvio_stop',
    description: `Force-stop Nuvio (${PACKAGE}).`,
    inputSchema: { type: 'object', properties: { serial: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'nuvio_open_url',
    description: 'Open a validated deeplink in Nuvio (am start VIEW). Allowed only: stremio://*, nuvio://*, https://nuvio.tv/*.',
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, url: { type: 'string', minLength: 3 } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'nuvio_watch',
    description: 'Seed-watch entry point: open the `url` arg if given, else the NUVIO_SEED_WATCH_URL env configured on this MCP server. Same deeplink validation as nuvio_open_url. Set NUVIO_SEED_WATCH_URL in the OpenCode mcp environment to your Stremio/Nuvio watch deeplink.',
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, url: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'adb_input_tap',
    description: 'Tap at x,y pixels (`input tap`). Use nuvio_ui_dump bounds centers for coordinates.',
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 } },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'adb_input_swipe',
    description: 'Swipe from (x1,y1) to (x2,y2) over durationMs (`input swipe`).',
    inputSchema: {
      type: 'object',
      properties: {
        serial: { type: 'string' },
        x1: { type: 'integer', minimum: 0 }, y1: { type: 'integer', minimum: 0 },
        x2: { type: 'integer', minimum: 0 }, y2: { type: 'integer', minimum: 0 },
        durationMs: { type: 'integer', minimum: 1, maximum: 10000, default: 300 },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
      additionalProperties: false,
    },
  },
  {
    name: 'adb_keyevent',
    description: 'Send a keyevent: integer keycode or KEYCODE_* name (e.g. KEYCODE_HOME, KEYCODE_BACK, KEYCODE_ENTER, KEYCODE_SEARCH).',
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, key: { type: 'string', minLength: 1 } },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'adb_input_text',
    description: 'Type text into the focused field (`input text`). Spaces become %s. Newlines and shell metacharacters are rejected.',
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, text: { type: 'string', minLength: 1, maxLength: 500 } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'nuvio_ui_dump',
    description: 'UIAutomator dump of the current screen, parsed to nodes: text, content-desc, resource-id, class, bounds, bounds center, clickable/enabled. Empty-text nodes are filtered out. This is how you find tap targets.',
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 } },
      additionalProperties: false,
    },
  },
  {
    name: 'nuvio_tap_text',
    description: 'Find the first UI node whose text or content-desc contains `needle` (case-insensitive) and tap its bounds center. On no match, returns the visible texts so you can retry with a better needle.',
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, needle: { type: 'string', minLength: 1 } },
      required: ['needle'],
      additionalProperties: false,
    },
  },
  {
    name: 'adb_screenshot',
    description: `Capture a PNG screenshot (screencap). Saved under ${SHOT_ROOT}/ (default) or an explicit outPath under that dir or ${PROJECT_DIR}/shots. Returns path and byte size.`,
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, outPath: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'nuvio_logcat',
    description: 'Recent logcat (`logcat -d`), filtered to lines mentioning nuvio/AndroidRuntime or your `filter` substring, capped at `limit` lines (last ones).',
    inputSchema: {
      type: 'object',
      properties: {
        serial: { type: 'string' },
        filter: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'nuvio_pull_apk',
    description: `Pull every APK split of ${PACKAGE} (pm path + adb pull) into ${PROJECT_DIR}/apks/<timestamp>/ with sha256 and size per file. First step for offline RE (REA inspect_android_package / apktool) once the phone is reconnected.`,
    inputSchema: { type: 'object', properties: { serial: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'adb_shell',
    description: 'Run a bounded `adb shell` command. Denylist refuses destructive ops: rm, pm clear/uninstall, install, reboot, format, settings put. Use the granular tools where possible.',
    inputSchema: {
      type: 'object',
      properties: { serial: { type: 'string' }, command: { type: 'string', minLength: 1, maxLength: 1000 } },
      required: ['command'],
      additionalProperties: false,
    },
  },
];

const SHELL_DENY = [/\brm\b/, /\bpm\s+clear\b/, /\bpm\s+uninstall\b/, /\binstall\b/, /\breboot\b/, /\bformat\b/, /\bsettings\s+put\b/, /\bmkfs\b/, /\bdd\b/];

async function foreground(serial) {
  const out = await adbShell('dumpsys activity activities | grep topResumedActivity', { serial }).catch(() => '');
  const m = out.match(/topResumedActivity=\S+\s+(\S+)/) || out.match(/(\S+\/[\w.$]+)/);
  return m ? m[1] : out.trim();
}

function decodeXml(s) {
  return String(s ?? '')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function parseUiXml(xml) {
  const nodes = [];
  const re = /<node\b([^>]*?)(?:\/>|>)/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const attrs = {};
    const are = /([\w\-:]+)="([^"]*)"/g;
    let a;
    while ((a = are.exec(m[1])) !== null) attrs[a[1]] = decodeXml(a[2]);
    const bounds = attrs.bounds || '';
    const bm = bounds.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    const center = bm ? { x: Math.round((+bm[1] + +bm[3]) / 2), y: Math.round((+bm[2] + +bm[4]) / 2) } : null;
    nodes.push({
      text: attrs.text || '',
      contentDesc: attrs['content-desc'] || '',
      resourceId: attrs['resource-id'] || '',
      class: attrs.class || '',
      bounds,
      boundsCenter: center,
      clickable: attrs.clickable === 'true',
      enabled: attrs.enabled !== 'false',
    });
  }
  return nodes;
}

async function dumpNodes(serial) {
  await adbShell('uiautomator dump /sdcard/nuvio-win.xml', { serial, timeout: 30000 });
  const xml = await adbShell('cat /sdcard/nuvio-win.xml', { serial, timeout: 30000 });
  if (!xml.includes('<node')) throw fail('uiautomator dump produced no XML (is the screen on/unlocked?)');
  return parseUiXml(xml);
}

const HANDLERS = {
  async adb_devices({ serial }) {
    return { devices: await listDevices(serial) };
  },

  async adb_device_info({ serial }) {
    const [model, release, sdk, device, size, density] = await Promise.all([
      adbShell('getprop ro.product.model', { serial }),
      adbShell('getprop ro.build.version.release', { serial }),
      adbShell('getprop ro.build.version.sdk', { serial }),
      adbShell('getprop ro.product.device', { serial }),
      adbShell('wm size', { serial }),
      adbShell('wm density', { serial }),
    ]);
    return { model, androidRelease: release, androidSdk: sdk, device, screen: size, density };
  },

  async nuvio_app_info({ serial }) {
    const [pathsRaw, dumpsys] = await Promise.all([
      adbShell(`pm path ${PACKAGE}`, { serial }),
      adbShell(`dumpsys package ${PACKAGE} | head -n 400`, { serial, timeout: 30000 }),
    ]);
    const pick = (re) => { const m = dumpsys.match(re); return m ? m[1].trim() : null; };
    const splits = pathsRaw.split('\n').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^package:/, ''));
    const schemes = [...new Set([...dumpsys.matchAll(/Scheme:\s*"([^"]+)"/g)].map((m) => m[1]))];
    return {
      package: PACKAGE,
      versionName: pick(/versionName=(\S+)/),
      versionCode: pick(/versionCode=(\d+)/),
      minSdk: pick(/minSdk=(\d+)/),
      targetSdk: pick(/targetSdk=(\d+)/),
      installer: (dumpsys.match(/installer=(\S+)/) || [])[1] ?? null,
      codePath: pick(/codePath=(\S+)/),
      dataDir: pick(/dataDir=(\S+)/),
      firstInstallTime: pick(/firstInstallTime=(\S+[^\n]*)/),
      lastUpdateTime: pick(/lastUpdateTime=(\S+[^\n]*)/),
      debuggable: /flags=\[[^\]]*DEBUGGABLE/.test(dumpsys),
      deeplinkSchemes: schemes,
      splits,
    };
  },

  async nuvio_launch({ serial, component, waitMs = 2500 }) {
    const comp = component || `${PACKAGE}/.launcher.AppIconDefault`;
    if (!/^com\.nuvio\.app\/[A-Za-z0-9_.$]+$/.test(comp) && !/^\.[A-Za-z0-9_.$]+$/.test(comp)) {
      throw fail(`component refused: ${comp}. Must be a ${PACKAGE} activity (e.g. ${PACKAGE}/.launcher.AppIconDefault).`);
    }
    const full = comp.startsWith('.') ? `${PACKAGE}/${comp}` : comp;
    const wait = checkInt(waitMs, 'waitMs', { min: 0, max: 10000 });
    const out = await adbShell(`am start -n ${full}`, { serial });
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return { launched: full, output: out.slice(0, 400), foreground: await foreground(serial) };
  },

  async nuvio_stop({ serial }) {
    await adbShell(`am force-stop ${PACKAGE}`, { serial });
    return { stopped: PACKAGE };
  },

  async nuvio_open_url({ serial, url }) {
    const u = validateDeeplink(url);
    const out = await adbShell(`am start -a android.intent.action.VIEW -d ${JSON.stringify(u)}`, { serial });
    return { opened: u, output: out.slice(0, 400) };
  },

  async nuvio_watch({ serial, url }) {
    const target = url || process.env.NUVIO_SEED_WATCH_URL || '';
    if (!target) {
      throw fail(
        'no seed-watch deeplink configured: pass `url` to nuvio_watch, or set NUVIO_SEED_WATCH_URL ' +
        'in this MCP server\'s environment (OpenCode mcp.servers.nuvio.environment) to your stremio://, ' +
        'nuvio:// or https://nuvio.tv/... watch deeplink. Refusing to guess an addon/stream URL.',
      );
    }
    const u = validateDeeplink(target);
    const out = await adbShell(`am start -a android.intent.action.VIEW -d ${JSON.stringify(u)}`, { serial });
    return { opened: u, source: url ? 'argument' : 'NUVIO_SEED_WATCH_URL', output: out.slice(0, 400) };
  },

  async adb_input_tap({ serial, x, y }) {
    const xi = checkInt(x, 'x'); const yi = checkInt(y, 'y');
    await adbShell(`input tap ${xi} ${yi}`, { serial });
    return { tapped: [xi, yi] };
  },

  async adb_input_swipe({ serial, x1, y1, x2, y2, durationMs = 300 }) {
    const v = [x1, y1, x2, y2].map((n, i) => checkInt(n, ['x1', 'y1', 'x2', 'y2'][i]));
    const d = checkInt(durationMs, 'durationMs', { min: 1, max: 10000 });
    await adbShell(`input swipe ${v.join(' ')} ${d}`, { serial });
    return { swiped: { from: [v[0], v[1]], to: [v[2], v[3]], durationMs: d } };
  },

  async adb_keyevent({ serial, key }) {
    if (!/^(\d{1,4}|[A-Z][A-Z0-9_]*)$/.test(String(key))) throw fail(`invalid keyevent: ${JSON.stringify(key)} (integer or KEYCODE_* name)`);
    await adbShell(`input keyevent ${key}`, { serial });
    return { keyevent: String(key) };
  },

  async adb_input_text({ serial, text }) {
    if (typeof text !== 'string' || !text || text.length > 500) throw fail('text must be 1..500 chars');
    if (/[\n\r;&|$`\\"<>]/.test(text)) throw fail('text rejected: newlines and shell metacharacters (;&|$`"\\<>) are not allowed');
    const encoded = text.replace(/ /g, '%s');
    await adbShell(`input text ${encoded}`, { serial });
    return { typed: text };
  },

  async nuvio_ui_dump({ serial, limit = 100 }) {
    const lim = checkInt(limit, 'limit', { min: 1, max: 500 });
    const all = await dumpNodes(serial);
    const nodes = all.filter((n) => n.text || n.contentDesc).slice(0, lim);
    return { totalParsed: all.length, returned: nodes.length, nodes };
  },

  async nuvio_tap_text({ serial, needle }) {
    if (!needle || typeof needle !== 'string') throw fail('needle (string) is required');
    const nodes = await dumpNodes(serial);
    const wanted = needle.toLowerCase();
    const visible = nodes.filter((n) => n.text || n.contentDesc);
    const hit = visible.find((n) => n.text.toLowerCase().includes(wanted) || n.contentDesc.toLowerCase().includes(wanted));
    if (!hit) {
      throw fail(`no visible UI node matches ${JSON.stringify(needle)}. Visible: ${visible.slice(0, 30).map((n) => n.text || n.contentDesc).join(' | ')}`);
    }
    if (!hit.boundsCenter) throw fail(`matched node has no bounds: ${JSON.stringify(hit)}`);
    await adbShell(`input tap ${hit.boundsCenter.x} ${hit.boundsCenter.y}`, { serial });
    return { tapped: hit, at: hit.boundsCenter };
  },

  async adb_screenshot({ serial, outPath }) {
    let dest;
    if (outPath) {
      const abs = path.resolve(outPath);
      const okRoots = [SHOT_ROOT, path.join(PROJECT_DIR, 'shots')];
      if (!okRoots.some((r) => abs === r || abs.startsWith(r + '/'))) {
        throw fail(`outPath refused: must stay under ${okRoots.join(' or ')}`);
      }
      dest = abs;
    } else {
      dest = path.join(SHOT_ROOT, `screenshot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
    }
    const { code, stdout, stderr } = await runAdb(['exec-out', 'screencap', '-p'], { serial, timeout: 30000, binary: true });
    const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout));
    if (code !== 0 || buf.length === 0) {
      const msg = Buffer.isBuffer(stderr) ? stderr.toString() : String(stderr);
      if (/no devices|device .* not found/i.test(msg)) throw fail(NO_DEVICE_HINT);
      throw fail(`screencap failed (${code}): ${msg.slice(0, 300)}`);
    }
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, buf);
    return { path: dest, bytes: buf.length, png: buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) };
  },

  async nuvio_logcat({ serial, filter, limit = 100 }) {
    const lim = checkInt(limit, 'limit', { min: 1, max: 500 });
    const raw = await adbText(['logcat', '-d'], { serial, timeout: 30000 });
    const needle = (filter || '').toLowerCase();
    const lines = raw.split('\n').filter((l) =>
      needle ? l.toLowerCase().includes(needle) : (/nuvio|AndroidRuntime|FATAL/i.test(l)));
    return { matched: lines.length, lines: lines.slice(-lim) };
  },

  async nuvio_pull_apk({ serial }) {
    const raw = await adbShell(`pm path ${PACKAGE}`, { serial });
    const remotes = raw.split('\n').map((s) => s.trim().replace(/^package:/, '')).filter((s) => s.endsWith('.apk'));
    if (!remotes.length) throw fail(`${PACKAGE} not found on device (pm path empty). Is Nuvio installed?`);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(PROJECT_DIR, 'apks', stamp);
    await fs.mkdir(dir, { recursive: true });
    const files = [];
    for (const remote of remotes) {
      const local = path.join(dir, path.basename(remote));
      const { code, stderr } = await runAdb(['pull', remote, local], { serial, timeout: 120000 });
      if (code !== 0) throw fail(`adb pull ${remote} failed: ${String(stderr).slice(0, 300)}`);
      const buf = await fs.readFile(local);
      files.push({
        remote, local, bytes: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
      });
    }
    return { dir, files, nextStep: 'Run REA inspect_android_package (or apktool/jadx) on base.apk from this directory.' };
  },

  async adb_shell({ serial, command }) {
    if (!command || typeof command !== 'string') throw fail('command (string) is required');
    for (const re of SHELL_DENY) {
      if (re.test(command)) throw fail(`adb_shell refused: command matches denylist ${re} (destructive ops are out of scope). Use granular tools.`);
    }
    const out = await adbShell(command, { serial, timeout: 30000 });
    return { command, output: out.slice(0, 8000) };
  },
};

// ---- JSON-RPC plumbing (same pattern as homelab-mcp) ------------------------

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function rpcError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions:
          `Control ${PACKAGE} on a wired Android phone via adb: check devices/app info, launch, open validated deeplinks ` +
          `(stremio://, nuvio://, https://nuvio.tv), tap/swipe/type, dump UI and tap by visible text, screenshot, ` +
          `filtered logcat, and pull APK splits for reverse engineering. nuvio_watch opens the configured seed-watch ` +
          `deeplink (NUVIO_SEED_WATCH_URL env or url arg); it never guesses a stream/addon URL.`,
      },
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'resources/list') return send({ jsonrpc: '2.0', id, result: { resources: [] } });
  if (method === 'prompts/list') return send({ jsonrpc: '2.0', id, result: { prompts: [] } });
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments ?? {};
    const handler = HANDLERS[name];
    if (!handler) {
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `error: unknown tool: ${name}` }], isError: true } });
    }
    try {
      const value = await handler(args);
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] } });
    } catch (err) {
      if (err?.isToolError) {
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `error: ${err.message}` }], isError: true } });
      }
      return rpcError(id, -32603, String(err?.message ?? err));
    }
  }
  if (id !== undefined) rpcError(id, -32601, `method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return rpcError(null, -32700, 'parse error'); }
  handle(msg).catch((err) => { if (msg?.id !== undefined) rpcError(msg.id, -32603, String(err?.message ?? err)); });
});
