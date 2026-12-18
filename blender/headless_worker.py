# Roblox Studio Bridge background worker: Blender with no window, so the AI and Roblox can use Blender while it's closed.
#
# The bridge starts it when Blender is needed and no Blender window is connected:
#   blender -b [workspace.blend] --python headless_worker.py -- --bridge URL --idle-minutes 20 --workspace FILE
#
# - Runs at below-normal priority, so games, Studio and your other apps stay smooth.
# - Keeps its scene in the workspace .blend (saved after every change), so work survives restarts.
# - Steps aside when you open Blender yourself, and quits when idle.
import base64
import importlib.util
import math
import os
import sys
import tempfile
import time
import traceback
import uuid

import bpy
from mathutils import Euler, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
MUTATING_OPS = {"run_python", "import_parts"}
STANDBY_EXIT_SECONDS = 120  # a Blender window took over: free the memory after this long
BRIDGE_GONE_EXIT_SECONDS = 180


def parse_args():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    opts = {"bridge": "http://127.0.0.1:38741", "idle-minutes": "20", "workspace": ""}
    i = 0
    while i < len(argv):
        key = argv[i].lstrip("-")
        if key in opts and i + 1 < len(argv):
            opts[key] = argv[i + 1]
            i += 2
        else:
            i += 1
    workspace = opts["workspace"] or os.path.join(os.path.expanduser("~"), "RobloxStudioBridge", "blender-workspace.blend")
    return opts["bridge"], float(opts["idle-minutes"]), workspace


BRIDGE_URL, IDLE_MINUTES, WORKSPACE = parse_args()
SID = "bg-" + uuid.uuid4().hex


def say(text):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), "[background Blender]", text, flush=True)


def lower_priority():
    try:
        if sys.platform == "win32":
            import ctypes

            k = ctypes.windll.kernel32
            k.SetPriorityClass(k.GetCurrentProcess(), 0x00004000)  # BELOW_NORMAL_PRIORITY_CLASS
        else:
            os.nice(5)
    except Exception:
        pass


def load_core():
    """Load the add-on's code (exporters, importers, ops) without registering any UI."""
    spec = importlib.util.spec_from_file_location("robloxstudio_bridge_core", os.path.join(HERE, "robloxstudio_bridge.py"))
    core = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(core)
    addon = bpy.context.preferences.addons.get("robloxstudio_bridge")
    prefs = getattr(addon, "preferences", None) if addon else None

    def setting(name, default):
        if name == "bridge_url":
            return BRIDGE_URL
        return getattr(prefs, name, default) if prefs is not None else default

    core._setting = setting
    core._redraw = lambda: None
    return core


core = load_core()


# --- screenshot without a window: render the scene with the Workbench engine from an automatic camera ---
VISIBLE_TYPES = {"MESH", "CURVE", "SURFACE", "META", "FONT", "CURVES", "POINTCLOUD", "VOLUME", "GREASEPENCIL", "GPENCIL"}


def render_preview(args):
    scene = bpy.context.scene
    objs = [o for o in scene.objects if o.type in VISIBLE_TYPES and o.visible_get()]
    if not objs:
        raise RuntimeError("The background Blender scene has nothing visible to show.")
    pts = [o.matrix_world @ Vector(c) for o in objs for c in o.bound_box]
    lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    center = (lo + hi) / 2
    radius = max((hi - lo).length / 2, 0.01)

    width, height = int(args.get("width") or 1280), int(args.get("height") or 720)
    cam_data = bpy.data.cameras.new("_BridgePreview")
    cam_data.lens = 50
    cam = bpy.data.objects.new("_BridgePreview", cam_data)
    scene.collection.objects.link(cam)
    rot = Euler((math.radians(62), 0, math.radians(42)))
    fov_x = cam_data.angle
    fov_y = 2 * math.atan(math.tan(fov_x / 2) * height / width)
    dist = radius / math.sin(min(fov_x, fov_y) / 2) * 1.05
    cam.rotation_euler = rot
    cam.location = center + rot.to_matrix() @ Vector((0, 0, dist))
    cam_data.clip_start = max(dist / 1000, 0.001)
    cam_data.clip_end = dist + radius * 4 + 10

    r = scene.render
    shading = scene.display.shading
    saved = {
        "camera": scene.camera, "engine": r.engine, "rx": r.resolution_x, "ry": r.resolution_y,
        "pct": r.resolution_percentage, "path": r.filepath, "fmt": r.image_settings.file_format,
        "comp": r.use_compositing, "seq": r.use_sequencer, "light": shading.light, "color": shading.color_type,
    }
    path = os.path.join(tempfile.gettempdir(), "robloxstudio_bridge_render_%s.png" % uuid.uuid4().hex)
    try:
        scene.camera = cam
        r.engine = "BLENDER_WORKBENCH"
        r.resolution_x, r.resolution_y, r.resolution_percentage = width, height, 100
        r.image_settings.file_format = "PNG"
        r.filepath = path
        r.use_compositing = False
        r.use_sequencer = False
        shading.light = "STUDIO"
        shading.color_type = "TEXTURE"
        bpy.ops.render.render(write_still=True)
        with open(path, "rb") as f:
            data = f.read()
    finally:
        scene.camera = saved["camera"]
        r.engine = saved["engine"]
        r.resolution_x, r.resolution_y, r.resolution_percentage = saved["rx"], saved["ry"], saved["pct"]
        r.filepath = saved["path"]
        r.image_settings.file_format = saved["fmt"]
        r.use_compositing, r.use_sequencer = saved["comp"], saved["seq"]
        shading.light, shading.color_type = saved["light"], saved["color"]
        bpy.data.objects.remove(cam)
        bpy.data.cameras.remove(cam_data)
        if os.path.exists(path):
            os.remove(path)
    return {"png_b64": base64.b64encode(data).decode("ascii"), "width": width, "height": height, "background": True}


core.OPS["screenshot"] = render_preview


def http(method, path, body=None, timeout=10):
    return core._http(method, path, body, timeout=timeout)


def hello():
    info = {
        "app": "Blender %s (background)" % bpy.app.version_string,
        "file": os.path.basename(WORKSPACE),
        "background": True,
    }
    # priority 0: an open Blender window (priority 1) always wins
    return http("POST", "/hello", {"client": "blender", "sid": SID, "priority": 0, "info": info}, timeout=5)


def save_workspace():
    try:
        os.makedirs(os.path.dirname(WORKSPACE), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=WORKSPACE, check_existing=False, compress=True)
    except Exception as e:
        say("could not save %s: %s" % (WORKSPACE, e))


def run(msg):
    op = msg.get("op")
    handler = core.OPS.get(op)
    body = {"id": msg.get("id")}
    try:
        if handler is None:
            raise RuntimeError("unknown op: %s" % op)
        body.update(ok=True, result=handler(msg.get("args") or {}))
    except Exception as e:
        body.update(ok=False, error="%s\n%s" % (e, traceback.format_exc(limit=4)))
        say("%s failed: %s" % (op, e))
    if msg.get("kind") == "cmd":
        try:
            http("POST", "/result", body, timeout=120)
        except Exception as e:
            say("could not send the result of %s: %s" % (op, e))


def main():
    lower_priority()
    say("started (workspace %s, idle limit %s min)" % (WORKSPACE, IDLE_MINUTES or "none"))
    greeted = False
    standby = False
    failures = 0
    last_work = time.time()
    last_contact = time.time()
    standby_since = None
    while True:
        try:
            if not greeted:
                st = hello() or {}
                greeted = True
                standby = bool(st.get("standby"))
            wait = 20
            if IDLE_MINUTES > 0:
                wait = max(1, min(20, int(IDLE_MINUTES * 60 - (time.time() - last_work)) + 1))
            data = http("GET", "/poll?client=blender&wait=%d&sid=%s" % (wait, SID), timeout=wait + 20) or {}
            failures = 0
            last_contact = time.time()
            if data.get("hello"):
                greeted = False
            standby = bool(data.get("inactive"))
            changed = False
            for msg in data.get("messages") or []:
                run(msg)
                last_work = time.time()
                changed = changed or msg.get("op") in MUTATING_OPS
            if changed:
                save_workspace()
        except Exception as e:
            greeted = False
            failures += 1
            if failures == 1:
                say("lost the bridge: %s" % e)
            if time.time() - last_contact > BRIDGE_GONE_EXIT_SECONDS:
                say("the bridge is gone; quitting")
                break
            time.sleep(min(2 + failures, 10))

        now = time.time()
        standby_since = (standby_since or now) if standby else None
        if standby_since and now - standby_since > STANDBY_EXIT_SECONDS and now - last_work > STANDBY_EXIT_SECONDS:
            say("a Blender window is connected; quitting to free memory")
            break
        if IDLE_MINUTES > 0 and now - last_work > IDLE_MINUTES * 60:
            say("idle for %s min; quitting" % IDLE_MINUTES)
            break


main()
