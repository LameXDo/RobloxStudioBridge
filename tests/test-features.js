'use strict';
// 1.6.0 parts that need no app: the place check, the update check, the setup check page, icons, and (when Blender is
// installed) the hidden-Blender jobs: many models at once with rigs and animations, icon renders, the rig export.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-features-'));
process.env.ROBLOXSTUDIO_BRIDGE_HOME = HOME;
const PORT = 38795;

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${(e && e.stack) || e}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(method, p, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  // ---------------- place check ----------------
  const pc = require('../bridge/place-check');
  const scan = (scripts, extra = {}) => ({ key: 'place-1', place: 'My Game', place_id: 1, place_version: 10, session: 'S1', scripts, settings: { http_enabled: true, loadstring_enabled: false }, live: { total: 0 }, temp_animations: [], ...extra });
  const A = { path: ['ServerScriptService', 'Main'], class: 'Script', source: 'print(1)' };
  const B = { path: ['ReplicatedStorage', 'Shop'], class: 'ModuleScript', source: 'return {}' };
  const C = { path: ['StarterPlayer', 'StarterPlayerScripts', 'Ui'], class: 'LocalScript', source: 'local x = 1' };

  await test('place check: first check is clean and remembered', () => {
    const r = pc.analyze(scan([A, B, C]), { home: HOME, now: 1000 });
    assert.strictEqual(r.errors, 0);
    assert.ok(r.problems.some((p) => p.code === 'first_check'));
    assert.ok(/Nothing found/.test(r.text));
  });
  await test('place check: same session sees edits, not an older copy', () => {
    const r = pc.analyze(scan([A, { ...B, source: 'return {1}' }]), { home: HOME, now: 2000 });
    assert.strictEqual(r.older, false);
  });
  await test('place check: an older copy (scripts missing, lower version) in a new session', () => {
    const B2 = { ...B, source: 'return {1}' }; // Shop as edited in session S1
    const s2 = pc.analyze(scan([A, B2, C], { session: 'S2', place_version: 12 }), { home: HOME, now: 3000 });
    assert.strictEqual(s2.older, false, s2.text);
    const r = pc.analyze(scan([A], { session: 'S3', place_version: 9 }), { home: HOME, now: 4000 });
    assert.strictEqual(r.older, true);
    const p = r.problems.find((x) => x.code === 'older_copy');
    assert.ok(p && /2 script\(s\) missing/.test(p.text) && /version 9/.test(p.text), p && p.text);
    // still flagged on the next check of that session, until accepted
    const again = pc.analyze(scan([A], { session: 'S3', place_version: 9 }), { home: HOME, now: 4500 });
    assert.ok(again.problems.some((x) => x.code === 'older_copy'));
    const ok = pc.analyze(scan([A], { session: 'S3', place_version: 9 }), { home: HOME, now: 5000, accept: true });
    assert.strictEqual(ok.older, false);
    const later = pc.analyze(scan([A], { session: 'S4', place_version: 9 }), { home: HOME, now: 6000 });
    assert.ok(!later.problems.some((x) => x.code === 'older_copy'), later.text);
  });
  await test('place check: a script back to an older text in a new session', () => {
    const k = { key: 'place-2', place_id: 2 };
    pc.analyze(scan([A], { ...k, session: 'T1' }), { home: HOME, now: 1000 });
    pc.analyze(scan([{ ...A, source: 'print(2)' }], { ...k, session: 'T2' }), { home: HOME, now: 2000 });
    const r = pc.analyze(scan([A], { ...k, session: 'T3' }), { home: HOME, now: 3000 });
    assert.ok(r.problems.some((x) => x.code === 'older_copy' && /back to an older text/.test(x.text)), r.text);
  });
  await test('place check: files on disk vs Studio', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-proj-'));
    fs.mkdirSync(path.join(dir, 'src', 'ServerScriptService'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'ReplicatedStorage'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'ServerScriptService', 'Main.server.luau'), 'print(1)');
    fs.writeFileSync(path.join(dir, 'src', 'ServerScriptService', 'Coins.server.luau'), 'print("coins")');
    fs.writeFileSync(path.join(dir, 'src', 'ReplicatedStorage', 'Shop.luau'), 'return {"new"}');
    const r = pc.analyze(scan([A, B], { key: 'place-3', place_id: 3 }), { home: HOME, folder: path.join(dir, 'src') });
    const miss = r.problems.find((p) => p.code === 'missing_scripts');
    assert.ok(miss && /missing 1 script/.test(miss.text) && /Coins/.test(miss.text), r.text);
    assert.ok(r.problems.some((p) => p.code === 'scripts_differ' && /Shop/.test(p.text)), r.text);
    // the folder is remembered for the next check
    const again = pc.analyze(scan([A, B], { key: 'place-3', place_id: 3 }), { home: HOME });
    assert.ok(again.problems.some((p) => p.code === 'missing_scripts'));
  });
  await test('place check: settings the published game needs', () => {
    const r = pc.analyze(
      scan(
        [
          { ...A, source: 'local img = AssetService:CreateEditableImage({Size = Vector2.new(8,8)})' },
          { ...B, source: 'local H = game:GetService("HttpService") return H:GetAsync("https://example.com")' },
          { ...C, source: 'loadstring("x")()' },
        ],
        { key: 'place-4', place_id: 0, settings: { http_enabled: false, loadstring_enabled: false }, live: { total: 3 }, temp_animations: ['Workspace.Chicken.Animations.Walk'] }
      ),
      { home: HOME }
    );
    const codes = r.problems.map((p) => p.code);
    for (const c of ['not_published', 'mesh_image_apis', 'http_off', 'loadstring_off', 'live_assets', 'temp_animations']) assert.ok(codes.includes(c), `${c} in ${codes}`);
    assert.ok(/Allow Mesh \/ Image APIs/.test(r.text));
    assert.ok(r.errors >= 3);
  });

  // ---------------- update check ----------------
  const up = require('../bridge/update');
  await test('update: version compare', () => {
    assert.strictEqual(up.compare('1.10.0', '1.9.9'), 1);
    assert.strictEqual(up.compare('v1.6.0', '1.6.0'), 0);
    assert.strictEqual(up.compare('1.5.0', '1.6.0'), -1);
    assert.strictEqual(up.compare('1.6', '1.6.0'), 0);
  });
  await test('update: latest release, and main branch when there is no release', async () => {
    const asked = [];
    const r = await up.check({
      slug: 'someone/RobloxStudioBridge',
      fetchJson: async (url) => {
        asked.push(url);
        return { tag_name: 'v9.0.0', html_url: 'https://github.com/someone/RobloxStudioBridge/releases/tag/v9.0.0', body: 'new things' };
      },
    });
    assert.strictEqual(r.available, true);
    assert.strictEqual(r.latest, '9.0.0');
    assert.ok(/archive\/refs\/tags\/v9\.0\.0\.zip$/.test(r.zip));
    assert.ok(asked.every((u) => !/[?&]/.test(u)), 'nothing about the user in the URL');
    const r2 = await up.check({
      slug: 'someone/RobloxStudioBridge',
      fetchJson: async (url) => {
        if (/releases/.test(url)) throw new Error('HTTP 404');
        return { version: up.current() };
      },
    });
    assert.strictEqual(r2.available, false);
    assert.ok(/heads\/main\.zip$/.test(r2.zip));
    assert.ok(up.lastCheck() && up.lastCheck().latest === up.current());
  });
  await test('update: "updates": "off" stops the daily check', () => {
    const { updateConfig } = require('../bridge/config');
    assert.strictEqual(up.enabled(), true);
    updateConfig((c) => (c.updates = 'off'));
    assert.strictEqual(up.enabled(), false);
    updateConfig((c) => (c.updates = 'notify'));
  });

  // ---------------- setup check page ----------------
  const { createBridge } = require('../bridge/bridge');
  const runs = [];
  // a fake setup.js: answers the check with two parts, and "fixes" by printing
  const fakeRun = (args, logFile) => {
    runs.push(args);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const fd = fs.openSync(logFile, 'w');
    const code = args.includes('--json')
      ? `console.log('SETUP_CHECK ' + JSON.stringify({ steps: [{ id: 'files', title: 'Bridge files', status: 'ok', detail: 'fine' }, { id: 'blender', title: 'Blender', status: 'todo', detail: 'NOT installed' }], notes: ['Blender: install it'] }))`
      : `console.log('installing <Blender>'); console.log('done')`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    return child;
  };
  const bridge = createBridge({ port: PORT, host: '127.0.0.1', filesDir: HOME, setupRun: fakeRun });
  await bridge.listen();
  const self = { Origin: `http://127.0.0.1:${PORT}`, Host: `127.0.0.1:${PORT}`, 'Content-Type': 'application/x-www-form-urlencoded' };
  let token = '';
  await test('setup page: checks every part, with Fix buttons', async () => {
    let r = await request('GET', '/setup', { headers: { Accept: 'text/html' } });
    assert.strictEqual(r.status, 200);
    assert.ok(/default-src 'none'/.test(r.headers['content-security-policy']) && /frame-ancestors 'none'/.test(r.headers['content-security-policy']));
    // with "no-referrer" a browser sends "Origin: null" on the page's form posts, and the buttons stop working
    assert.notStrictEqual(r.headers['referrer-policy'], 'no-referrer');
    for (let i = 0; i < 40 && !/Bridge files/.test(r.text); i++) {
      await sleep(100);
      r = await request('GET', '/setup');
    }
    assert.ok(/✅<\/td><td>Bridge files/.test(r.text), r.text.slice(0, 400));
    assert.ok(/❌<\/td><td>Blender/.test(r.text));
    assert.ok(!/<script/i.test(r.text), 'no JavaScript on the page');
    const m = r.text.match(/name="token" value="([0-9a-f]+)"/);
    assert.ok(m, 'form token');
    token = m[1];
    assert.ok(/name="step" value="blender"/.test(r.text), 'Fix button for Blender');
    assert.ok(!/name="step" value="files"/.test(r.text), 'no Fix button for a part that is fine');
    assert.ok(/<li>Blender: install it<\/li>/.test(r.text));
  });
  await test('setup page: Fix runs only that part, from the page itself', async () => {
    const before = runs.length;
    // another web page cannot press it
    let r = await request('POST', '/setup/fix', { body: `token=${token}&step=blender`, headers: { ...self, Origin: 'https://evil.example' } });
    assert.strictEqual(r.status, 403);
    r = await request('POST', '/setup/fix', { body: `token=${token}&step=blender`, headers: { ...self, Origin: 'https://www.figma.com' } });
    assert.notStrictEqual(r.status, 303);
    // nor without the token, nor a part that does not exist
    r = await request('POST', '/setup/fix', { body: 'token=nope&step=blender', headers: self });
    assert.ok(r.status === 200 && /out of date/.test(r.text));
    r = await request('POST', '/setup/fix', { body: `token=${token}&step=calc`, headers: self });
    assert.ok(/unknown part/.test(r.text));
    assert.strictEqual(runs.length, before);
    r = await request('POST', '/setup/fix', { body: `token=${token}&step=blender`, headers: self });
    assert.strictEqual(r.status, 303);
    assert.strictEqual(r.headers.location, '/setup');
    assert.deepStrictEqual(runs[before], ['--only', 'blender', '--yes', '--no-pause']);
    let page = '';
    for (let i = 0; i < 50; i++) {
      await sleep(100);
      page = (await request('GET', '/setup')).text;
      if (/Fix finished/.test(page)) break;
    }
    assert.ok(/Fix finished/.test(page), page.slice(0, 600));
    assert.ok(/installing &lt;Blender&gt;/.test(page), 'the log is shown, escaped');
    assert.ok(runs.slice(before + 1).some((a) => a.includes('--json')), 'checks again after the fix');
  });
  await test('status page: links the setup check, shows a new version', async () => {
    bridge.setUpdate({ current: '1.6.0', latest: '9.9.9', available: true });
    const r = await request('GET', '/', { headers: { Accept: 'text/html' } });
    assert.ok(/href="\/setup"/.test(r.text));
    assert.ok(/9\.9\.9/.test(r.text));
    const s = JSON.parse((await request('GET', '/status')).text);
    assert.strictEqual(s.update.latest, '9.9.9');
    const sp = (await request('GET', '/setup')).text;
    assert.ok(/action="\/setup\/update"/.test(sp), 'Update button');
    bridge.setUpdate(null);
  });
  await test('hub: place check route (Studio only)', async () => {
    const body = JSON.stringify(scan([A], { key: 'place-9', place_id: 9, live: { total: 2 } }));
    let r = await request('POST', '/place/check', { body, headers: { 'Content-Type': 'application/json', Origin: 'https://www.figma.com' } });
    assert.strictEqual(r.status, 403);
    r = await request('POST', '/place/check', { body, headers: { 'Content-Type': 'application/json' } });
    const j = JSON.parse(r.text);
    assert.ok(j.ok && j.errors >= 1);
    const s = JSON.parse((await request('GET', '/status')).text);
    assert.strictEqual(s.place_check.place_id, 9);
    const page = (await request('GET', '/', { headers: { Accept: 'text/html' } })).text;
    assert.ok(/live previews/.test(page));
  });
  await bridge.close();

  // ---------------- icons ----------------
  const icons = require('../bridge/icons');
  const { encodePng, decodePng } = require('../bridge/png');
  await test('icons: Roblox sizes, backgrounds, a picture fitted', () => {
    const w = 300;
    const h = 200;
    const rgba = Buffer.alloc(w * h * 4);
    for (let y = 50; y < 150; y++) for (let x = 100; x < 200; x++) rgba.set([220, 40, 40, 255], (y * w + x) * 4);
    const out = path.join(HOME, 'icons-test');
    const r = icons.finish({ kinds: icons.kindsFrom(['game_icon', 'thumbnail', 'game_pass', 'ui_icon', { name: 'banner', width: 1000, height: 300 }]), image: { width: w, height: h, rgba }, outDir: out, baseName: 'thing' });
    const sizes = r.files.map((f) => {
      const img = decodePng(fs.readFileSync(f.file));
      return `${f.kind}:${img.width}x${img.height}`;
    });
    assert.deepStrictEqual(sizes, ['game_icon:512x512', 'thumbnail:1920x1080', 'game_pass:512x512', 'ui_icon:256x256', 'banner:1000x300']);
    const gi = decodePng(fs.readFileSync(r.files[0].file));
    assert.strictEqual(gi.rgba[3], 255, 'game icon has a background');
    const ui = decodePng(fs.readFileSync(r.files[3].file));
    assert.strictEqual(ui.rgba[3], 0, 'UI icon is transparent');
    // the game pass icon keeps the picture inside the circle
    const gp = decodePng(fs.readFileSync(r.files[2].file));
    let outside = 0;
    for (let y = 0; y < 512; y++)
      for (let x = 0; x < 512; x++) {
        const o = (y * 512 + x) * 4;
        if (gp.rgba[o] > 180 && gp.rgba[o + 1] < 90 && Math.hypot(x - 256, y - 256) > 256) outside++;
      }
    assert.strictEqual(outside, 0);
    assert.ok(decodePng(r.sheet).width > 0);
    assert.throws(() => icons.kindsFrom(['poster']), /unknown kind/);
    assert.throws(() => icons.parseColor('blue'), /not a color/);
    assert.ok(encodePng);
  });

  // ---------------- hidden Blender jobs ----------------
  const jobs = require('../bridge/blender-jobs');
  const exe = jobs.blenderExe && jobs.blenderExe();
  if (!exe) {
    console.log('skip Blender jobs (Blender is not installed)');
  } else {
    const models = path.join(HOME, 'models');
    await test('blender: rig export (bones, object animation, clips)', () => {
      const r = spawnSync(exe, ['-b', '--factory-startup', '--python', path.join(__dirname, 'test_blender_rig.py')], { encoding: 'utf8', timeout: 5 * 60000, windowsHide: true });
      assert.ok(/RIG TESTS PASSED/.test(r.stdout), `${r.stdout}\n${r.stderr}`.split(/\r?\n/).slice(-30).join('\n'));
    });
    await test('blender: many models at once from files (.blend .fbx .glb .obj)', async () => {
      const mk = spawnSync(exe, ['-b', '--factory-startup', '--python', path.join(__dirname, 'make_test_models.py'), '--', models], { encoding: 'utf8', timeout: 5 * 60000, windowsHide: true });
      assert.ok(/MADE TEST MODELS/.test(mk.stdout), mk.stdout + mk.stderr);
      const files = jobs.modelFiles(models);
      assert.deepStrictEqual(files.map((f) => path.basename(f)), ['critter.blend', 'critter.fbx', 'critter.glb', 'rock.obj']);
      const r = await jobs.runJob({ task: 'models', items: [...files.map((f) => ({ name: path.basename(f), file: f, height: 4 })), { name: 'broken', file: path.join(models, 'nope.fbx') }] });
      const by = Object.fromEntries(r.items.map((x) => [x.name, x]));
      for (const n of ['critter.blend', 'critter.fbx', 'critter.glb']) {
        assert.ok(by[n].ok, `${n}: ${by[n].error}`);
        const d = by[n].data;
        assert.deepStrictEqual(d.joints.map((j) => j.name).sort(), ['Body', 'Hip', 'Shin'], n);
        const clips = Object.fromEntries(d.clips.map((c) => [c.name, c]));
        assert.ok(clips.Walk && clips.Jump, `${n} clips ${Object.keys(clips)}`);
        assert.strictEqual(clips.Walk.loop, true);
        assert.strictEqual(clips.Jump.loop, false);
        assert.ok(Math.abs(d.scale - 2) < 0.05, `${n} scaled to 4 studs tall: ${d.scale}`);
      }
      assert.ok(by['rock.obj'].ok && by['rock.obj'].data.clips.length === 0);
      assert.ok(!by.broken.ok && by.broken.error, 'a bad file fails alone');
    });
    await test('blender: icon render on a transparent background', async () => {
      const outs = [
        { file: path.join(HOME, 'r-sq.png'), width: 128, height: 128, margin: 0.1 },
        { file: path.join(HOME, 'r-wide.png'), width: 192, height: 108, margin: 0.14 },
      ];
      const r = await jobs.runJob({ task: 'render', source: { file: path.join(models, 'rock.obj') }, angle: 'three_quarter', outputs: outs });
      assert.strictEqual(r.renders.length, 2);
      const img = decodePng(fs.readFileSync(outs[0].file));
      assert.strictEqual(img.width, 128);
      assert.strictEqual(img.rgba[3], 0, 'corner is transparent');
      const mid = (64 * 128 + 64) * 4;
      assert.strictEqual(img.rgba[mid + 3], 255, 'the model is in the middle');
      // framed: the model reaches near the margin on some side
      let minX = 128;
      let maxX = 0;
      let minY = 128;
      let maxY = 0;
      for (let y = 0; y < 128; y++)
        for (let x = 0; x < 128; x++)
          if (img.rgba[(y * 128 + x) * 4 + 3] > 128) {
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);
          }
      assert.ok(Math.max(maxX - minX, maxY - minY) > 128 * 0.7, `fills the picture: ${maxX - minX}x${maxY - minY}`);
      assert.ok(Math.abs((minX + maxX) / 2 - 64) < 8 && Math.abs((minY + maxY) / 2 - 64) < 8, 'centered');
    });
  }

  try {
    fs.rmSync(HOME, { recursive: true, force: true });
  } catch {}
  console.log(failures ? `${failures} test(s) FAILED` : 'all feature tests passed');
  process.exit(failures ? 1 : 0);
})();
