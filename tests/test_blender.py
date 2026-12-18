# Run with: blender -b --factory-startup --python tests/test_blender.py -- <bridge_port>
# Tests the add-on inside a real (headless) Blender, including a live round trip through the bridge.
import base64
import importlib.util
import json
import os
import sys
import threading
import time
import urllib.request

import bpy
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
port = int(sys.argv[sys.argv.index("--") + 1]) if "--" in sys.argv else 38798

spec = importlib.util.spec_from_file_location("robloxstudio_bridge", os.path.join(HERE, "..", "blender", "robloxstudio_bridge.py"))
cb = importlib.util.module_from_spec(spec)
sys.modules["robloxstudio_bridge"] = cb
spec.loader.exec_module(cb)
cb.register()
cb._setting = lambda name, default: {"bridge_url": "http://127.0.0.1:%d" % port}.get(name, default)

failures = []


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        failures.append(msg)


# --- scene: textured, vertex-colored, two-material cube, moved and rotated ---
for o in list(bpy.data.objects):
    bpy.data.objects.remove(o)
bpy.ops.mesh.primitive_cube_add(size=2, location=(10, 20, 3))
cube = bpy.context.active_object
cube.name = "TestCube"
cube.rotation_euler = (0, 0, 0.5)
img = bpy.data.images.new("Checker", 128, 64, alpha=True)
px = np.zeros((64, 128, 4), dtype=np.float32)
px[..., 0] = 1.0  # red bottom rows ...
px[32:, ..., 0] = 0.0
px[32:, ..., 2] = 1.0  # ... blue top rows
px[..., 3] = 1.0
img.pixels.foreach_set(px.reshape(-1))
mat_a = bpy.data.materials.new("Textured")
cb._ensure_nodes(mat_a)
bsdf = cb._principled(mat_a)
tex = mat_a.node_tree.nodes.new("ShaderNodeTexImage")
tex.image = img
mat_a.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
mat_b = bpy.data.materials.new("Green")
cb._ensure_nodes(mat_b)
cb._principled(mat_b).inputs["Base Color"].default_value = (0.0, 0.214, 0.0, 1.0)  # linear ~ sRGB 0.5
cube.data.materials.append(mat_a)
cube.data.materials.append(mat_b)
for i, poly in enumerate(cube.data.polygons):
    poly.material_index = 1 if i == 0 else 0
cube.data.color_attributes.new("Col", "BYTE_COLOR", "CORNER")
bpy.ops.object.select_all(action="DESELECT")
cube.select_set(True)
bpy.context.view_layer.objects.active = cube

# --- export ---
t0 = time.time()
out = cb.export_meshes({"texture_size": 64})
check(not out["warnings"], "export has no warnings: %s" % out["warnings"])
check(len(out["meshes"]) == 2, "two material groups -> two meshes (got %d)" % len(out["meshes"]))
textured = [m for m in out["meshes"] if m.get("texture")]
green = [m for m in out["meshes"] if not m.get("texture")]
check(len(textured) == 1 and len(green) == 1, "one textured, one plain mesh")
m = textured[0]
nv = len(m["positions"]) // 3
check(len(m["normals"]) == nv * 3 and len(m["uvs"]) == nv * 2 and len(m["colors"]) == nv * 4, "per-vertex attribute lengths match (%d verts)" % nv)
check(len(m["indices"]) == 5 * 2 * 3, "textured part has 5 quads = 10 triangles")
check(max(m["indices"]) < nv and min(m["indices"]) >= 0, "indices in range")
all_pos = []
for mm in out["meshes"]:
    p = np.array(mm["positions"]).reshape(-1, 3) + np.array(mm["center"])
    all_pos.append(p)
all_pos = np.vstack(all_pos)
center = (all_pos.min(0) + all_pos.max(0)) / 2
check(np.allclose(center, [10, 3, -20], atol=1e-3), "Blender (10,20,3) maps to Roblox (10,3,-20): %s" % center)
check(abs(all_pos[:, 1].max() - all_pos[:, 1].min() - 2) < 1e-3, "cube height 2 studs on Roblox Y")
tex_out = out["textures"]["Checker"]
check(tex_out["width"] == 64 and tex_out["height"] == 32, "texture scaled to 64x32 (got %sx%s)" % (tex_out["width"], tex_out["height"]))
raw = np.frombuffer(base64.b64decode(tex_out["rgba_b64"]), dtype=np.uint8).reshape(32, 64, 4)
check(raw[0, 0, 2] > 200 and raw[0, 0, 0] < 50, "texture rows flipped: top row is blue")
check(raw[-1, 0, 0] > 200, "bottom row is red")
check(abs(green[0]["color"][1] - 0.5) < 0.02, "linear material color converted to sRGB (%s)" % green[0]["color"])
uv = np.array(m["uvs"])
check(uv.min() >= -1e-6 and uv.max() <= 1 + 1e-6, "uvs in 0..1")
print("export took %.3fs, %d bytes JSON" % (time.time() - t0, len(json.dumps(out))))

# Normals point outward: for each triangle, the face normal from winding agrees with the vertex normals.
for mm in out["meshes"]:
    p = np.array(mm["positions"]).reshape(-1, 3)
    n = np.array(mm["normals"]).reshape(-1, 3)
    idx = np.array(mm["indices"]).reshape(-1, 3)
    fn = np.cross(p[idx[:, 1]] - p[idx[:, 0]], p[idx[:, 2]] - p[idx[:, 0]])
    agree = np.einsum("ij,ij->i", fn, n[idx[:, 0]]) > 0
    check(agree.all(), "%s: winding is counter-clockwise around outward normals" % mm["name"])

# --- big mesh is chunked under Roblox limits ---
bpy.ops.mesh.primitive_uv_sphere_add(segments=256, ring_count=128, location=(0, 0, 0))
sphere = bpy.context.active_object
out2 = cb.export_meshes({"objects": [sphere.name]})
tri_counts = [len(mm["indices"]) // 3 for mm in out2["meshes"]]
check(len(out2["meshes"]) > 1 and max(tri_counts) <= cb.MAX_TRIS_PER_MESH, "large sphere split into %d chunks %s" % (len(out2["meshes"]), tri_counts))
check(sum(tri_counts) == len(sphere.data.polygons) * 2 - 2 * 256, "no triangles lost when chunking (%d)" % sum(tri_counts))

# --- import Roblox parts ---
parts = [
    {"name": "Floor", "path": "Workspace.Map.Floor", "root": "Map", "shape": "Block", "size": [20, 1, 10],
     "cframe": [0, 0.5, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], "color": [0.5, 0.5, 0.5], "transparency": 0, "material": "Plastic"},
    {"name": "Ramp", "path": "Workspace.Map.Ramp", "root": "Map", "shape": "Wedge", "size": [4, 2, 6],
     "cframe": [5, 2, -8, 0, 0, 1, 0, 1, 0, -1, 0, 0], "color": [1, 0, 0], "transparency": 0.5, "material": "Neon"},
    {"name": "Pipe", "path": "Workspace.Map.Pipe", "root": "Map", "shape": "Cylinder", "size": [6, 2, 2],
     "cframe": [0, 4, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], "color": [0, 0, 1], "transparency": 0, "material": "Metal"},
    {"name": "Ball", "path": "Workspace.Map.Ball", "root": "Map", "shape": "Ball", "size": [3, 3, 3],
     "cframe": [0, 8, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], "color": [1, 1, 0], "transparency": 0, "material": "Plastic"},
    {"name": "Tri", "path": "Workspace.Map.Tri", "root": "Map", "shape": "Mesh", "size": [1, 1, 1],
     "cframe": [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], "color": [1, 1, 1], "transparency": 0, "material": "Plastic",
     "mesh": {"positions": [0, 0, 0, 1, 0, 0, 0, 1, 0], "indices": [0, 1, 2]}},
]
r = cb.import_parts({"parts": parts})
check(r["created"] == 5 and r["updated"] == 0, "created 5 objects (%s)" % r)
floor = next(o for o in bpy.data.objects if o.get("rbx_path") == "Workspace.Map.Floor")
check(np.allclose(floor.dimensions, [20, 10, 1], atol=1e-4), "floor dims Roblox 20x1x10 -> Blender 20x10x1 (%s)" % list(floor.dimensions))
check(np.allclose(floor.location, [0, 0, 0.5], atol=1e-4), "floor location Roblox (0,0.5,0) -> Blender (0,0,0.5)")
ramp = next(o for o in bpy.data.objects if o.get("rbx_path") == "Workspace.Map.Ramp")
check(np.allclose(ramp.location, [5, 8, 2], atol=1e-4), "ramp location Roblox (5,2,-8) -> Blender (5,8,2) (%s)" % list(ramp.location))
pipe = next(o for o in bpy.data.objects if o.get("rbx_path") == "Workspace.Map.Pipe")
check(abs(pipe.dimensions.x - 6) < 1e-3, "cylinder runs along X (%s)" % list(pipe.dimensions))
r2 = cb.import_parts({"parts": parts[:1]})
check(r2["updated"] == 1 and r2["created"] == 0, "re-import updates in place")

# --- run_python / get_scene ---
rp = cb.op_run_python({"code": "print('hi'); result = len(D.objects)"})
check(rp["stdout"].strip() == "hi" and isinstance(rp["result"], int) and rp["error"] is None, "run_python stdout + result")
rp2 = cb.op_run_python({"code": "1/0"})
check(rp2["error"] and "ZeroDivisionError" in rp2["error"], "run_python reports errors")
sc = cb.op_get_scene({})
check(sc["object_count"] == len(bpy.context.scene.objects), "get_scene counts objects")


# --- live round trip through the bridge ---
def http(method, path, body=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request("http://127.0.0.1:%d%s" % (port, path), data=data, method=method)
    if data:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read())


cb.connect()
deadline = time.time() + 10
while time.time() < deadline and not cb._state["online"]:
    time.sleep(0.1)
check(cb._state["online"], "add-on connected to the bridge")
answers = {}


def ask():
    answers["ping"] = http("POST", "/cmd", {"target": "blender", "op": "ping", "from": "test"})
    answers["export"] = http("POST", "/cmd", {"target": "blender", "op": "export_meshes", "args": {"objects": ["TestCube"]}, "from": "test"})


t = threading.Thread(target=ask)
t.start()
deadline = time.time() + 20
while t.is_alive() and time.time() < deadline:
    cb._pump()  # timers don't run in background mode, so pump by hand
    time.sleep(0.05)
t.join(1)
check(answers.get("ping", {}).get("ok") and answers["ping"]["result"]["pong"], "ping through the bridge")
check(answers.get("export", {}).get("ok") and len(answers["export"]["result"]["meshes"]) == 2, "export_meshes through the bridge")
cb.disconnect()

print("\n%d FAILURE(S)" % len(failures) if failures else "\nALL BLENDER TESTS PASSED")
sys.stdout.flush()
os._exit(1 if failures else 0)
