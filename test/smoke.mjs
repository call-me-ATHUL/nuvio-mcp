#!/usr/bin/env node
// Smoke test: spawn server.mjs against a FAKE adb (no phone needed).
// Asserts: initialize, tools/list completeness, device/app parsing, UI dump
// parsing + bounds-center math, tap-by-text argv, deeplink allow/deny,
// input_text + adb_shell guards, nuvio_watch env/arg behavior, screenshot, apk pull.
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const here = path.dirname(new URL(import.meta.url).pathname);
const project = path.resolve(here, '..');
const server = path.join(project, 'server.mjs');

const FAKE_ADB = `#!/usr/bin/env node
const fs = require('node:fs');
let args = process.argv.slice(2);
if (args[0] === '-s') args = args.slice(2);
const log = process.env.FAKE_ADB_LOG;
if (log) fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const cmd = args.join(' ');
if (args[0] === 'devices') {
  if (process.env.FAKE_NO_DEVICE === '1') console.log('List of devices attached\\n');
  else console.log('List of devices attached\\nZTFAKE123 device usb:1-2 product:bogota model:moto_g56_5G device:bogota transport_id:1\\n');
} else if (args[0] === 'exec-out') {
  process.stdout.write(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2,3]));
} else if (args[0] === 'pull') {
  fs.writeFileSync(args[2], 'fake-apk-' + args[1].split('/').pop());
  console.log('pulled');
} else if (args[0] === 'logcat') {
  console.log('01-01 00:00:00.000  100  200 I nuvio: hello from app\\n01-01 00:00:00.001  100  200 E AndroidRuntime: boom\\n01-01 00:00:00.002  999  999 I other: noise');
} else if (args[0] === 'shell') {
  const c = args.slice(1).join(' ');
  if (c.startsWith('getprop ro.product.model')) console.log('moto g56 5G');
  else if (c.startsWith('getprop ro.build.version.release')) console.log('16');
  else if (c.startsWith('getprop ro.build.version.sdk')) console.log('36');
  else if (c.startsWith('getprop ro.product.device')) console.log('bogota');
  else if (c.startsWith('wm size')) console.log('Physical size: 1080x2400');
  else if (c.startsWith('wm density')) console.log('Physical density: 390');
  else if (c.startsWith('pm path')) console.log('package:/data/app/~~x/com.nuvio.app-yy==/base.apk\\npackage:/data/app/~~x/com.nuvio.app-yy==/split_config.arm64_v8a.apk');
  else if (c.startsWith('dumpsys package')) console.log([
    'codePath=/data/app/~~x/com.nuvio.app-yy==',
    'versionCode=160 minSdk=32 targetSdk=36',
    'versionName=1.0.1',
    'installer=com.android.vending',
    'dataDir=/data/user/0/com.nuvio.app',
    'firstInstallTime=2026-12-20 00:59:00',
    'lastUpdateTime=2026-12-20 00:59:00',
    'flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA LARGE_HEAP ]',
    'Scheme: "stremio"',
    'Scheme: "nuvio"',
    'Scheme: "https"',
  ].join('\\n'));
  else if (c.includes('dumpsys activity')) console.log('topResumedActivity=ActivityRecord{1 u0 com.nuvio.app/.launcher.AppIconDefault t1}');
  else if (c.startsWith('uiautomator dump')) console.log('UI hierchary dumped');
  else if (c.startsWith('cat /sdcard')) console.log('<?xml version=\\"1.0\\" encoding=\\"UTF-8\\"?><hierarchy><node index=\\"0\\" text=\\"\\" resource-id=\\"\\" class=\\"android.widget.FrameLayout\\" bounds=\\"[0,0][1080,2400]\\" clickable=\\"false\\" enabled=\\"true\\"/><node index=\\"1\\" text=\\"Search\\" resource-id=\\"com.nuvio.app:id/search\\" class=\\"android.widget.TextView\\" bounds=\\"[100,200][300,400]\\" clickable=\\"true\\" enabled=\\"true\\"/><node index=\\"2\\" text=\\"\\" content-desc=\\"Home\\" resource-id=\\"\\" class=\\"android.widget.ImageView\\" bounds=\\"[0,0][50,50]\\" clickable=\\"true\\" enabled=\\"true\\"/></hierarchy>');
  else if (c.startsWith('am start')) console.log('Starting: Intent { act=VIEW }');
  else console.log('');
} else console.log('');
`;

async function makeFake() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nuvio-fake-'));
  const fake = path.join(dir, 'adb');
  await fs.writeFile(fake, FAKE_ADB, { mode: 0o755 });
  return { fake, log: path.join(dir, 'argv.log') };
}

function startServer(env) {
  const child = spawn('node', [server], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  let nextId = 1;
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = nextId++;
    pending.set(id, res);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => rej(new Error(`timeout ${method}`)), 15000);
  });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? '';
    return { isError: !!r.result?.isError, text, json: text.startsWith('error:') ? null : JSON.parse(text) };
  };
  return { child, rpc, call, stop: () => child.kill() };
}

const { fake, log } = await makeFake();
const env = { ADB_PATH: fake, FAKE_ADB_LOG: log };
delete env.NUVIO_SEED_WATCH_URL;
const s = startServer(env);
let passed = 0;
const ok = (name) => { passed++; console.log(`ok ${passed} - ${name}`); };

try {
  const init = await s.rpc('initialize', {});
  assert.equal(init.result.serverInfo.name, 'nuvio-mcp'); ok('initialize');

  const list = await s.rpc('tools/list', {});
  const names = list.result.tools.map((t) => t.name);
  for (const n of ['adb_devices', 'adb_device_info', 'nuvio_app_info', 'nuvio_launch', 'nuvio_stop',
    'nuvio_open_url', 'nuvio_watch', 'adb_input_tap', 'adb_input_swipe', 'adb_keyevent', 'adb_input_text',
    'nuvio_ui_dump', 'nuvio_tap_text', 'adb_screenshot', 'nuvio_logcat', 'nuvio_pull_apk', 'adb_shell']) {
    assert.ok(names.includes(n), `missing tool ${n}`);
  }
  ok(`tools/list (${names.length} tools)`);

  const devs = await s.call('adb_devices', {});
  assert.equal(devs.json.devices[0].serial, 'ZTFAKE123'); ok('adb_devices parse');

  const info = await s.call('adb_device_info', {});
  assert.equal(info.json.model, 'moto g56 5G'); assert.match(info.json.screen, /1080x2400/); ok('adb_device_info');

  const app = await s.call('nuvio_app_info', {});
  assert.equal(app.json.versionName, '1.0.1'); assert.equal(app.json.versionCode, '160');
  assert.deepEqual(app.json.deeplinkSchemes.sort(), ['https', 'nuvio', 'stremio']);
  assert.equal(app.json.splits.length, 2); ok('nuvio_app_info parse');

  const dump = await s.call('nuvio_ui_dump', {});
  assert.equal(dump.json.returned, 2); // empty node filtered
  const search = dump.json.nodes.find((n) => n.text === 'Search');
  assert.deepEqual(search.boundsCenter, { x: 200, y: 300 }); ok('nuvio_ui_dump parse + filter + center math');

  const tap = await s.call('nuvio_tap_text', { needle: 'search' });
  assert.deepEqual(tap.json.at, { x: 200, y: 300 }); ok('nuvio_tap_text');

  const tapMiss = await s.call('nuvio_tap_text', { needle: 'zzz-nope' });
  assert.equal(tapMiss.isError, true); assert.match(tapMiss.text, /Visible:/); ok('nuvio_tap_text miss lists visible');

  const launch = await s.call('nuvio_launch', { waitMs: 0 });
  assert.match(launch.json.launched, /com\.nuvio\.app\/\.launcher\.AppIconDefault/); ok('nuvio_launch');

  const badComp = await s.call('nuvio_launch', { component: 'com.evil/.Main', waitMs: 0 });
  assert.equal(badComp.isError, true); ok('nuvio_launch rejects foreign component');

  const open = await s.call('nuvio_open_url', { url: 'stremio:///movie/tt123' });
  assert.equal(open.json.opened, 'stremio:///movie/tt123'); ok('nuvio_open_url allows stremio://');

  const openBad = await s.call('nuvio_open_url', { url: 'https://evil.example/x' });
  assert.equal(openBad.isError, true); assert.match(openBad.text, /refused/); ok('nuvio_open_url rejects non-nuvio https');

  const watchNone = await s.call('nuvio_watch', {});
  assert.equal(watchNone.isError, true); assert.match(watchNone.text, /NUVIO_SEED_WATCH_URL/); ok('nuvio_watch no config -> actionable error');

  const watchArg = await s.call('nuvio_watch', { url: 'nuvio://auth' });
  assert.equal(watchArg.json.source, 'argument'); ok('nuvio_watch with url arg');

  const txt = await s.call('adb_input_text', { text: 'hello world' });
  assert.equal(txt.json.typed, 'hello world'); ok('adb_input_text');
  const txtBad = await s.call('adb_input_text', { text: 'a; rm -rf /' });
  assert.equal(txtBad.isError, true); ok('adb_input_text rejects metachars');

  const shellBad = await s.call('adb_shell', { command: 'pm clear com.nuvio.app' });
  assert.equal(shellBad.isError, true); assert.match(shellBad.text, /denylist/); ok('adb_shell denylist');

  const shotPath = path.join(project, 'shots', 'smoke-test.png');
  const shot = await s.call('adb_screenshot', { outPath: shotPath });
  assert.equal(shot.json.png, true); assert.ok(shot.json.bytes > 8);
  await fs.unlink(shotPath).catch(() => {}); ok('adb_screenshot png bytes + path guard');

  const shotBad = await s.call('adb_screenshot', { outPath: '/tmp/evil.png' });
  assert.equal(shotBad.isError, true); ok('adb_screenshot rejects out-of-root path');

  const logs = await s.call('nuvio_logcat', {});
  assert.equal(logs.json.matched, 2); ok('nuvio_logcat filter');

  const pull = await s.call('nuvio_pull_apk', {});
  assert.equal(pull.json.files.length, 2);
  assert.match(pull.json.files[0].sha256, /^[0-9a-f]{64}$/);
  await fs.rm(pull.json.dir, { recursive: true, force: true }); ok('nuvio_pull_apk sha256');

  const argvLog = await fs.readFile(log, 'utf8');
  assert.match(argvLog, /input tap 200 300/); ok('fake adb argv log shows tap 200 300');
  assert.match(argvLog, /input text hello%sworld/); ok('fake adb argv log shows %s-encoded text');
} finally {
  s.stop();
}

// No-device: graceful empty list, no crash.
const s2 = startServer({ ADB_PATH: fake, FAKE_ADB_LOG: log, FAKE_NO_DEVICE: '1' });
try {
  const r = await s2.call('adb_devices', {});
  assert.deepEqual(r.json.devices, []); ok('no-device adb_devices -> empty list, no crash');
} finally { s2.stop(); }

console.log(`\nPASS ${passed} checks`);
