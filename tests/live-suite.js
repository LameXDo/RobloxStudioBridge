'use strict';
// End-to-end checks against the REAL running apps: Roblox Studio (plugin) and Blender (add-on), through the
// installed MCP server, exactly as Claude uses it. Figma is simulated by sending its payload to Roblox directly.
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const outDir = process.argv[2] || os.tmpdir();
const server = path.join(os.homedir(), 'RobloxStudioBridge', 'bridge', 'mcp-server.js');
const mcp = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
const waiting = new Map();
mcp.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (waiting.has(msg.id)) waiting.get(msg.id)(msg);
  }
});
let nextId = 0;
const rpc = (method, params) =>
  new Promise((resolve) => {
    waiting.set(++nextId, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }) + '\n');
  });

async function tool(name, args) {
  const r = await rpc('tools/call', { name, arguments: args || {} });
  const text = r.result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const images = r.result.content.filter((c) => c.type === 'image');
  return { isError: !!r.result.isError, text, images };
}

function bridgeCmd(target, op, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({ target, op, args, timeout_ms: timeoutMs, from: 'test' }));
    const req = http.request({ host: '127.0.0.1', port: 38741, method: 'POST', path: '/cmd', headers: { 'Content-Type': 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

let failures = 0;
function check(cond, label, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${!cond && detail ? `\n     ${String(detail).replace(/\n/g, '\n     ')}` : ''}`);
  if (!cond) failures++;
}

// A 64x32 RGBA image: left half red, right half semi-transparent blue.
function testImage(w = 64, h = 32) {
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (x < w / 2) px.set([255, 0, 0, 255], o);
      else px.set([0, 80, 255, 128], o);
    }
  return { width: w, height: h, rgba_b64: px.toString('base64'), baked: true };
}

(async () => {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'live-suite', version: '1' } });

  let r = await tool('bridge_status');
  check(/● Roblox Studio: connected/.test(r.text) && /(● Blender: connected|◐ Blender: ready)/.test(r.text), 'Roblox Studio and Blender are available', r.text);

  // --- Roblox: run code ---
  r = await tool('roblox_run_luau', {
    code: [
      'local old = workspace:FindFirstChild("BridgeTestPart") if old then old:Destroy() end',
      'local p = Instance.new("Part")',
      'p.Name = "BridgeTestPart"; p.Size = Vector3.new(4, 2, 6); p.Position = Vector3.new(0, 1, 12)',
      'p.Color = Color3.fromRGB(255, 120, 0); p.Anchored = true; p.Parent = workspace',
      'local w = Instance.new("WedgePart"); w.Name = "BridgeTestWedge"; w.Size = Vector3.new(4, 3, 4); w.CFrame = CFrame.new(8, 1.5, 12) * CFrame.Angles(0, math.rad(90), 0); w.Anchored = true; w.Parent = p',
      'print("made", p:GetFullName())',
      'warn("careful")',
      'return p, 42',
    ].join('\n'),
  });
  check(!r.isError && r.text.includes('made Workspace.BridgeTestPart') && r.text.includes('warn: careful') && r.text.includes('42'), 'roblox_run_luau runs code, captures print/warn and returns values', r.text);
  r = await tool('roblox_run_luau', { code: 'local x = = 1' });
  check(r.isError && /Compile error/.test(r.text), 'roblox_run_luau reports syntax errors', r.text);
  r = await tool('roblox_run_luau', { code: "print('before')\nerror('boom')" });
  check(r.isError && r.text.includes('before') && r.text.includes('boom'), 'roblox_run_luau reports runtime errors with output so far', r.text);
  r = await tool('roblox_get_tree', { path: 'Workspace', depth: 2 });
  check(r.text.includes('BridgeTestPart [Part]') && r.text.includes('BridgeTestWedge [WedgePart]'), 'roblox_get_tree lists instances', r.text);

  // --- Blender: build a textured model ---
  r = await tool('blender_run_python', {
    code: `
import bpy
def principled(mat):
    if mat.node_tree is None or not any(n.type == "BSDF_PRINCIPLED" for n in mat.node_tree.nodes):
        mat.use_nodes = True
    return [n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"][0]
for name in ("Suzanne", "RedCube"):
    o = bpy.data.objects.get(name)
    if o: bpy.data.objects.remove(o)
bpy.ops.mesh.primitive_monkey_add(location=(0, -12, 3))
m = bpy.context.active_object
m.name = "Suzanne"
mod = m.modifiers.new("Sub", "SUBSURF"); mod.levels = 2
bpy.ops.object.shade_smooth()
img = bpy.data.images.get("Grid")
if img is None:
    img = bpy.data.images.new("Grid", 512, 512)
    img.generated_type = "COLOR_GRID"
mat = bpy.data.materials.new("GridMat")
bsdf = principled(mat)
nt = mat.node_tree
tex = nt.nodes.new("ShaderNodeTexImage"); tex.image = img
nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
m.data.materials.append(mat)
bpy.ops.mesh.primitive_cube_add(size=2, location=(6, -12, 1))
c = bpy.context.active_object
c.name = "RedCube"
red = bpy.data.materials.new("Red")
principled(red).inputs["Base Color"].default_value = (1, 0, 0, 1)
c.data.materials.append(red)
print("triangles:", sum(len(p.vertices) - 2 for p in m.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh().polygons))
result = [o.name for o in bpy.data.objects]
`,
  });
  check(!r.isError && r.text.includes('Suzanne'), 'blender_run_python builds a model', r.text);

  // --- Blender -> Roblox ---
  const t0 = Date.now();
  r = await tool('blender_to_roblox', { objects: ['Suzanne', 'RedCube'] });
  check(!r.isError && r.text.includes('Blender Imports.Suzanne') && r.text.includes('Blender Imports.RedCube'), `blender_to_roblox imports MeshParts (${Date.now() - t0} ms)`, r.text);
  r = await tool('roblox_run_luau', {
    code: `
local folder = workspace:FindFirstChild("Blender Imports")
local s, c = folder:FindFirstChild("Suzanne"), folder:FindFirstChild("RedCube")
local function info(x) return string.format("%s %s size=%.2f,%.2f,%.2f pos=%.2f,%.2f,%.2f", x.Name, x.ClassName, x.Size.X, x.Size.Y, x.Size.Z, x.Position.X, x.Position.Y, x.Position.Z) end
print(info(s)); print(info(c))
print("cube color", c.Color:ToHex())
local ok, tex = pcall(function() return s.TextureContent.SourceType.Name end)
print("suzanne texture", ok and tex or ("n/a " .. tostring(tex)))
return #folder:GetChildren()
`,
  });
  const cube = /RedCube MeshPart size=([\d.]+),([\d.]+),([\d.]+) pos=([-\d.]+),([-\d.]+),([-\d.]+)/.exec(r.text);
  check(cube && Math.abs(cube[1] - 2) < 0.05 && Math.abs(cube[2] - 2) < 0.05 && Math.abs(cube[4] - 6) < 0.05 && Math.abs(cube[5] - 1) < 0.05 && Math.abs(cube[6] - 12) < 0.05,
    'RedCube is a 2-stud MeshPart at Blender (6,-12,1) -> Roblox (6,1,12)', r.text);
  check(/cube color ff0000/i.test(r.text), 'RedCube keeps its red material color', r.text);
  check(/suzanne texture Object/.test(r.text), 'Suzanne has a live texture (EditableImage)', r.text);
  check(/Suzanne MeshPart size=2\.\d+/.test(r.text), 'Suzanne (subdivided, smooth) arrived as a MeshPart', r.text);
  r = await tool('blender_to_roblox', { objects: ['RedCube'] });
  const count = await tool('roblox_run_luau', { code: 'return #workspace["Blender Imports"]:GetChildren()' });
  check(!r.isError && /Returned: 2\b/.test(count.text), 're-sending an object replaces it instead of duplicating', count.text);

  // --- Roblox -> Blender ---
  r = await tool('roblox_to_blender', { paths: ['Workspace.BridgeTestPart', 'Workspace.Blender Imports.RedCube'] });
  check(!r.isError && /Sent 3 part\(s\) to Blender/.test(r.text), 'roblox_to_blender sends parts, a wedge and a mesh', r.text);
  r = await tool('blender_run_python', {
    code: `
import bpy
objs = [o for o in bpy.data.objects if o.get("rbx_path")]
for o in objs:
    print(o.get("rbx_path"), o.data.name, "faces", len(o.data.polygons), "loc", tuple(round(v, 2) for v in o.matrix_world.translation), "dims", tuple(round(v, 2) for v in o.dimensions))
result = len(objs)
`,
  });
  check(/Workspace\.BridgeTestPart .*faces 6 loc \(0\.0, -12\.0, 1\.0\) dims \(4\.0, 6\.0, 2\.0\)/.test(r.text), 'Part arrives in Blender with the right position and size', r.text);
  check(/BridgeTestWedge .*faces 5/.test(r.text), 'WedgePart arrives as a 5-face wedge', r.text);
  check(/Blender Imports\.RedCube .*faces 12/.test(r.text), 'MeshPart geometry is read back (12 triangles)', r.text);

  r = await tool('blender_screenshot');
  if (r.images[0]) fs.writeFileSync(path.join(outDir, 'live-blender.png'), Buffer.from(r.images[0].data, 'base64'));
  check(!r.isError && r.images.length === 1, 'blender_screenshot returns an image', r.text);

  // --- Figma -> Roblox (payload shaped exactly like the Figma plugin's export) ---
  const frame = {
    id: '1:2', name: 'Shop Menu', type: 'FRAME', w: 1280, h: 720, cx: 640, cy: 360, rotation: 0, visible: true, opacity: 1,
    fills: [{ type: 'SOLID', color: [0.1, 0.1, 0.15], opacity: 1 }], clips: true, radius: 0,
    children: [
      { id: '1:3', name: 'Panel', type: 'RECTANGLE', w: 600, h: 400, cx: 640, cy: 360, rotation: 0, visible: true, opacity: 0.9, radius: 24,
        fills: [{ type: 'GRADIENT_LINEAR', opacity: 1, angle: 90, stops: [{ pos: 0, color: [0.2, 0.3, 0.9, 1] }, { pos: 1, color: [0.6, 0.1, 0.8, 1] }] }],
        strokes: [{ type: 'SOLID', color: [1, 1, 1], opacity: 0.6 }], strokeWeight: 3 },
      { id: '1:4', name: 'Title', type: 'TEXT', w: 400, h: 60, cx: 640, cy: 210, rotation: 0, visible: true, opacity: 1,
        text: { characters: 'ITEM SHOP', fontSize: 48, family: 'Montserrat', style: 'Bold', weight: 700, alignH: 'CENTER', alignV: 'CENTER', autoResize: 'NONE', fills: [{ type: 'SOLID', color: [1, 1, 1], opacity: 1 }] } },
      { id: '1:5', name: 'BuyButton', type: 'FRAME', w: 220, h: 64, cx: 640, cy: 480, rotation: 0, visible: true, opacity: 1, radius: 32,
        fills: [{ type: 'SOLID', color: [0.1, 0.8, 0.4], opacity: 1 }],
        children: [{ id: '1:6', name: 'Label', type: 'TEXT', w: 200, h: 40, cx: 640, cy: 480, rotation: 0, visible: true, opacity: 1,
          text: { characters: 'BUY', fontSize: 28, family: 'Inter', weight: 800, alignH: 'CENTER', alignV: 'CENTER', fills: [{ type: 'SOLID', color: [1, 1, 1], opacity: 1 }] } }] },
      { id: '1:7', name: 'Coin', type: 'ELLIPSE', w: 48, h: 48, cx: 420, cy: 360, rotation: 0, visible: true, opacity: 1, fills: [{ type: 'SOLID', color: [1, 0.8, 0], opacity: 1 }] },
      { id: '1:8', name: 'Icon/Star', type: 'VECTOR', w: 64, h: 32, bw: 64, bh: 32, cx: 860, cy: 360, rotation: 15, visible: true, opacity: 1, image: testImage() },
    ],
  };
  const ui = await bridgeCmd('roblox', 'build_ui', { frames: [frame], mode: 'scale' });
  check(ui.ok && ui.result.elements === 7 && ui.result.images === 1, 'Figma frame builds Roblox UI (7 elements, 1 live image)', JSON.stringify(ui).slice(0, 600));
  r = await tool('roblox_run_luau', {
    code: `
local sg = game.StarterGui:FindFirstChild("Shop Menu")
local root = sg:FindFirstChildWhichIsA("Frame")
local function d(x) return x.Name .. ":" .. x.ClassName end
local list = {}
for _, x in ipairs(root:GetDescendants()) do table.insert(list, d(x)) end
print(table.concat(list, " "))
local buy = root.BuyButton
print("buy pos", buy.Position, "size", buy.Size)
print("title font", root.Title.FontFace.Family, root.Title.FontFace.Weight.Name, "scaled", root.Title.TextScaled)
print("root bg transp", root.BackgroundTransparency, "ignoreInset", sg.IgnoreGuiInset)
print("star rotation", root["Icon/Star"].Rotation)
`,
  });
  check(/BuyButton:TextButton/.test(r.text) && /Coin:Frame/.test(r.text) && /UICorner/.test(r.text) && /UIGradient/.test(r.text) && /UIStroke/.test(r.text) && /Icon\/Star:ImageLabel/.test(r.text),
    'UI has buttons, corners, gradient, stroke and image', r.text);
  check(/buy pos \{0\.5, 0\}, \{0\.66666\d*, 0\}/.test(r.text) && /size \{0\.171875, 0\}, \{0\.08888\d*, 0\}/.test(r.text), 'Scale layout: BuyButton position/size relative to the frame', r.text);
  check(/Montserrat\.json Bold scaled true/.test(r.text), 'Fonts map to Roblox families and weights', r.text);
  check(/root bg transp 1 ignoreInset true/.test(r.text), 'Full-screen frame becomes a transparent HUD root', r.text);
  check(/star rotation 0/.test(r.text), 'Rasterized image keeps baked rotation', r.text);
  const ui2 = await bridgeCmd('roblox', 'build_ui', { frames: [frame], mode: 'offset' });
  r = await tool('roblox_run_luau', { code: 'local n=0 for _,c in ipairs(game.StarterGui:GetChildren()) do if c.Name=="Shop Menu" then n+=1 end end print(game.StarterGui["Shop Menu"]:FindFirstChildWhichIsA("Frame").BuyButton.Position) return n' });
  check(ui2.ok && /Returned: 1\b/.test(r.text) && /\{0, 640\}, \{0, 480\}/.test(r.text), 'Re-import replaces the UI; offset mode uses pixels', r.text);

  r = await tool('figma_get_selection');
  console.log('INFO figma_get_selection with no real Figma ->', r.isError ? r.text.split('\n')[0] : 'answered');

  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL LIVE TESTS PASSED');
  mcp.stdin.end();
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('SUITE CRASHED', e);
  process.exit(1);
});
