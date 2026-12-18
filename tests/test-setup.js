'use strict';
// Offline tests for the setup: AI tool detection and MCP registration, the Figma plugin list, downloads with checksum
// checks, the Blender release lookup and install, and problem reports. Everything runs in temporary folders: the real
// home folder, AppData and the AI tools' settings are never touched.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-setup-test-'));
const HOME = path.join(TMP, 'home');
const APPDATA = path.join(HOME, 'AppData', 'Roaming');
const LOCAL = path.join(HOME, 'AppData', 'Local');
fs.mkdirSync(APPDATA, { recursive: true });
fs.mkdirSync(LOCAL, { recursive: true });
process.env.ROBLOXSTUDIO_BRIDGE_HOME = path.join(TMP, 'bridge-home');
process.env.APPDATA = APPDATA;
process.env.LOCALAPPDATA = LOCAL;

const write = (p, text) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
};
const read = (p) => fs.readFileSync(p, 'utf8');
const readJson = (p) => JSON.parse(read(p));

function testHarnesses() {
  const h = require('../bridge/harnesses');
  const env = { home: HOME, appData: APPDATA, localAppData: LOCAL, claudeConfigDir: undefined, codexHome: undefined, xdgConfig: path.join(HOME, '.config'), pathDirs: [] };
  const server = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Users\\someone\\RobloxStudioBridge\\bridge\\mcp-server.js'] };

  // nothing installed: nothing found, nothing written
  let res = h.register({ server, env });
  assert.ok(res.every((r) => !r.found), JSON.stringify(res.filter((r) => r.found)));
  assert.ok(!fs.existsSync(path.join(HOME, '.claude.json')));

  // a computer with many tools
  write(path.join(HOME, '.claude.json'), { numStartups: 4, mcpServers: { other: { command: 'x' }, 'claude-bridge': { command: 'old' } }, projects: { 'C:/p': { mcpServers: { RobloxStudioBridge: { command: 'old' }, keep: {} } } } });
  write(path.join(HOME, '.codex', 'config.toml'), ['model = "x"', '', '[mcp_servers.other]', "command = 'o'", '', '[mcp_servers.RobloxStudioBridge]', "command = 'C:\\old\\node.exe'", 'args = [', "  'C:\\old\\mcp-server.js',", ']', 'enabled = true', '', '[mcp_servers.RobloxStudioBridge.env]', 'KEEP = "1"', ''].join('\r\n'));
  write(path.join(HOME, '.cursor', 'mcp.json'), { mcpServers: { other: { command: 'c' } } });
  write(path.join(APPDATA, 'Code', 'User', 'settings.json'), {});
  write(path.join(APPDATA, 'Code', 'User', 'mcp.json'), '{\n  // my servers\n  "servers": {}\n}\n');
  write(path.join(HOME, '.gemini', 'settings.json'), { theme: 'dark', mcpServers: { RobloxStudioBridge: { command: 'old', timeout: 1234 } } });
  write(path.join(HOME, '.config', 'opencode', 'opencode.json'), { $schema: 'https://opencode.ai/config.json', mcp: { other: { type: 'local', command: ['o'], enabled: true } } });
  fs.mkdirSync(path.join(HOME, '.continue'), { recursive: true });
  fs.mkdirSync(path.join(HOME, '.copilot'), { recursive: true });
  fs.mkdirSync(path.join(APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev'), { recursive: true });
  fs.mkdirSync(path.join(APPDATA, 'Cursor', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline'), { recursive: true });
  const claudeData = path.join(LOCAL, 'Claude-Data', 'claude_test123');
  write(path.join(claudeData, 'claude_desktop_config.json'), { preferences: { a: 1 } });
  write(path.join(APPDATA, 'Claude', '.user-data-left.claude_test123'), '{}');

  const dry = h.register({ server, env, dryRun: true });
  assert.ok(dry.find((r) => r.id === 'cursor').status === 'added' && !readJson(path.join(HOME, '.cursor', 'mcp.json')).mcpServers.RobloxStudioBridge, 'dry run writes nothing');

  res = h.register({ server, env });
  const by = (id) => res.find((r) => r.id === id);
  for (const id of ['claude-code', 'codex', 'cursor', 'gemini', 'opencode', 'continue', 'copilot-cli', 'cline', 'roo-cursor', 'claude-desktop']) assert.ok(by(id) && by(id).found, `${id} found`);
  assert.strictEqual(by('vscode').status, 'manual', 'VS Code file with comments is not rewritten');
  assert.ok(/"servers"/.test(by('vscode').snippet) && read(path.join(APPDATA, 'Code', 'User', 'mcp.json')).includes('// my servers'));

  const cj = readJson(path.join(HOME, '.claude.json'));
  assert.deepStrictEqual(Object.keys(cj.mcpServers).sort(), ['RobloxStudioBridge', 'other']);
  assert.deepStrictEqual(cj.mcpServers.RobloxStudioBridge, { type: 'stdio', command: server.command, args: server.args, env: {} });
  assert.deepStrictEqual(Object.keys(cj.projects['C:/p'].mcpServers), ['keep']);
  assert.strictEqual(cj.numStartups, 4);
  assert.ok(fs.existsSync(path.join(HOME, '.claude.json.bak-robloxstudio-bridge')), 'backup kept');

  const toml = read(path.join(HOME, '.codex', 'config.toml'));
  assert.strictEqual(toml.match(/\[mcp_servers\.RobloxStudioBridge\]/g).length, 1, toml);
  assert.ok(toml.includes("command = 'C:\\Program Files\\nodejs\\node.exe'") && !toml.includes('C:\\old'), toml);
  assert.ok(toml.includes('enabled = true') && toml.includes('[mcp_servers.RobloxStudioBridge.env]') && toml.includes('KEEP = "1"') && toml.includes('tool_timeout_sec = 300'), toml);
  assert.ok(toml.includes('\r\n') && toml.startsWith('model = "x"'), 'line endings and other settings kept');
  assert.strictEqual(by('codex').status, 'updated');

  assert.deepStrictEqual(readJson(path.join(HOME, '.cursor', 'mcp.json')).mcpServers.RobloxStudioBridge, { command: server.command, args: server.args });
  const gem = readJson(path.join(HOME, '.gemini', 'settings.json'));
  assert.strictEqual(gem.theme, 'dark');
  assert.strictEqual(gem.mcpServers.RobloxStudioBridge.timeout, 1234, "the user's own timeout wins");
  const oc = readJson(path.join(HOME, '.config', 'opencode', 'opencode.json'));
  assert.deepStrictEqual(oc.mcp.RobloxStudioBridge, { type: 'local', command: [server.command, ...server.args], enabled: true });
  assert.ok(oc.mcp.other && oc.$schema);
  const cp = readJson(path.join(HOME, '.copilot', 'mcp-config.json')).mcpServers.RobloxStudioBridge;
  assert.ok(cp.type === 'local' && cp.tools[0] === '*');
  const cont = read(path.join(HOME, '.continue', 'mcpServers', 'RobloxStudioBridge.yaml'));
  assert.ok(cont.includes('command: "C:\\\\Program Files\\\\nodejs\\\\node.exe"') && cont.includes('schema: v1'), cont);
  assert.ok(readJson(path.join(APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json')).mcpServers.RobloxStudioBridge.disabled === false);
  assert.ok(fs.existsSync(path.join(APPDATA, 'Cursor', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json')));
  const cd = readJson(path.join(claudeData, 'claude_desktop_config.json'));
  assert.ok(cd.preferences.a === 1 && cd.mcpServers.RobloxStudioBridge.command === server.command, 'Claude Desktop: the newer Claude-Data folder');
  assert.ok(!fs.existsSync(path.join(APPDATA, 'Claude', 'claude_desktop_config.json')), 'not the old folder the app moved away from');

  // twice: nothing changes
  const again = h.register({ server, env });
  assert.ok(again.filter((r) => r.found && r.status !== 'manual').every((r) => r.status === 'already'), JSON.stringify(again.filter((r) => r.found && r.status !== 'already')));
  // a new install path: updated in place
  const moved = { command: server.command, args: ['D:\\elsewhere\\mcp-server.js'] };
  assert.strictEqual(h.register({ server: moved, env }).find((r) => r.id === 'cursor').status, 'updated');
  // remove: our entries go, the rest stays
  const rm = h.register({ server, env, remove: true });
  assert.ok(rm.filter((r) => r.found && r.status !== 'manual').every((r) => r.status === 'removed'), JSON.stringify(rm.filter((r) => r.found)));
  assert.ok(!/RobloxStudioBridge\]/.test(read(path.join(HOME, '.codex', 'config.toml'))) && read(path.join(HOME, '.codex', 'config.toml')).includes('[mcp_servers.other]'));
  assert.ok(!readJson(path.join(HOME, '.cursor', 'mcp.json')).mcpServers.RobloxStudioBridge && readJson(path.join(HOME, '.cursor', 'mcp.json')).mcpServers.other);
  assert.ok(!fs.existsSync(path.join(HOME, '.continue', 'mcpServers', 'RobloxStudioBridge.yaml')));
  // broken JSON is left alone
  write(path.join(HOME, '.cursor', 'mcp.json'), '{ "mcpServers": ');
  assert.strictEqual(h.register({ server, env }).find((r) => r.id === 'cursor').status, 'manual');
  assert.strictEqual(read(path.join(HOME, '.cursor', 'mcp.json')), '{ "mcpServers": ');
  console.log('AI tool detection and MCP registration OK');
}

function testFigmaPlugin() {
  const fp = require('../bridge/figma-plugin');
  const root = path.join(TMP, 'RobloxStudioBridge');
  const manifest = path.join(root, 'figma', 'manifest.json');
  write(manifest, { name: 'Roblox Studio Bridge', id: 'robloxstudio-bridge-roblox-blender', api: '1.0.0', main: 'code.js', ui: 'ui.html' });
  const settings = path.join(APPDATA, 'Figma', 'settings.json');
  const other = { id: 7, manifestPath: 'C:\\x\\other\\manifest.json', lastKnownName: 'Other', lastKnownPluginId: 'other', fileMetadata: { type: 'manifest', codeFileId: 8, uiFileIds: [] } };
  write(settings, {
    zoomStop: 100,
    localFileExtensions: [
      { id: 2, manifestPath: 'C:\\Users\\u\\ClaudeBridge\\figma\\code.js', fileMetadata: { type: 'code', manifestFileId: 1 } }, // left over from a removed copy
      other,
      { id: 8, manifestPath: 'C:\\x\\other\\code.js', fileMetadata: { type: 'code', manifestFileId: 7 } },
      { id: 4, manifestPath: 'C:\\old\\RobloxStudioBridge\\figma\\manifest.json', lastKnownName: 'Roblox Studio Bridge', lastKnownPluginId: 'robloxstudio-bridge-roblox-blender', fileMetadata: { type: 'manifest', codeFileId: 5, uiFileIds: [6] } },
      { id: 5, manifestPath: 'C:\\old\\RobloxStudioBridge\\figma\\code.js', fileMetadata: { type: 'code', manifestFileId: 4 } },
      { id: 6, manifestPath: 'C:\\old\\RobloxStudioBridge\\figma\\ui.html', fileMetadata: { type: 'ui', manifestFileId: 4 } },
    ],
  });
  const closed = () => false;
  assert.strictEqual(fp.state({ manifestPath: manifest, appData: APPDATA }).registered, false);
  assert.strictEqual(fp.register({ manifestPath: manifest, appData: APPDATA, isRunning: () => true }).status, 'figma-open', 'never while Figma is open');
  const r = fp.register({ manifestPath: manifest, appData: APPDATA, isRunning: closed });
  assert.strictEqual(r.status, 'updated');
  const cfg = readJson(settings);
  assert.strictEqual(cfg.zoomStop, 100);
  const list = cfg.localFileExtensions;
  assert.ok(!list.some((e) => /ClaudeBridge|C:\\old/.test(e.manifestPath)), 'old copies and leftovers removed');
  assert.ok(list.some((e) => e.id === 7) && list.some((e) => e.id === 8), "other plugins kept");
  const m = list.find((e) => e.fileMetadata.type === 'manifest' && e.manifestPath === manifest);
  assert.ok(m && m.lastKnownPluginId === 'robloxstudio-bridge-roblox-blender');
  const code = list.find((e) => e.id === m.fileMetadata.codeFileId);
  const ui = list.find((e) => e.id === m.fileMetadata.uiFileIds[0]);
  assert.ok(code.manifestPath === path.join(root, 'figma', 'code.js') && code.fileMetadata.manifestFileId === m.id);
  assert.ok(ui.manifestPath === path.join(root, 'figma', 'ui.html') && ui.fileMetadata.type === 'ui');
  assert.strictEqual(new Set(list.map((e) => e.id)).size, list.length, 'ids unique');
  assert.ok(fp.state({ manifestPath: manifest, appData: APPDATA }).registered);
  assert.strictEqual(fp.register({ manifestPath: manifest, appData: APPDATA, isRunning: () => true }).status, 'already', 'already there: fine even with Figma open');
  assert.strictEqual(fp.register({ manifestPath: manifest, appData: APPDATA, remove: true, isRunning: closed }).status, 'removed');
  assert.ok(readJson(settings).localFileExtensions.every((e) => !String(e.manifestPath).startsWith(root)));
  // Figma never started yet: no settings file
  fs.rmSync(settings);
  assert.strictEqual(fp.register({ manifestPath: manifest, appData: APPDATA, isRunning: closed }).status, 'added');
  assert.strictEqual(readJson(settings).localFileExtensions.length, 3);
  console.log('Figma plugin list OK');
}

function serve(routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const r = routes[req.url];
      if (!r) {
        res.writeHead(404);
        return res.end('nope');
      }
      if (r.redirect) {
        res.writeHead(302, { Location: r.redirect });
        return res.end();
      }
      res.writeHead(200, { 'Content-Length': Buffer.byteLength(r.body) });
      res.end(r.body);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function testDownloads() {
  const { download } = require('../bridge/download');
  const body = crypto.randomBytes(300000);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const server = await serve({ '/file.bin': { body }, '/moved': { redirect: '/file.bin' } });
  const base = `http://127.0.0.1:${server.address().port}`;
  const dest = path.join(TMP, 'dl', 'file.bin');
  let calls = 0;
  const r = await download(`${base}/moved`, dest, { sha256: sha, onProgress: () => calls++ });
  assert.ok(r.bytes === body.length && fs.readFileSync(dest).equals(body) && calls > 0, 'redirect followed, file saved, progress reported');
  await assert.rejects(download(`${base}/file.bin`, path.join(TMP, 'dl', 'bad.bin'), { sha256: 'a'.repeat(64), retries: 0 }), /checksum/);
  assert.ok(!fs.existsSync(path.join(TMP, 'dl', 'bad.bin')) && !fs.existsSync(path.join(TMP, 'dl', 'bad.bin.part')), 'a bad download is deleted');
  const t0 = Date.now();
  await assert.rejects(download(`${base}/missing`, path.join(TMP, 'dl', 'x'), { retries: 3 }), /404/);
  assert.ok(Date.now() - t0 < 1500, 'a 404 is not retried');
  server.close();
  console.log('downloads with checksums OK');
}

async function testBlender() {
  // a fake download.blender.org with a fake Blender zip (tar.exe makes zip files on Windows 10 and newer)
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (process.platform !== 'win32' || !fs.existsSync(tar)) return console.log('Blender install test skipped (needs Windows tar.exe)');
  const src = path.join(TMP, 'zipsrc');
  write(path.join(src, 'blender-9.9.2-windows-x64', 'blender.exe'), 'fake blender');
  write(path.join(src, 'blender-9.9.2-windows-x64', '9.9', 'readme.txt'), 'x');
  const zipFile = path.join(TMP, 'blender-9.9.2-windows-x64.zip');
  const z = spawnSync(tar, ['-a', '-cf', zipFile, '-C', src, 'blender-9.9.2-windows-x64'], { encoding: 'utf8' });
  assert.strictEqual(z.status, 0, z.stderr);
  const zip = fs.readFileSync(zipFile);
  const sha = crypto.createHash('sha256').update(zip).digest('hex');
  const server = await serve({
    '/release/': { body: '<a href="Blender9.8/">Blender9.8/</a> <a href="Blender9.9/">Blender9.9/</a> <a href="Blender10.0/">Blender10.0/</a>' },
    '/release/Blender10.0/': { body: '<a href="blender-10.0.0-linux-x64.tar.xz">only linux</a>' },
    '/release/Blender9.9/': { body: '<a href="blender-9.9.1-windows-x64.zip">a</a><a href="blender-9.9.2-windows-x64.zip">b</a><a href="blender-9.9.2-windows-arm64.zip">c</a><a href="blender-9.9.2.sha256">s</a>' },
    '/release/Blender9.9/blender-9.9.2.sha256': { body: `${'b'.repeat(64)}  blender-9.9.2-windows-arm64.zip\n${sha}  blender-9.9.2-windows-x64.zip\n` },
    '/release/Blender9.9/blender-9.9.2-windows-x64.zip': { body: zip },
  });
  process.env.RSB_BLENDER_RELEASES = `http://127.0.0.1:${server.address().port}/release/`;
  delete require.cache[require.resolve('../bridge/apps')];
  const apps = require('../bridge/apps');
  if (apps.isArm64()) {
    server.close();
    return console.log('Blender install test skipped (ARM64 PC)');
  }
  const rel = await apps.latestBlender();
  assert.deepStrictEqual([rel.version, rel.sha256, rel.folder], ['9.9.2', sha, 'Blender 9.9'], JSON.stringify(rel));
  const b = await apps.installBlender({ release: rel });
  const exe = path.join(LOCAL, 'Programs', 'Blender Foundation', 'Blender 9.9', 'blender.exe');
  assert.strictEqual(b.exe, exe);
  assert.strictEqual(read(exe), 'fake blender');
  assert.ok(fs.existsSync(path.join(path.dirname(exe), '9.9', 'readme.txt')));
  assert.ok(fs.existsSync(path.join(APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Blender 9.9.lnk')), 'Start menu shortcut');
  const found = apps.detectBlender('');
  assert.ok(found && found.exe === exe && found.version === '9.9' && !found.tooOld, JSON.stringify(found));
  // the add-on state is read from Blender's own folder for that version
  assert.strictEqual(apps.addonState(found).status, 'missing');
  server.close();
  console.log('Blender release lookup and install OK');
}

function testStudioPlugin() {
  const apps = require('../bridge/apps');
  const dir = path.join(LOCAL, 'Roblox', 'Plugins');
  write(path.join(dir, 'ClaudeBridge.lua'), 'old');
  let r = apps.installStudioPlugin();
  assert.ok(r.status === 'added' && r.removedOld && !fs.existsSync(path.join(dir, 'ClaudeBridge.lua')));
  assert.strictEqual(apps.installStudioPlugin().status, 'already');
  fs.writeFileSync(path.join(dir, 'RobloxStudioBridge.lua'), 'changed');
  assert.strictEqual(apps.installStudioPlugin({ dryRun: true }).status, 'updated');
  assert.strictEqual(read(path.join(dir, 'RobloxStudioBridge.lua')), 'changed', 'dry run writes nothing');
  assert.strictEqual(apps.installStudioPlugin({ remove: true }).status, 'removed');
  assert.strictEqual(apps.findStudio(), null);
  write(path.join(LOCAL, 'Roblox', 'Versions', 'version-abc', 'RobloxStudioBeta.exe'), 'x');
  assert.strictEqual(apps.findStudio().version, 'version-abc');
  console.log('Roblox Studio plugin install OK');
}

function testReports() {
  const report = require('../bridge/report');
  const home = os.homedir();
  const user = os.userInfo().username;
  const s = report.scrub(
    `at ${home}\\RobloxStudioBridge\\x.js ${home.replace(/\\/g, '/')}/y token: figd_abcdefghijklmnopqrst "password":"hunter2" mail me@example.com ` +
      `Bearer abcdefghijklmnopqrstuvwxyz gho_123456789012345678901234567890 roblox-client-SomePlayer1 connected; user ${user}`
  );
  assert.ok(!s.includes(home) && !s.includes(home.replace(/\\/g, '/')), s);
  assert.ok(s.includes('~\\RobloxStudioBridge\\x.js'), s);
  for (const secret of ['figd_', 'hunter2', 'me@example.com', 'abcdefghijklmnopqrstuvwxyz', 'gho_', 'SomePlayer1']) assert.ok(!s.includes(secret), `${secret} hidden: ${s}`);
  if (user.length >= 3) assert.ok(!new RegExp(`\\b${user}\\b`, 'i').test(s), s);
  const e = report.recordError({ source: 'test', where: 'x', message: `failed in ${home}\\a`, stack: 'Error: x\n    at f (a.js:1:1)' });
  assert.ok(e.message.includes('~\\a'));
  assert.strictEqual(report.recentErrors().length, 1);
  const text = report.buildReport({ title: 'Test problem', problem: new Error('boom'), checks: [{ title: 'Blender', status: 'fail', detail: 'add-on | broken' }] });
  assert.ok(/# Test problem/.test(text) && /boom/.test(text) && /FAILED \| Blender \| add-on \/ broken/.test(text) && /Recent errors/.test(text), text);
  const file = report.saveReport(text, 'problem');
  assert.ok(file.startsWith(report.REPORTS_DIR) && read(file) === text);
  const link = report.issueLink(`Problem in ${home}`);
  assert.ok(link.startsWith('https://github.com/') && link.includes('/issues/new?') && !link.includes(encodeURIComponent(home)), link);
  console.log('problem reports OK');
}

function testArgs() {
  const { parseArgs } = require('../bridge/setup');
  const o = parseArgs(['--yes', '--skip', 'blender,figma', '/check', '--no-autostart', 'it', 'broke']);
  assert.ok(o.yes && o.dryRun && o.skip.has('blender') && o.skip.has('figma') && o.skip.has('autostart') && o.problem === 'it broke');
  assert.ok(parseArgs(['--skip=ai']).skip.has('ai') && parseArgs(['--no-apps']).skip.has('install-blender'));
  console.log('setup options OK');
}

(async () => {
  try {
    testHarnesses();
    testFigmaPlugin();
    await testDownloads();
    await testBlender();
    testStudioPlugin();
    testReports();
    testArgs();
    console.log('ALL SETUP TESTS PASSED');
  } catch (e) {
    console.error('FAILED:', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
})();
