bl_info = {
    "name": "Roblox Studio Bridge (Roblox + Figma + AI)",
    "author": "Roblox Studio Bridge",
    "version": (1, 3, 0),
    "blender": (3, 6, 0),
    "location": "3D View > Sidebar (N) > Studio Bridge",
    "description": "Live link between Blender, Roblox Studio, Figma and your AI (Claude Code, Codex, ...)",
    "category": "Import-Export",
}

import base64
import contextlib
import io
import json
import math
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.request
import uuid

import bpy
import numpy as np

VERSION = "1.0.0"
DEFAULT_URL = "http://127.0.0.1:38741"
MAX_TRIS_PER_MESH = 19000
MAX_VERTS_PER_MESH = 59000

SID = uuid.uuid4().hex
_inbox = queue.Queue()
_state = {
    "connected": False,
    "online": False,
    "stop": None,
    "thread": None,
    "peers": {},
    "log": [],
    "last_launch": 0.0,
}


# ---------------------------------------------------------------------------
# Utilities
# ---------------------------------------------------------------------------

def _prefs():
    addon = bpy.context.preferences.addons.get(__name__)
    return addon.preferences if addon else None


def _setting(name, default):
    p = _prefs()
    return getattr(p, name, default) if p else default


def log(text):
    line = time.strftime("%H:%M:%S ") + str(text)
    _state["log"].append(line)
    del _state["log"][:-40]
    print("[Roblox Studio Bridge]", text)
    _redraw()


def _redraw():
    try:
        for window in bpy.context.window_manager.windows:
            for area in window.screen.areas:
                if area.type == "VIEW_3D":
                    area.tag_redraw()
    except Exception:
        pass


def _http(method, path, body=None, timeout=10):
    url = _setting("bridge_url", DEFAULT_URL).rstrip("/") + path
    data = None if body is None else json.dumps(body, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode("utf-8") or "null")


def _post_async(path, body):
    def run():
        try:
            _http("POST", path, body, timeout=60)
        except Exception as e:
            print("[Roblox Studio Bridge] post failed:", e)
    threading.Thread(target=run, daemon=True).start()


def push(target, op, args):
    """Queue a message for another app. Runs the HTTP call on a worker thread."""
    _post_async("/push", {"target": target, "op": op, "args": args, "from": "blender"})


def _srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _linear_to_srgb(c):
    c = max(0.0, min(1.0, c))
    return c * 12.92 if c <= 0.0031308 else 1.055 * (c ** (1 / 2.4)) - 0.055


def _try_launch_bridge():
    """Start bridge.js in the background if it's installed and nothing answers."""
    if time.time() - _state["last_launch"] < 30:
        return
    _state["last_launch"] = time.time()
    script = _setting("bridge_script", "") or os.path.join(os.path.expanduser("~"), "RobloxStudioBridge", "bridge", "bridge.js")
    node = shutil.which("node")
    if not node:  # the setup may have installed a private Node.js next to the bridge
        bundled = os.path.join(os.path.dirname(os.path.dirname(script)), "runtime", "node", "node.exe")
        if os.path.exists(bundled):
            node = bundled
    if not node or not os.path.exists(script):
        return
    log_path = os.path.join(os.path.dirname(os.path.dirname(script)), "bridge.log")
    try:
        flags = 0
        if sys.platform == "win32":
            flags = 0x00000008 | 0x00000200 | 0x08000000  # DETACHED | NEW_GROUP | NO_WINDOW
        with open(log_path, "a") as out:
            subprocess.Popen([node, script, "--log", log_path], stdout=out, stderr=out, stdin=subprocess.DEVNULL, creationflags=flags, close_fds=True)
        print("[Roblox Studio Bridge] started the bridge:", script)
    except Exception as e:
        print("[Roblox Studio Bridge] could not start the bridge:", e)


# ---------------------------------------------------------------------------
# Connection (background thread polls; main thread runs commands via a timer)
# ---------------------------------------------------------------------------

def _poll_loop(stop):
    greeted = False
    failures = 0
    last_status = 0.0
    while not stop.is_set():
        try:
            if not greeted:
                # priority 1: an open Blender window takes over from the hidden background Blender
                status = _http("POST", "/hello", {"client": "blender", "sid": SID, "priority": 1, "info": {"app": "Blender " + bpy.app.version_string, "file": os.path.basename(bpy.data.filepath) or "untitled"}}, timeout=5)
                greeted = True
                failures = 0
                _update_peers(status)
                if not _state["online"]:
                    _state["online"] = True
                    log("Connected to the Roblox Studio Bridge")
            data = _http("GET", "/poll?client=blender&wait=20&sid=" + SID, timeout=40)
            for msg in data.get("messages", []):
                _inbox.put(msg)
            if data.get("hello"):
                greeted = False  # the bridge restarted and wants us to introduce ourselves again
            if time.time() - last_status > 4:
                last_status = time.time()
                _update_peers(_http("GET", "/status", timeout=5))
        except Exception as e:
            greeted = False
            failures += 1
            if _state["online"]:
                _state["online"] = False
                log("Lost the bridge: %s" % e)
            if isinstance(e, (urllib.error.URLError, ConnectionError, OSError)):
                _try_launch_bridge()
            stop.wait(min(2 + failures, 10))


def _update_peers(status):
    if isinstance(status, dict) and isinstance(status.get("clients"), dict):
        _state["peers"] = {k: bool(v.get("online")) for k, v in status["clients"].items() if isinstance(v, dict)}
        _redraw()


def _pump():
    """Runs on Blender's main thread: executes queued bridge messages."""
    for _ in range(8):
        try:
            msg = _inbox.get_nowait()
        except queue.Empty:
            break
        handle_message(msg)
    return 0.1 if _state["connected"] else None


def handle_message(msg):
    op = msg.get("op")
    handler = OPS.get(op)
    try:
        if handler is None:
            raise RuntimeError("unknown op: %s" % op)
        result = handler(msg.get("args") or {})
        ok, error = True, None
    except Exception as e:
        result, ok, error = None, False, "%s\n%s" % (e, traceback.format_exc(limit=4))
        log("%s failed: %s" % (op, e))
    if msg.get("kind") == "cmd":
        body = {"id": msg.get("id"), "ok": ok}
        if ok:
            body["result"] = result
        else:
            body["error"] = error
        _post_async("/result", body)
    return ok, result, error


def connect():
    if _state["connected"]:
        return
    stop = threading.Event()
    _state.update(connected=True, stop=stop)
    t = threading.Thread(target=_poll_loop, args=(stop,), daemon=True, name="RobloxStudioBridgePoll")
    _state["thread"] = t
    t.start()
    if not bpy.app.timers.is_registered(_pump):
        bpy.app.timers.register(_pump, first_interval=0.1, persistent=True)


def disconnect():
    if _state["stop"]:
        _state["stop"].set()
    _state.update(connected=False, online=False)
    if bpy.app.timers.is_registered(_pump):
        bpy.app.timers.unregister(_pump)
    _redraw()


# ---------------------------------------------------------------------------
# Blender -> Roblox mesh export
# ---------------------------------------------------------------------------

def _principled(mat):
    if not mat or not getattr(mat, "node_tree", None):
        return None
    out = None
    for node in mat.node_tree.nodes:
        if node.type == "OUTPUT_MATERIAL" and getattr(node, "is_active_output", True):
            out = node
            break
    if out and out.inputs.get("Surface") and out.inputs["Surface"].is_linked:
        node = out.inputs["Surface"].links[0].from_node
        if node.type == "BSDF_PRINCIPLED":
            return node
    for node in mat.node_tree.nodes:
        if node.type == "BSDF_PRINCIPLED":
            return node
    return None


def _find_image(socket, depth=0):
    if socket is None or not socket.is_linked or depth > 6:
        return None
    node = socket.links[0].from_node
    if node.type == "TEX_IMAGE" and node.image:
        return node.image
    for inp in node.inputs:
        img = _find_image(inp, depth + 1)
        if img:
            return img
    return None


def _material_info(mat):
    info = {"color": [0.8, 0.8, 0.8], "alpha": 1.0, "material": "SmoothPlastic", "image": None}
    if mat is None:
        return info
    base = list(mat.diffuse_color)
    bsdf = _principled(mat)
    metallic = 0.0
    if bsdf:
        bc = bsdf.inputs.get("Base Color")
        if bc is not None:
            base = list(bc.default_value)
            info["image"] = _find_image(bc)
        a = bsdf.inputs.get("Alpha")
        if a is not None and not a.is_linked:
            info["alpha"] = float(a.default_value)
        m = bsdf.inputs.get("Metallic")
        if m is not None and not m.is_linked:
            metallic = float(m.default_value)
    info["color"] = [round(_linear_to_srgb(c), 4) for c in base[:3]]
    if metallic > 0.5:
        info["material"] = "Metal"
    return info


def _image_rgba(image, max_size):
    w, h = image.size
    if w == 0 or h == 0:
        raise RuntimeError("image '%s' has no pixels (missing file?)" % image.name)
    scale = min(1.0, float(max_size) / max(w, h))
    nw, nh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
    px = np.empty(w * h * 4, dtype=np.float32)
    image.pixels.foreach_get(px)
    px = px.reshape(h, w, 4)
    if (nw, nh) != (w, h):
        # Box-filter downscale (area average).
        ys = np.arange(nh + 1) * h // nh
        xs = np.arange(nw + 1) * w // nw
        px = np.add.reduceat(px, ys[:-1], axis=0) / np.diff(ys)[:, None, None]
        px = np.add.reduceat(px, xs[:-1], axis=1) / np.diff(xs)[None, :, None]
    px = (np.clip(px, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
    px = px[::-1]  # Blender stores rows bottom-up; Roblox wants top-down
    return {"width": nw, "height": nh, "rgba_b64": base64.b64encode(px.tobytes()).decode("ascii")}


def _corner_normals(me, n_loops):
    arr = np.empty(n_loops * 3, dtype=np.float32)
    if hasattr(me, "corner_normals"):
        me.corner_normals.foreach_get("vector", arr)
    else:
        if hasattr(me, "calc_normals_split"):
            me.calc_normals_split()
        me.loops.foreach_get("normal", arr)
    return arr.reshape(-1, 3)


def _corner_uvs(me, n_loops):
    layer = me.uv_layers.active
    if layer is None:
        return None
    arr = np.empty(n_loops * 2, dtype=np.float32)
    try:
        layer.data.foreach_get("uv", arr)
    except Exception:
        layer.uv.foreach_get("vector", arr)
    return arr.reshape(-1, 2)


def _corner_colors(me, loop_verts):
    attrs = getattr(me, "color_attributes", None)
    attr = attrs.active_color if attrs is not None else None
    if attr is None or attr.domain not in {"CORNER", "POINT"}:
        return None
    n = len(attr.data)
    arr = np.empty(n * 4, dtype=np.float32)
    try:
        attr.data.foreach_get("color_srgb", arr)
    except Exception:
        attr.data.foreach_get("color", arr)
        arr = np.where(arr <= 0.0031308, arr * 12.92, 1.055 * np.power(np.clip(arr, 0, None), 1 / 2.4) - 0.055)
    arr = arr.reshape(-1, 4)
    return arr if attr.domain == "CORNER" else arr[loop_verts]


def _mesh_objects(names, collection=None):
    if collection:
        coll = bpy.data.collections.get(collection)
        if coll is None:
            raise RuntimeError("Blender has no collection named %r" % collection)
        names = [o.name for o in coll.all_objects if o.type in {"MESH", "CURVE", "SURFACE", "META", "FONT"}]
        if not names:
            raise RuntimeError("Collection %r has no meshes" % collection)
    if names:
        objs = []
        for n in names:
            o = bpy.data.objects.get(n)
            if o is None:
                raise RuntimeError("Blender has no object named %r" % n)
            objs.append(o)
    else:
        objs = list(bpy.context.selected_objects)
        if not objs and bpy.context.view_layer.objects.active:
            objs = [bpy.context.view_layer.objects.active]
    out, seen = [], set()

    def add(o):
        if o.name in seen:
            return
        seen.add(o.name)
        if o.type in {"MESH", "CURVE", "SURFACE", "META", "FONT"}:
            out.append(o)
        for c in o.children:
            add(c)

    for o in objs:
        add(o)
    return out


def export_meshes(args, joint_names=None, objs=None):
    """Meshes as Roblox data. joint_names (from export_model): {object name: name} and {(armature, bone): name};
    with it, meshes deformed by an armature are split by the bone that moves each triangle most, and every entry
    gets the "joint" it moves with."""
    names = args.get("objects") or None
    texture_size = int(max(64, min(1024, args.get("texture_size") or _setting("texture_size", 512))))
    scale = float(args.get("scale") or _setting("scale", 1.0))
    if objs is None:
        objs = _mesh_objects(names, args.get("collection"))
    if not objs:
        raise RuntimeError("Nothing to send: select one or more mesh objects in Blender.")
    depsgraph = bpy.context.evaluated_depsgraph_get()
    meshes, textures, warnings = [], {}, []
    tex_keys = {}

    for obj in objs:
        eval_obj = obj.evaluated_get(depsgraph)
        try:
            me = eval_obj.to_mesh(preserve_all_data_layers=True, depsgraph=depsgraph) if joint_names is not None else eval_obj.to_mesh()
        except RuntimeError:
            warnings.append("%s: could not be converted to a mesh" % obj.name)
            continue
        try:
            me.calc_loop_triangles()
            n_tris = len(me.loop_triangles)
            if n_tris == 0:
                warnings.append("%s: has no faces" % obj.name)
                continue
            n_loops = len(me.loops)
            n_verts = len(me.vertices)

            co = np.empty(n_verts * 3, dtype=np.float64)
            me.vertices.foreach_get("co", co)
            co = co.reshape(-1, 3)
            mw = np.array(obj.matrix_world, dtype=np.float64)
            world = co @ mw[:3, :3].T + mw[:3, 3]

            loop_verts = np.empty(n_loops, dtype=np.int64)
            me.loops.foreach_get("vertex_index", loop_verts)
            normals = _corner_normals(me, n_loops).astype(np.float64)
            nmat = np.linalg.inv(mw[:3, :3]).T
            normals = normals @ nmat.T
            lens = np.linalg.norm(normals, axis=1, keepdims=True)
            normals = normals / np.where(lens < 1e-12, 1.0, lens)
            uvs = _corner_uvs(me, n_loops)
            colors = _corner_colors(me, loop_verts)

            tri_loops = np.empty(n_tris * 3, dtype=np.int64)
            me.loop_triangles.foreach_get("loops", tri_loops)
            tri_loops = tri_loops.reshape(-1, 3)
            tri_mats = np.empty(n_tris, dtype=np.int64)
            me.loop_triangles.foreach_get("material_index", tri_mats)

            # which joint moves each triangle: the object itself, or (skinned meshes) its strongest bone
            joint_list = [joint_names["objects"].get(obj.name, obj.name)] if joint_names is not None else [None]
            tri_joint = np.zeros(n_tris, dtype=np.int64)
            arm, groups = _skin_info(obj) if joint_names is not None else (None, None)
            if arm is not None:
                dom = np.full(n_verts, -1, dtype=np.int64)
                for v in me.vertices:
                    best, bw = -1, 0.0
                    for g in v.groups:
                        if g.group in groups and g.weight > bw:
                            best, bw = g.group, g.weight
                    dom[v.index] = best
                tv = dom[loop_verts[tri_loops]]
                tj = np.where((tv[:, 0] == tv[:, 1]) | (tv[:, 0] == tv[:, 2]), tv[:, 0], np.where(tv[:, 1] == tv[:, 2], tv[:, 1], tv[:, 0]))
                gid_to_joint = {}
                for gi in np.unique(tj):
                    if gi < 0:
                        gid_to_joint[gi] = 0
                        continue
                    jn = joint_names["bones"].get((arm.name, groups[int(gi)]))
                    if jn not in joint_list:
                        joint_list.append(jn)
                    gid_to_joint[gi] = joint_list.index(jn)
                tri_joint = np.array([gid_to_joint[g] for g in tj], dtype=np.int64)

            slots = obj.material_slots
            combos = sorted(set(zip(tri_mats.tolist(), tri_joint.tolist())))
            n_mats = len(np.unique(tri_mats))
            for mi, ji in combos:
                mat = slots[mi].material if mi < len(slots) else None
                minfo = _material_info(mat)
                tex_key = None
                if minfo["image"] is not None and uvs is not None:
                    img = minfo["image"]
                    if img.name not in tex_keys:
                        try:
                            textures[img.name] = _image_rgba(img, texture_size)
                            tex_keys[img.name] = img.name
                        except Exception as e:
                            tex_keys[img.name] = None
                            warnings.append("texture %s: %s" % (img.name, e))
                    tex_key = tex_keys[img.name]
                mat_tris = tri_loops[(tri_mats == mi) & (tri_joint == ji)]
                joint = joint_list[ji]
                chunks = [mat_tris[i:i + MAX_TRIS_PER_MESH] for i in range(0, len(mat_tris), MAX_TRIS_PER_MESH)]
                for ci, chunk in enumerate(chunks):
                    corners = chunk.reshape(-1)
                    cols = [loop_verts[corners][:, None].astype(np.float64), np.round(normals[corners], 4)]
                    if uvs is not None:
                        cols.append(np.round(uvs[corners].astype(np.float64), 5))
                    if colors is not None:
                        cols.append(np.round(colors[corners].astype(np.float64), 3))
                    keys = np.hstack(cols)
                    uniq, first_idx, inverse = np.unique(keys, axis=0, return_index=True, return_inverse=True)
                    inverse = inverse.reshape(-1)
                    sel = corners[first_idx]
                    if len(uniq) > MAX_VERTS_PER_MESH:
                        warnings.append("%s: chunk has %d vertices (limit %d); some may be dropped by Roblox" % (obj.name, len(uniq), MAX_VERTS_PER_MESH))

                    p = world[loop_verts[sel]]
                    p = np.stack([p[:, 0], p[:, 2], -p[:, 1]], axis=1) * scale  # Blender Z-up -> Roblox Y-up
                    lo, hi = p.min(axis=0), p.max(axis=0)
                    center = (lo + hi) / 2.0
                    p = p - center
                    n = normals[sel]
                    n = np.stack([n[:, 0], n[:, 2], -n[:, 1]], axis=1)

                    name = joint if (joint and len(joint_list) > 1 and ji > 0) else obj.name
                    if n_mats > 1:
                        name += "_" + (mat.name if mat else "Material%d" % mi)
                    if len(chunks) > 1:
                        name += "_%d" % (ci + 1)
                    entry = {
                        "object": obj.name,
                        "name": name,
                        "center": [round(float(c), 5) for c in center],
                        "positions": np.round(p, 5).reshape(-1).tolist(),
                        "normals": np.round(n, 4).reshape(-1).tolist(),
                        "indices": inverse.astype(np.int64).tolist(),
                        "color": minfo["color"],
                        "alpha": round(minfo["alpha"], 4),
                        "material": minfo["material"],
                    }
                    if uvs is not None:
                        uv = uvs[sel].astype(np.float64)
                        entry["uvs"] = np.round(np.stack([uv[:, 0], 1.0 - uv[:, 1]], axis=1), 5).reshape(-1).tolist()
                    if colors is not None:
                        entry["colors"] = np.round(colors[sel].astype(np.float64), 3).reshape(-1).tolist()
                    if tex_key:
                        entry["texture"] = tex_key
                    if joint:
                        entry["joint"] = joint
                    meshes.append(entry)
        finally:
            eval_obj.to_mesh_clear()
    return {"meshes": meshes, "textures": textures, "warnings": warnings, "scale": scale}


# ---------------------------------------------------------------------------
# Rigs and animations: Blender objects / bones -> Roblox Motor6D joints + KeyframeSequences
# ---------------------------------------------------------------------------
# Every exported mesh piece moves with one "joint": its object, or for a mesh deformed by an armature, the bone with
# the most weight on it (the mesh is split into rigid pieces per bone; Roblox gets no skinning). Animations are
# sampled frame by frame from the evaluated scene, so keyframes, constraints, drivers and bone parenting all come
# through. Each joint's pose is its movement relative to its parent joint, around the joint's rest position.

import re as _re
from mathutils import Matrix as _Matrix, Vector as _Vector

_AXES = _Matrix(((1.0, 0.0, 0.0), (0.0, 0.0, 1.0), (0.0, -1.0, 0.0)))  # Blender (x, y, z) -> Roblox (x, z, -y)
_LOOP_WORDS = _re.compile(r"walk|run|idle|swim|fly|loop|cycle|trot|gallop|hop|crawl|flap|breath", _re.I)
_MOVE_WORDS = _re.compile(r"walk|run|swim|fly|trot|gallop|hop|crawl", _re.I)
_BONE_PATH = _re.compile(r'pose\.bones\["(.+?)"\]')


def _skin_info(obj):
    """(armature, {vertex group index: bone name}) when an armature deforms obj, else (None, None)."""
    for m in obj.modifiers:
        if m.type == "ARMATURE" and m.object is not None and m.object.type == "ARMATURE":
            bones = m.object.data.bones
            groups = {vg.index: vg.name for vg in obj.vertex_groups if vg.name in bones and bones[vg.name].use_deform}
            if groups:
                return m.object, groups
    return None, None


def _armatures_of(objs):
    arms = []
    for o in objs:
        a, _ = _skin_info(o)
        p = o
        while p is not None:
            if p.parent is not None and p.parent.type == "ARMATURE" and p.parent not in arms:
                arms.append(p.parent)
            p = p.parent
        if a is not None and a not in arms:
            arms.append(a)
    return arms


@contextlib.contextmanager
def _rest_pose(arms):
    saved = [(a, a.data.pose_position) for a in arms]
    try:
        for a in arms:
            a.data.pose_position = "REST"
        bpy.context.view_layer.update()
        yield
    finally:
        for a, p in saved:
            a.data.pose_position = p
        bpy.context.view_layer.update()


def _fcurve_paths(action):
    """[(slot or None, data_path)] for legacy and layered (Blender 4.4+) actions."""
    out = []
    try:
        for c in action.fcurves:
            out.append((None, c.data_path))
    except Exception:
        pass
    try:
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    slot = getattr(bag, "slot", None)
                    for c in bag.fcurves:
                        out.append((slot, c.data_path))
    except Exception:
        pass
    return out


def _slot_name(slot):
    n = getattr(slot, "name_display", None)
    if n:
        return n
    ident = getattr(slot, "identifier", "") or ""
    return ident[2:] if len(ident) > 2 else ident


def _assign_action(idblock, action):
    ad = idblock.animation_data or idblock.animation_data_create()
    ad.action = action
    if action is not None and hasattr(ad, "action_slot"):
        slots = [s for s in getattr(action, "slots", []) or [] if getattr(s, "target_id_type", "OBJECT") in ("OBJECT", "UNSPECIFIED")]
        cur = ad.action_slot
        if cur is None or all(cur != s for s in slots):
            match = next((s for s in slots if _slot_name(s) == idblock.name), None)
            if match is None and len(slots) == 1:
                match = slots[0]
            if match is not None:
                try:
                    ad.action_slot = match
                except Exception:
                    pass


def _current_action(idblock):
    ad = idblock.animation_data
    return (ad.action, getattr(ad, "action_slot", None)) if ad else (None, None)


def _restore_action(idblock, saved):
    action, slot = saved
    if idblock.animation_data is None and action is None:
        return
    ad = idblock.animation_data or idblock.animation_data_create()
    ad.action = action
    if slot is not None and hasattr(ad, "action_slot"):
        try:
            ad.action_slot = slot
        except Exception:
            pass


def _range_of(action):
    try:
        a, b = action.frame_range
    except Exception:
        return None
    return (int(math.floor(a)), int(math.ceil(b)))


def _clip_name(action):
    # FBX files name actions "Armature|Walk": keep "Walk"
    return action.name.split("|")[-1].strip() or action.name


def _clip_props(name):
    # by name: a jump also starts and ends in the rest pose, so "same first and last pose" says nothing
    loop = bool(_LOOP_WORDS.search(name or ""))
    if _re.search(r"idle|breath", name or "", _re.I):
        prio = "Idle"
    elif _MOVE_WORDS.search(name or ""):
        prio = "Movement"
    else:
        prio = "Action"
    return loop, prio


def _rt(m4, scale):
    """Blender world delta (4x4) -> Roblox (rotation 3x3 Matrix, translation Vector), scale removed."""
    loc, rot, _ = m4.decompose()
    return _AXES @ rot.to_matrix() @ _AXES.transposed(), (_AXES @ loc) * scale


def _pose_values(R, t):
    return [round(float(t[0]), 4), round(float(t[1]), 4), round(float(t[2]), 4)] + [round(float(R[i][j]), 5) for i in range(3) for j in range(3)]


def _reduce_keyframes(frames, names, pos_tol=0.01, rot_tol=0.012):
    """Drop frames that the frames around them already give by linear interpolation."""
    if len(frames) <= 2:
        return frames
    arr = {n: np.array([f["poses"][n] for f in frames], dtype=np.float64) for n in names}
    keep = [0]
    for i in range(1, len(frames) - 1):
        a, b = keep[-1], i + 1
        ta, tb, ti = frames[a]["t"], frames[b]["t"], frames[i]["t"]
        w = (ti - ta) / (tb - ta) if tb > ta else 0.0
        ok = True
        for n in names:
            lerp = arr[n][a] * (1 - w) + arr[n][b] * w
            d = np.abs(lerp - arr[n][i])
            if d[:3].max() > pos_tol or d[3:].max() > rot_tol:
                ok = False
                break
        if not ok:
            keep.append(i)
    keep.append(len(frames) - 1)
    return [frames[i] for i in keep]


def export_model(args):
    """export_meshes plus a rig: {meshes, textures, warnings, scale, joints, clips}.
    args: objects | collection, height (studs: scales the model to this height), scale, texture_size,
    animations (default true), clips [{name, action, start, end}] to pick or name animations."""
    objs = _mesh_objects(args.get("objects") or None, args.get("collection"))
    if not objs:
        raise RuntimeError("Nothing to send: select one or more mesh objects in Blender.")
    scene = bpy.context.scene
    arms = _armatures_of(objs)
    warnings = []

    # joint names: objects by name; bones by name, made unique against objects and other armatures
    joint_names = {"objects": {o.name: o.name for o in objs}, "bones": {}}
    taken = set(joint_names["objects"].values())
    bone_counts = {}
    for a in arms:
        for b in a.data.bones:
            bone_counts[b.name] = bone_counts.get(b.name, 0) + 1
    for a in arms:
        for b in a.data.bones:
            n = b.name if (b.name not in taken and bone_counts[b.name] == 1) else "%s_%s" % (a.name, b.name)
            joint_names["bones"][(a.name, b.name)] = n
            taken.add(n)

    with _rest_pose(arms):
        exp_args = dict(args)
        if args.get("height"):
            pts = [o.matrix_world @ _Vector(c) for o in objs for c in o.bound_box]
            zext = max(p.z for p in pts) - min(p.z for p in pts)
            if zext > 1e-6:
                exp_args["scale"] = float(args["height"]) / zext
        exp = export_meshes(exp_args, joint_names=joint_names, objs=objs)
        scale = exp["scale"]
        warnings.extend(exp.get("warnings") or [])

        # the joints that carry geometry, with their rest matrices (world)
        used = []
        for m in exp["meshes"]:
            j = m.get("joint")
            if j and j not in used:
                used.append(j)
        by_name = {}
        for o in objs:
            n = joint_names["objects"][o.name]
            if n in used:
                by_name[n] = {"name": n, "kind": "object", "obj": o, "rest": o.matrix_world.copy()}
        for a in arms:
            for b in a.data.bones:
                n = joint_names["bones"][(a.name, b.name)]
                if n in used:
                    by_name[n] = {"name": n, "kind": "bone", "arm": a, "bone": b.name, "rest": a.matrix_world @ b.matrix_local}

    def object_parent(o):
        child, p = o, o.parent
        while p is not None:
            pn = joint_names["objects"].get(p.name)
            if pn in by_name:
                return pn
            if child.parent_type == "BONE" and p.type == "ARMATURE" and child.parent_bone:
                b = p.data.bones.get(child.parent_bone)
                while b is not None:
                    bn = joint_names["bones"].get((p.name, b.name))
                    if bn in by_name:
                        return bn
                    b = b.parent
            child, p = p, p.parent
        return None

    for j in by_name.values():
        if j["kind"] == "object":
            j["parent"] = object_parent(j["obj"])
        else:
            a = j["arm"]
            b = a.data.bones[j["bone"]].parent
            parent = None
            while b is not None and parent is None:
                bn = joint_names["bones"].get((a.name, b.name))
                if bn in by_name:
                    parent = bn
                b = b.parent if parent is None else b
            j["parent"] = parent if parent is not None else object_parent(a)
    # parents before children
    order, seen = [], set()

    def visit(n):
        if n in seen or n not in by_name:
            return
        seen.add(n)
        if by_name[n]["parent"]:
            visit(by_name[n]["parent"])
        order.append(n)

    for n in used:
        visit(n)
    joints = [by_name[n] for n in order]
    rest_inv = {j["name"]: j["rest"].inverted_safe() for j in joints}
    pivots = {j["name"]: (_AXES @ j["rest"].translation) * scale for j in joints}

    # which animations to bring
    clips = []
    want = args.get("clips")
    if args.get("animations", True) is False:
        want = []
    obj_joint_objs = [j["obj"] for j in joints if j["kind"] == "object"]
    obj_names = {o.name for o in obj_joint_objs}

    def bone_action_fits(action, arm):
        bones = {m.group(1) for _, p in _fcurve_paths(action) for m in [_BONE_PATH.match(p)] if m}
        if not bones:
            return False
        return len(bones & set(arm.data.bones.keys())) >= max(1, 0.5 * len(bones))

    if want:
        for c in want:
            act = bpy.data.actions.get(c.get("action")) if c.get("action") else None
            if c.get("action") and act is None:
                warnings.append("no action named %r" % c.get("action"))
                continue
            clips.append({"name": c.get("name") or (act.name if act else "Animation"), "action": act, "start": c.get("start"), "end": c.get("end"), "loop": c.get("loop"), "priority": c.get("priority")})
    elif want is None:
        for a in arms:
            cur, _ = _current_action(a)
            acts = [x for x in bpy.data.actions if bone_action_fits(x, a)]
            if cur is not None and cur in acts:
                acts.remove(cur)
                acts.insert(0, cur)
            for x in acts:
                if all(c["action"] != x for c in clips):
                    clips.append({"name": _clip_name(x), "action": x, "start": None, "end": None})
        if obj_joint_objs:
            current = [_current_action(o)[0] for o in obj_joint_objs]
            current = [x for x in current if x is not None and not any(_BONE_PATH.match(p) for _, p in _fcurve_paths(x))]
            shared = []
            for x in bpy.data.actions:
                slots = [s for s in getattr(x, "slots", []) or [] if _slot_name(s) in obj_names]
                if len(slots) >= 2 and not any(_BONE_PATH.match(p) for _, p in _fcurve_paths(x)):
                    shared.append(x)
            for x in shared:
                if all(c["action"] != x for c in clips):
                    clips.append({"name": _clip_name(x), "action": x, "start": None, "end": None, "objects": True})
            rest_current = [x for x in current if x not in shared]
            if rest_current:
                names = sorted({x.name for x in rest_current})
                prefix = os.path.commonprefix(names).strip(" ._-") if len(names) > 1 else names[0]
                ranges = [r for r in (_range_of(x) for x in rest_current) if r]
                clips.append({"name": prefix or "Animation", "action": None, "start": min(r[0] for r in ranges) if ranges else scene.frame_start, "end": max(r[1] for r in ranges) if ranges else scene.frame_end})

    out_clips = []
    if clips and joints:
        fps = scene.render.fps / (scene.render.fps_base or 1.0)
        saved_frame = scene.frame_current
        touched = set(arms) | set(obj_joint_objs)
        saved_actions = {o: _current_action(o) for o in touched}
        try:
            for c in clips:
                act = c["action"]
                if act is not None:
                    is_bone = any(_BONE_PATH.match(p) for _, p in _fcurve_paths(act))
                    if is_bone:
                        for a in arms:
                            if bone_action_fits(act, a):
                                _assign_action(a, act)
                    else:
                        slot_names = {_slot_name(s) for s in getattr(act, "slots", []) or []}
                        for o in obj_joint_objs:
                            if not slot_names or o.name in slot_names:
                                _assign_action(o, act)
                            else:
                                _restore_action(o, (None, None))
                rng = _range_of(act) if act is not None else None
                start = int(c["start"] if c.get("start") is not None else (rng[0] if rng else scene.frame_start))
                end = int(c["end"] if c.get("end") is not None else (rng[1] if rng else scene.frame_end))
                if end <= start:
                    warnings.append("animation %s has no length (frames %d-%d): skipped" % (c["name"], start, end))
                    continue
                if end - start > 2000:
                    warnings.append("animation %s is long (%d frames): only the first 2000 are used" % (c["name"], end - start))
                    end = start + 2000
                frames = []
                for f in range(start, end + 1):
                    scene.frame_set(f)
                    dg = bpy.context.evaluated_depsgraph_get()
                    deltas = {}
                    for j in joints:
                        if j["kind"] == "object":
                            w = j["obj"].evaluated_get(dg).matrix_world
                        else:
                            ae = j["arm"].evaluated_get(dg)
                            w = ae.matrix_world @ ae.pose.bones[j["bone"]].matrix
                        deltas[j["name"]] = _rt(w @ rest_inv[j["name"]], scale)
                    poses = {}
                    for j in joints:
                        Rj, tj = deltas[j["name"]]
                        if j["parent"]:
                            Rp, tp = deltas[j["parent"]]
                            RpT = Rp.transposed()
                            M = RpT @ Rj
                            cvec = RpT @ (tj - tp)
                        else:
                            M, cvec = Rj, tj
                        p = pivots[j["name"]]
                        poses[j["name"]] = _pose_values(M, M @ p + cvec - p)
                    frames.append({"t": round((f - start) / fps, 4), "poses": poses})
                names = [j["name"] for j in joints]
                loop, prio = _clip_props(c["name"])
                if c.get("loop") is not None:
                    loop = bool(c["loop"])
                if c.get("priority"):
                    prio = str(c["priority"])
                kept = _reduce_keyframes(frames, names)
                out_clips.append({"name": c["name"], "loop": loop, "priority": prio, "length": frames[-1]["t"], "keyframes": kept, "frames": len(frames)})
        finally:
            for o, sv in saved_actions.items():
                _restore_action(o, sv)
            scene.frame_set(saved_frame)

    exp["joints"] = [{"name": j["name"], "parent": j["parent"], "pivot": [round(float(v), 5) for v in pivots[j["name"]]]} for j in joints]
    exp["clips"] = out_clips
    exp["warnings"] = warnings
    if not joints:
        warnings.append("nothing to rig: no meshes")
    return exp


def list_collections(args):
    """Collections that hold one model each: the scene's top-level collections with meshes, or, when everything
    sits in one collection, its sub-collections."""
    def meshes(c):
        return sum(1 for o in c.all_objects if o.type in {"MESH", "CURVE", "SURFACE", "META", "FONT"})

    top = [c for c in bpy.context.scene.collection.children if meshes(c)]
    if len(top) == 1 and sum(1 for c in top[0].children if meshes(c)) >= 2:
        top = [c for c in top[0].children if meshes(c)]
    return {"collections": [{"name": c.name, "meshes": meshes(c)} for c in top]}

def save_objects_copy(args):
    """Write objects (and their meshes, materials, images, armatures) into a new .blend file without changing the
    open file, so a separate Blender can render them (icons and thumbnails)."""
    objs = _mesh_objects(args.get("objects") or None, args.get("collection"))
    if not objs:
        raise RuntimeError("Nothing to render: select one or more mesh objects in Blender.")
    blocks = set(objs)
    for o in objs:
        p = o.parent
        while p is not None:
            blocks.add(p)
            p = p.parent
    path = os.path.join(tempfile.gettempdir(), "robloxstudio_bridge_objects_%s.blend" % uuid.uuid4().hex)
    bpy.data.libraries.write(path, blocks, path_remap="ABSOLUTE", fake_user=True)
    return {"file": path, "objects": [o.name for o in objs], "frame": bpy.context.scene.frame_current}

# ---------------------------------------------------------------------------
# Roblox -> Blender parts
# ---------------------------------------------------------------------------

def _box(sx, sy, sz):
    x, y, z = sx / 2, sy / 2, sz / 2
    v = [(-x, -y, -z), (x, -y, -z), (x, y, -z), (-x, y, -z), (-x, -y, z), (x, -y, z), (x, y, z), (-x, y, z)]
    f = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (2, 3, 7, 6), (1, 2, 6, 5), (0, 4, 7, 3)]
    return v, f


def _wedge(sx, sy, sz):
    # Roblox wedge: tall face at +Z, slope descends toward -Z.
    x, y, z = sx / 2, sy / 2, sz / 2
    v = [(-x, -y, -z), (x, -y, -z), (x, -y, z), (-x, -y, z), (-x, y, z), (x, y, z)]
    f = [(0, 1, 2, 3), (3, 2, 5, 4), (0, 4, 5, 1), (0, 3, 4), (1, 5, 2)]
    return v, f


def _corner_wedge(sx, sy, sz):
    x, y, z = sx / 2, sy / 2, sz / 2
    v = [(-x, -y, -z), (x, -y, -z), (x, -y, z), (-x, -y, z), (x, y, -z)]
    f = [(0, 3, 2, 1), (0, 1, 4), (1, 2, 4), (2, 3, 4), (3, 0, 4)]
    return v, f


def _cylinder(sx, sy, sz, segments=24):
    # Roblox cylinders run along the X axis.
    r = min(sy, sz) / 2
    hx = sx / 2
    v, f = [], []
    for side in (-hx, hx):
        for i in range(segments):
            a = 2 * math.pi * i / segments
            v.append((side, r * math.cos(a), r * math.sin(a)))
    for i in range(segments):
        j = (i + 1) % segments
        f.append((i, j, segments + j, segments + i))
    f.append(tuple(reversed(range(segments))))
    f.append(tuple(range(segments, 2 * segments)))
    return v, f


def _sphere(sx, sy, sz, rings=12, segments=24):
    r = min(sx, sy, sz) / 2
    v = [(0, r, 0)]
    for i in range(1, rings):
        phi = math.pi * i / rings
        for j in range(segments):
            th = 2 * math.pi * j / segments
            v.append((r * math.sin(phi) * math.cos(th), r * math.cos(phi), r * math.sin(phi) * math.sin(th)))
    v.append((0, -r, 0))
    f = []
    for j in range(segments):
        f.append((0, 1 + (j + 1) % segments, 1 + j))
    for i in range(rings - 2):
        a, b = 1 + i * segments, 1 + (i + 1) * segments
        for j in range(segments):
            jn = (j + 1) % segments
            f.append((a + j, a + jn, b + jn, b + j))
    last = len(v) - 1
    base = 1 + (rings - 2) * segments
    for j in range(segments):
        f.append((base + j, base + (j + 1) % segments, last))
    return v, f


SHAPES = {"Block": _box, "Wedge": _wedge, "CornerWedge": _corner_wedge, "Cylinder": _cylinder, "Ball": _sphere}


def _ensure_nodes(mat):
    # Blender 5 gives new materials a node tree and deprecates use_nodes; older versions need it switched on.
    if getattr(mat, "node_tree", None) is None or _principled(mat) is None:
        try:
            mat.use_nodes = True
        except Exception:
            pass


def _roblox_material(color, transparency, mat_name):
    r, g, b = color
    key = "RBX_%02x%02x%02x_%s_%d" % (int(r * 255), int(g * 255), int(b * 255), mat_name or "Plastic", int(round(transparency * 100)))
    mat = bpy.data.materials.get(key)
    if mat:
        return mat
    mat = bpy.data.materials.new(key)
    lin = [_srgb_to_linear(c) for c in (r, g, b)]
    mat.diffuse_color = (*lin, 1.0 - transparency)
    _ensure_nodes(mat)
    bsdf = _principled(mat)
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (*lin, 1.0)
        if "Alpha" in bsdf.inputs:
            bsdf.inputs["Alpha"].default_value = 1.0 - transparency
        if mat_name in ("Metal", "DiamondPlate", "CorrodedMetal", "Foil") and "Metallic" in bsdf.inputs:
            bsdf.inputs["Metallic"].default_value = 1.0
        if mat_name == "Neon" and "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = (*lin, 1.0)
            if "Emission Strength" in bsdf.inputs:
                bsdf.inputs["Emission Strength"].default_value = 2.0
    if transparency > 0:
        for attr, value in (("blend_method", "BLEND"), ("surface_render_method", "BLENDED")):
            try:
                setattr(mat, attr, value)
            except Exception:
                pass
    return mat


def import_parts(args):
    parts = args.get("parts") or []
    if not parts:
        raise RuntimeError("No parts received from Roblox.")
    scale = float(args.get("scale") or _setting("scale", 1.0)) or 1.0
    to_b = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]], dtype=np.float64)  # Roblox (x,y,z) -> Blender (x,-z,y)
    created = updated = 0
    warnings = list(args.get("notes") or [])
    collections = {}

    for p in parts:
        root = str(p.get("root") or "Roblox")
        coll = collections.get(root)
        if coll is None:
            name = "Roblox: " + root
            coll = bpy.data.collections.get(name)
            if coll is None:
                coll = bpy.data.collections.new(name)
                bpy.context.scene.collection.children.link(coll)
            collections[root] = coll

        size = p.get("size") or [1, 1, 1]
        mesh_data = p.get("mesh")
        if mesh_data and mesh_data.get("positions"):
            pos = np.array(mesh_data["positions"], dtype=np.float64).reshape(-1, 3)
            idx = np.array(mesh_data["indices"], dtype=np.int64).reshape(-1, 3)
            verts_r, faces = pos, [tuple(int(i) for i in t) for t in idx]
        else:
            fn = SHAPES.get(p.get("shape"), _box)
            v, faces = fn(*size)
            verts_r = np.array(v, dtype=np.float64)
        verts_b = (verts_r @ to_b.T) / scale

        cf = p.get("cframe") or [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]
        t = np.array(cf[:3], dtype=np.float64)
        rot = np.array(cf[3:12], dtype=np.float64).reshape(3, 3)
        rot_b = to_b @ rot @ to_b.T
        t_b = (to_b @ t) / scale
        matrix = [[rot_b[0][0], rot_b[0][1], rot_b[0][2], t_b[0]],
                  [rot_b[1][0], rot_b[1][1], rot_b[1][2], t_b[1]],
                  [rot_b[2][0], rot_b[2][1], rot_b[2][2], t_b[2]],
                  [0, 0, 0, 1]]

        path = str(p.get("path") or p.get("name") or "Part")
        obj = None
        for o in coll.objects:
            if o.get("rbx_path") == path:
                obj = o
                break
        me = bpy.data.meshes.new(str(p.get("name") or "Part"))
        me.from_pydata([tuple(map(float, v)) for v in verts_b], [], faces)
        me.validate(clean_customdata=False)
        me.update()
        for poly in me.polygons:
            poly.use_smooth = p.get("shape") in ("Ball", "Mesh")
        mat = _roblox_material(p.get("color") or [0.64, 0.64, 0.64], float(p.get("transparency") or 0), p.get("material"))
        me.materials.append(mat)

        if obj is None:
            obj = bpy.data.objects.new(str(p.get("name") or "Part"), me)
            coll.objects.link(obj)
            created += 1
        else:
            old = obj.data
            obj.data = me
            if old.users == 0:
                bpy.data.meshes.remove(old)
            updated += 1
        from mathutils import Matrix
        obj.matrix_world = Matrix(matrix)
        obj["rbx_path"] = path
        obj["rbx_class"] = str(p.get("class") or "")
        obj["rbx_material"] = str(p.get("material") or "")
    log("Imported %d part(s) from Roblox" % len(parts))
    return {"created": created, "updated": updated, "warnings": warnings}


# ---------------------------------------------------------------------------
# Other ops
# ---------------------------------------------------------------------------

def op_ping(args):
    return {"pong": True, "version": bpy.app.version_string, "file": bpy.data.filepath}


def op_run_python(args):
    code = args.get("code") or ""
    if not code.strip():
        raise RuntimeError("code is required")
    env = {"bpy": bpy, "C": bpy.context, "D": bpy.data, "np": np, "result": None, "__name__": "__bridge__"}
    buf = io.StringIO()
    error = None
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            exec(compile(code, "<bridge>", "exec"), env)
    except Exception:
        error = traceback.format_exc()
    result = env.get("result")
    try:
        json.dumps(result)
    except Exception:
        result = repr(result)
    out = buf.getvalue()
    if len(out) > 30000:
        out = out[:30000] + "\n... (output cut)"
    return {"stdout": out, "result": result, "error": error}


def op_get_scene(args):
    objs = list(bpy.context.scene.objects)
    active = bpy.context.view_layer.objects.active
    out = []
    for o in objs[:300]:
        entry = {
            "name": o.name,
            "type": o.type,
            "location": [round(v, 3) for v in o.location],
            "dimensions": [round(v, 3) for v in o.dimensions],
            "materials": [s.material.name for s in o.material_slots if s.material],
            "parent": o.parent.name if o.parent else None,
            "selected": o.select_get(),
            "active": o == active,
            "hidden": o.hide_get(),
        }
        if o.type == "MESH":
            entry["faces"] = len(o.data.polygons)
        out.append(entry)
    return {
        "file": bpy.data.filepath,
        "scene": bpy.context.scene.name,
        "version": bpy.app.version_string,
        "object_count": len(objs),
        "objects": out,
        "truncated": max(0, len(objs) - 300),
    }


def op_screenshot(args):
    path = os.path.join(tempfile.gettempdir(), "robloxstudio_bridge_view_%s.png" % uuid.uuid4().hex)
    for window in bpy.context.window_manager.windows:
        for area in window.screen.areas:
            if area.type == "VIEW_3D":
                with bpy.context.temp_override(window=window, area=area):
                    bpy.ops.screen.screenshot_area(filepath=path)
                try:
                    with open(path, "rb") as f:
                        data = f.read()
                finally:
                    if os.path.exists(path):
                        os.remove(path)
                return {"png_b64": base64.b64encode(data).decode("ascii"), "width": area.width, "height": area.height}
    raise RuntimeError("No 3D viewport is open in Blender.")


def op_send_selected_to(args):
    target = args.get("to") or "roblox"
    data = export_meshes({})
    push(target, "import_meshes", {"meshes": data["meshes"], "textures": data["textures"], "source": "blender"})
    log("Sent %d mesh part(s) to %s" % (len(data["meshes"]), target))
    return {"sent": len(data["meshes"]), "warnings": data["warnings"]}


OPS = {
    "ping": op_ping,
    "run_python": op_run_python,
    "get_scene": op_get_scene,
    "screenshot": op_screenshot,
    "export_meshes": export_meshes,
    "export_model": export_model,
    "list_collections": list_collections,
    "save_objects_copy": save_objects_copy,
    "import_parts": import_parts,
    "send_selected_to": op_send_selected_to,
}


# ---------------------------------------------------------------------------
# UI
# ---------------------------------------------------------------------------

class RSBRIDGE_Preferences(bpy.types.AddonPreferences):
    bl_idname = __name__

    bridge_url: bpy.props.StringProperty(name="Bridge URL", default=DEFAULT_URL)
    auto_connect: bpy.props.BoolProperty(name="Connect when Blender starts", default=True)
    scale: bpy.props.FloatProperty(name="Studs per Blender unit", default=1.0, min=0.001, soft_max=100.0)
    texture_size: bpy.props.IntProperty(name="Max texture size (px)", default=512, min=64, max=1024)
    bridge_script: bpy.props.StringProperty(name="bridge.js path (auto-start)", default="", subtype="FILE_PATH")

    def draw(self, context):
        col = self.layout.column()
        for prop in ("bridge_url", "auto_connect", "scale", "texture_size", "bridge_script"):
            col.prop(self, prop)


class RSBRIDGE_OT_connect(bpy.types.Operator):
    bl_idname = "robloxstudio_bridge.connect"
    bl_label = "Connect"
    bl_description = "Connect to (or disconnect from) the Roblox Studio Bridge"

    def execute(self, context):
        if _state["connected"]:
            disconnect()
            log("Disconnected")
        else:
            connect()
            log("Connecting...")
        return {"FINISHED"}


class RSBRIDGE_OT_send_to_roblox(bpy.types.Operator):
    bl_idname = "robloxstudio_bridge.send_to_roblox"
    bl_label = "Send Selection to Roblox"
    bl_description = "Send the selected meshes to Roblox Studio as MeshParts"

    def execute(self, context):
        try:
            data = export_meshes({})
        except Exception as e:
            self.report({"ERROR"}, str(e))
            return {"CANCELLED"}
        push("roblox", "import_meshes", {"meshes": data["meshes"], "textures": data["textures"], "source": "blender"})
        for w in data["warnings"]:
            self.report({"WARNING"}, w)
        log("Sent %d mesh part(s) to Roblox" % len(data["meshes"]))
        if not _state["peers"].get("roblox"):
            self.report({"WARNING"}, "Roblox Studio isn't connected yet; it will receive this when it connects.")
        return {"FINISHED"}


class RSBRIDGE_OT_pull_from_roblox(bpy.types.Operator):
    bl_idname = "robloxstudio_bridge.pull_from_roblox"
    bl_label = "Import Roblox Selection"
    bl_description = "Bring the parts selected in Roblox Studio into Blender"

    def execute(self, context):
        push("roblox", "send_selection_to", {"to": "blender"})
        log("Asked Roblox Studio for its selection...")
        return {"FINISHED"}


class RSBRIDGE_PT_panel(bpy.types.Panel):
    bl_label = "Roblox Studio Bridge"
    bl_idname = "RSBRIDGE_PT_panel"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Studio Bridge"

    def draw(self, context):
        layout = self.layout
        if not _state["connected"]:
            layout.label(text="Not connected", icon="UNLINKED")
        elif not _state["online"]:
            layout.label(text="Looking for the bridge...", icon="TIME")
        else:
            layout.label(text="Connected", icon="LINKED")
        peers = _state["peers"]
        row = layout.row()
        for name, label in (("ai", "AI"), ("roblox", "Roblox"), ("figma", "Figma")):
            row.label(text=label, icon="CHECKMARK" if peers.get(name) else "X")
        layout.operator("robloxstudio_bridge.connect", text="Disconnect" if _state["connected"] else "Connect", icon="PLUGIN")

        box = layout.box()
        box.label(text="Roblox Studio", icon="MESH_CUBE")
        box.operator("robloxstudio_bridge.send_to_roblox", icon="EXPORT")
        box.operator("robloxstudio_bridge.pull_from_roblox", icon="IMPORT")
        p = _prefs()
        if p:
            box.prop(p, "scale")
            box.prop(p, "texture_size")

        if _state["log"]:
            col = layout.box().column(align=True)
            for line in _state["log"][-6:]:
                col.label(text=line)


CLASSES = (
    RSBRIDGE_Preferences,
    RSBRIDGE_OT_connect,
    RSBRIDGE_OT_send_to_roblox,
    RSBRIDGE_OT_pull_from_roblox,
    RSBRIDGE_PT_panel,
)


def _auto_connect():
    if not bpy.app.background and _setting("auto_connect", True) and not _state["connected"]:
        connect()
    return None


def register():
    for cls in CLASSES:
        bpy.utils.register_class(cls)
    bpy.app.timers.register(_auto_connect, first_interval=1.0)


def unregister():
    disconnect()
    for cls in reversed(CLASSES):
        bpy.utils.unregister_class(cls)


if __name__ == "__main__":
    register()
