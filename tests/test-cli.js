'use strict';
// The RobloxStudioBridge control script and the hidden start-at-login launcher, on a private port and temp folders.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const PORT = 38794;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'robloxstudio-bridge-cli-'));
const appdata = path.join(tmp, 'appdata');
const legacy = path.join(tmp, 'legacy'); // stands in for an old %USERPROFILE%\ClaudeBridge (never the real one)
const env = { ...process.env, ROBLOXSTUDIO_BRIDGE_PORT: String(PORT), ROBLOXSTUDIO_BRIDGE_HOME: tmp, ROBLOXSTUDIO_BRIDGE_LEGACY_HOME: legacy, APPDATA: appdata, FIGMA_API_URL: 'http://127.0.0.1:9/v1' };
delete env.CLAUDE_BRIDGE_PORT;
delete env.CLAUDE_BRIDGE_HOME;
const CLI = path.join(__dirname, '..', 'bridge', 'cli.js');
const VBS = path.join(__dirname, '..', 'bridge', 'start-hidden.vbs');
const LNK = path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Roblox Studio Bridge.lnk');
const config = () => JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));

function cli(args, input) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', input, timeout: 30000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function status() {
  return new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/status', timeout: 2000 }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', () => resolve(null));
  });
}

function shortcut(file) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:F); "$($s.TargetPath)|$($s.Arguments)|$($s.WindowStyle)"'], { env: { ...process.env, F: file }, encoding: 'utf8' });
  return r.stdout.trim();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let r = cli(['status']);
  assert.ok(/NOT running/.test(r.out), r.out);
  assert.ok(/Starts with Windows:\s+no/.test(r.out), r.out);

  r = cli(['start']);
  assert.strictEqual(r.code, 0, r.out);
  let s = await status();
  assert.ok(s && s.port === PORT, 'hub started on the private port');
  assert.strictEqual(s.background.blender.mode, 'on_demand');
  r = cli(['status']);
  assert.ok(new RegExp(`running on port ${PORT}`).test(r.out) && /◐ Blender\s+ready\s+closed to save resources/.test(r.out), r.out);
  console.log('status / start OK');

  r = cli(['blender', 'off']);
  assert.strictEqual(config().blender.background, 'off');
  s = await status();
  assert.strictEqual(s.background.blender.mode, 'off', 'hub sees the new setting without a restart');
  cli(['blender', 'idle', '5']);
  assert.strictEqual(config().blender.idle_minutes, 5);
  r = cli(['blender', 'idle', 'soon']);
  assert.strictEqual(r.code, 1);
  cli(['blender', 'on']);
  assert.strictEqual(config().blender.background, 'on_demand');
  r = cli(['blender', 'path', path.join(tmp, 'nope.exe')]);
  assert.strictEqual(r.code, 1);
  console.log('blender settings OK');

  r = cli(['figma-token'], 'figd_fake_token_for_test\n');
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(/Saved/.test(r.out) && !r.out.includes('figd_fake_token_for_test'), 'token saved and never printed');
  assert.strictEqual(config().figma.token, 'figd_fake_token_for_test');
  r = cli(['status']);
  assert.ok(/Figma links:\s+ready/.test(r.out), r.out);
  cli(['figma-token', 'clear']);
  assert.strictEqual(config().figma.token, '');
  console.log('figma-token OK');

  r = cli(['autostart', 'on']);
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(fs.existsSync(LNK), 'startup shortcut created');
  const sc = shortcut(LNK);
  assert.ok(/wscript\.exe\|/i.test(sc) && sc.includes('start-hidden.vbs') && sc.includes(process.execPath), sc);
  r = cli(['status']);
  assert.ok(/Starts with Windows:\s+yes/.test(r.out), r.out);
  cli(['autostart', 'off']);
  assert.ok(!fs.existsSync(LNK), 'startup shortcut removed');
  console.log('autostart on/off OK');

  // the control endpoint answers right away (stop must not need the kill fallback)
  const t0 = Date.now();
  r = cli(['blender', 'stop']);
  assert.ok(/No hidden Blender was running/.test(r.out) && Date.now() - t0 < 2500, r.out);
  r = cli(['stop']);
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(await status(), null, 'hub stopped');
  console.log('stop OK');

  // the login launcher: wscript + start-hidden.vbs starts the hub with no window
  const rootLog = path.join(__dirname, '..', 'bridge.log');
  const hadLog = fs.existsSync(rootLog);
  spawnSync(path.join(process.env.SystemRoot, 'System32', 'wscript.exe'), [VBS, process.execPath], { env });
  let up = null;
  for (let i = 0; i < 40 && !up; i++) {
    await sleep(150);
    up = await status();
  }
  assert.ok(up, 'start-hidden.vbs started the hub');
  cli(['stop']);
  if (!hadLog) fs.rmSync(rootLog, { force: true });
  console.log('hidden login launcher OK');

  r = cli(['hub-setup']);
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(tmp, 'config.json')) && fs.existsSync(LNK) && (await status()), 'setup: settings, autostart and a running hub');
  cli(['stop']);
  cli(['autostart', 'off']);
  console.log('setup OK');

  // setup moves an old "Claude Bridge" install over: its settings, the hidden Blender's scene, the old login shortcut
  const fresh = path.join(tmp, 'fresh');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), JSON.stringify({ blender: { idle_minutes: 7 } }));
  fs.writeFileSync(path.join(legacy, 'blender-workspace.blend'), 'BLENDER-fake-scene');
  const oldLnk = path.join(path.dirname(LNK), 'Claude Bridge.lnk');
  fs.writeFileSync(oldLnk, 'old shortcut');
  env.ROBLOXSTUDIO_BRIDGE_HOME = fresh;
  r = cli(['hub-setup']);
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(fresh, 'config.json'), 'utf8')).blender.idle_minutes, 7, 'old settings kept');
  assert.strictEqual(fs.readFileSync(path.join(fresh, 'blender-workspace.blend'), 'utf8'), 'BLENDER-fake-scene', 'old Blender scene kept');
  assert.ok(!fs.existsSync(oldLnk) && fs.existsSync(LNK), 'old login shortcut replaced by the new one');
  r = cli(['hub-setup']);
  assert.ok(!/Moved over/.test(r.out), 'moving over happens once: ' + r.out);
  cli(['stop']);
  cli(['autostart', 'off']);
  env.ROBLOXSTUDIO_BRIDGE_HOME = tmp;
  console.log('moving over from Claude Bridge OK');

  // MCP registration in Claude Code and Codex: replaces the old claude-bridge entry, keeps everything else
  // a fake home: the registration looks for every AI tool, and must never touch the real ones while testing
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const claudeDir = path.join(tmp, 'claude');
  const codexDir = path.join(tmp, 'codex');
  fs.mkdirSync(claudeDir);
  fs.mkdirSync(codexDir);
  const claudeJson = path.join(claudeDir, '.claude.json');
  const codexToml = path.join(codexDir, 'config.toml');
  fs.writeFileSync(claudeJson, JSON.stringify({ numStartups: 3, mcpServers: { 'claude-bridge': { command: 'old' }, Roblox_Studio: { command: 'cmd.exe' } }, projects: { 'C:/x': { mcpServers: { 'claude-bridge': { command: 'old' }, keep: { command: 'k' } } } } }));
  const toml = ['model = "gpt"', '', '[mcp_servers.node_repl]', 'args = []', "command = 'x'", '', '[mcp_servers.node_repl.env]', 'A = "1"', '', '[mcp_servers.claude-bridge]', "command = 'C:\\old\\node.exe'", "args = ['C:\\old\\mcp-server.js']", '', '[mcp_servers.claude-bridge.env]', 'X = "1"', '', '[mcp_servers.Roblox_Studio]', 'args = ["/c", "cd /d %LOCALAPPDATA%\\\\Roblox && .\\\\mcp.bat"]', 'command = "cmd.exe"', ''].join('\r\n');
  fs.writeFileSync(codexToml, toml);
  const reg = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bridge', 'register-mcp.js'), ...a], { env: { ...env, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir, USERPROFILE: fakeHome, HOME: fakeHome, LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(fakeHome, '.config') }, encoding: 'utf8' });
  let rr = reg();
  assert.strictEqual(rr.status, 0, rr.stderr);
  assert.ok(/Claude Code/.test(rr.stdout) && /Codex/.test(rr.stdout), rr.stdout);
  rr = reg(); // twice: still exactly one entry
  const cj = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
  assert.deepStrictEqual(Object.keys(cj.mcpServers).sort(), ['RobloxStudioBridge', 'Roblox_Studio']);
  assert.ok(cj.mcpServers.RobloxStudioBridge.args[0].endsWith('mcp-server.js') && cj.numStartups === 3);
  assert.deepStrictEqual(Object.keys(cj.projects['C:/x'].mcpServers), ['keep'], 'old per-folder entry removed');
  const ct = fs.readFileSync(codexToml, 'utf8');
  assert.ok(!/claude-bridge|C:\\old/.test(ct), ct);
  assert.strictEqual(ct.match(/\[mcp_servers\.RobloxStudioBridge\]/g).length, 1, ct);
  assert.ok(ct.includes('[mcp_servers.node_repl.env]') && ct.includes('A = "1"') && ct.includes('cd /d %LOCALAPPDATA%\\\\Roblox') && ct.startsWith('model = "gpt"'), ct);
  assert.ok(ct.includes("args = ['" + path.join(__dirname, '..', 'bridge', 'mcp-server.js') + "']"), ct);
  rr = reg('--remove');
  assert.ok(!/RobloxStudioBridge/.test(fs.readFileSync(codexToml, 'utf8')) && !JSON.parse(fs.readFileSync(claudeJson, 'utf8')).mcpServers.RobloxStudioBridge, 'removed from both');
  console.log('MCP registration in Claude Code + Codex OK');
  console.log('ALL CONTROL SCRIPT TESTS PASSED');
}

main().catch((e) => {
  console.error('FAILED:', e && e.stack ? e.stack : e);
  cli(['stop']);
  process.exit(1);
});
