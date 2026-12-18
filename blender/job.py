# Roblox Studio Bridge one-off jobs, in a separate hidden Blender that never touches your own scenes:
#   blender -b --factory-startup --python job.py -- JOB.json RESULT.json
#
# Tasks:
#   models: import model files (.fbx .glb .gltf .obj .stl .ply .blend) one by one and export each as Roblox data
#           (meshes, rig, animations), like blender_to_roblox does for objects in your Blender.
#   render: render a model (a .blend copy of your objects, Roblox parts, or a model file) for icons and thumbnails,
#           on a transparent background (the bridge adds the background).
#   convert: an image file (jpg, webp, ...) to PNG.
import importlib.util
import json
import math
import os
import sys
import traceback

import bpy
from mathutils import Euler, Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
MESHLIKE = {"MESH", "CURVE", "SURFACE", "META", "FONT"}


def load_core():
    spec = importlib.util.spec_from_file_location("robloxstudio_bridge_core", os.path.join(HERE, "robloxstudio_bridge.py"))
    core = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(core)
    core._setting = lambda name, default: default
    core._redraw = lambda: None
    return core


core = load_core()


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


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def _op(path):
    mod, name = path.split(".")
    return getattr(getattr(bpy.ops, mod), name)


IMPORTERS = {
    ".fbx": ("import_scene.fbx", {}),
    ".glb": ("import_scene.gltf", {}),
    ".gltf": ("import_scene.gltf", {}),
    ".obj": ("wm.obj_import", {}),
    ".stl": ("wm.stl_import", {}),
    ".ply": ("wm.ply_import", {}),
}


def import_file(path, collection=None):
    """Load a model file into an empty scene; returns the names of its visible mesh objects."""
    if not os.path.isfile(path):
        raise RuntimeError("file not found: %s" % path)
    ext = os.path.splitext(path)[1].lower()
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=path, load_ui=False)
    elif ext in IMPORTERS:
        reset()
        op, kw = IMPORTERS[ext]
        try:
            _op(op)(filepath=path, **kw)
        except AttributeError:
            raise RuntimeError("this Blender cannot import %s files" % ext)
    else:
        raise RuntimeError("not a model file Blender can read: %s" % os.path.basename(path))
    if collection:
        coll = bpy.data.collections.get(collection)
        if coll is None:
            raise RuntimeError("%s has no collection named %r" % (os.path.basename(path), collection))
        objs = [o for o in coll.all_objects if o.type in MESHLIKE]
    else:
        objs = [o for o in bpy.context.scene.objects if o.type in MESHLIKE and o.visible_get()]
    if not objs:
        raise RuntimeError("%s has no visible meshes" % os.path.basename(path))
    return [o.name for o in objs]


def task_models(job):
    out = []
    for item in job.get("items") or []:
        name = item.get("name") or os.path.splitext(os.path.basename(item.get("file", "")))[0]
        try:
            names = import_file(item["file"], item.get("collection"))
            args = {"objects": names}
            for k in ("height", "scale", "texture_size", "animations", "clips"):
                if item.get(k) is not None:
                    args[k] = item[k]
            exp = core.export_model(args)
            out.append({"name": name, "ok": True, "data": exp})
        except Exception as e:
            out.append({"name": name, "ok": False, "error": str(e), "trace": traceback.format_exc(limit=3)})
    return {"items": out}


# ---------------------------------------------------------------------------
# icons and thumbnails
# ---------------------------------------------------------------------------

def load_source(src):
    """Put the model into the scene; returns (objects, front) where front is the direction the model faces."""
    front = Vector((0, -1, 0))  # Blender models face -Y
    if src.get("blend"):
        reset()
        with bpy.data.libraries.load(src["blend"], link=False) as (data_from, data_to):
            data_to.objects = list(data_from.objects)
        for o in data_to.objects:
            if o is not None and o.name not in bpy.context.scene.collection.objects:
                bpy.context.scene.collection.objects.link(o)
        if src.get("frame") is not None:
            bpy.context.scene.frame_set(int(src["frame"]))
        keep = set(src.get("objects") or [])
        objs = [o for o in bpy.context.scene.objects if o.type in MESHLIKE and (not keep or o.name in keep)]
        for o in bpy.context.scene.objects:
            if o.type in MESHLIKE and keep and o.name not in keep:
                o.hide_render = True
    elif src.get("parts"):
        reset()
        core.import_parts({"parts": src["parts"]})
        objs = [o for o in bpy.context.scene.objects if o.type in MESHLIKE]
        front = Vector((0, 1, 0))  # Roblox models face -Z, which is +Y here
    elif src.get("file"):
        names = import_file(src["file"], src.get("collection"))
        objs = [bpy.data.objects[n] for n in names]
    else:
        raise RuntimeError("nothing to render")
    if not objs:
        raise RuntimeError("the model has no meshes to render")
    return objs, front


def bounds(objs):
    """Bounding box and the model's points (its evaluated vertices, at most ~40k), for a tight framing."""
    import numpy as np

    dg = bpy.context.evaluated_depsgraph_get()
    chunks = []
    for o in objs:
        ev = o.evaluated_get(dg)
        try:
            me = ev.to_mesh()
        except RuntimeError:
            me = None
        if me is not None and len(me.vertices):
            co = np.empty(len(me.vertices) * 3, dtype=np.float64)
            me.vertices.foreach_get("co", co)
            co = co.reshape(-1, 3)
            if len(co) > 40000:
                co = co[:: len(co) // 40000 + 1]
            mw = np.array(ev.matrix_world, dtype=np.float64)
            chunks.append(co @ mw[:3, :3].T + mw[:3, 3])
        else:
            chunks.append(np.array([tuple(ev.matrix_world @ Vector(c)) for c in ev.bound_box], dtype=np.float64))
        if me is not None:
            ev.to_mesh_clear()
    pts = np.concatenate(chunks)
    lo, hi = Vector(pts.min(axis=0)), Vector(pts.max(axis=0))
    return lo, hi, pts


def view_dir(front, angle):
    """Unit vector from the model's center to the camera."""
    presets = {"front": (0, 8), "three_quarter": (35, 18), "side": (90, 5), "top": (25, 60), "back": (180, 15)}
    if isinstance(angle, dict):
        yaw, pitch = float(angle.get("yaw", 35)), float(angle.get("pitch", 18))
    else:
        yaw, pitch = presets.get(str(angle or "three_quarter"), presets["three_quarter"])
    f = Vector((front.x, front.y, 0)).normalized()
    rot = Matrix.Rotation(math.radians(yaw), 3, "Z")
    d = rot @ f
    d = Vector((d.x * math.cos(math.radians(pitch)), d.y * math.cos(math.radians(pitch)), math.sin(math.radians(pitch))))
    return d.normalized()


def setup_scene(objs):
    scene = bpy.context.scene
    engine = None
    for e in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = e
            engine = e
            break
        except TypeError:
            continue
    if engine is None:
        scene.render.engine = "BLENDER_WORKBENCH"
        engine = "BLENDER_WORKBENCH"
    try:
        scene.eevee.taa_render_samples = 48
    except Exception:
        pass
    scene.render.film_transparent = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.resolution_percentage = 100
    try:
        scene.view_settings.view_transform = "Standard"
        scene.view_settings.look = "None"
    except Exception:
        pass
    world = bpy.data.worlds.new("RSB_IconWorld")
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (0.8, 0.85, 0.95, 1.0)
        bg.inputs[1].default_value = 0.35
    scene.world = world
    return engine


def add_lights(center, radius, cam_dir):
    def light(kind, energy, direction, size=None):
        data = bpy.data.lights.new("RSB_" + kind, kind)
        data.energy = energy
        if size and hasattr(data, "size"):
            data.size = size
        obj = bpy.data.objects.new("RSB_" + kind, data)
        bpy.context.scene.collection.objects.link(obj)
        obj.location = center + direction.normalized() * radius * 4
        obj.rotation_euler = (-direction).to_track_quat("-Z", "Y").to_euler()
        return obj

    up = Vector((0, 0, 1))
    side = cam_dir.cross(up).normalized()
    dist2 = (radius * 4) ** 2
    light("SUN", 1.7, cam_dir + side * 0.8 + up * 1.2)  # key, from above the camera's left
    fill = light("AREA", 6.0 * dist2, cam_dir - side * 1.2 + up * 0.2, size=radius * 3)  # soft fill
    rim = light("AREA", 14.0 * dist2, -cam_dir + up * 0.8, size=radius * 2)  # rim light from behind
    return fill, rim


def render(job):
    src = job.get("source") or {}
    objs, front = load_source(src)
    engine = setup_scene(objs)
    lo, hi, pts = bounds(objs)
    center = (lo + hi) / 2
    radius = max((hi - lo).length / 2, 0.01)
    d = view_dir(front, job.get("angle"))
    add_lights(center, radius, d)

    cam_data = bpy.data.cameras.new("RSB_IconCam")
    cam_data.lens = float(job.get("lens") or 50)
    cam = bpy.data.objects.new("RSB_IconCam", cam_data)
    bpy.context.scene.collection.objects.link(cam)
    bpy.context.scene.camera = cam
    rot = (-d).to_track_quat("-Z", "Y")
    cam.rotation_euler = rot.to_euler()
    rmat = rot.to_matrix()
    right, upv, back = rmat.col[0], rmat.col[1], rmat.col[2]

    results, warnings = [], []
    for out in job.get("outputs") or []:
        w, h = int(out["width"]), int(out["height"])
        margin = float(out.get("margin", 0.12))
        scene = bpy.context.scene
        scene.render.resolution_x, scene.render.resolution_y = w, h
        cam_data.sensor_fit = "AUTO"
        # the field of view along each image axis
        fov = 2 * math.atan(cam_data.sensor_width / (2 * cam_data.lens))
        fov_x, fov_y = (fov, 2 * math.atan(math.tan(fov / 2) * h / w)) if w >= h else (2 * math.atan(math.tan(fov / 2) * w / h), fov)
        tx, ty = math.tan(fov_x / 2) * (1 - 2 * margin), math.tan(fov_y / 2) * (1 - 2 * margin)
        # center the model in the picture, then the closest distance that keeps all of it inside (with the margin)
        import numpy as np

        R = np.array([tuple(right), tuple(upv), tuple(back)], dtype=np.float64)
        rel = (pts - np.array(tuple(center))) @ R.T
        cx = (rel[:, 0].max() + rel[:, 0].min()) / 2
        cy = (rel[:, 1].max() + rel[:, 1].min()) / 2
        aim = center + right * cx + upv * cy
        rel = (pts - np.array(tuple(aim))) @ R.T
        dist = float(max((rel[:, 2] + np.abs(rel[:, 0]) / max(tx, 1e-3)).max(), (rel[:, 2] + np.abs(rel[:, 1]) / max(ty, 1e-3)).max(), radius * 0.3))
        lift = float(out.get("lift", 0.0)) * radius
        cam.location = aim + back * dist + upv * lift
        cam_data.clip_start = max(dist / 1000, 0.001)
        cam_data.clip_end = dist + radius * 10
        scene.render.filepath = out["file"]
        try:
            bpy.ops.render.render(write_still=True)
        except Exception as e:
            if scene.render.engine != "BLENDER_WORKBENCH":
                warnings.append("%s failed (%s): used the simple Workbench renderer" % (engine, e))
                scene.render.engine = "BLENDER_WORKBENCH"
                scene.display.shading.light = "STUDIO"
                scene.display.shading.color_type = "MATERIAL"
                engine = "BLENDER_WORKBENCH"
                bpy.ops.render.render(write_still=True)
            else:
                raise
        results.append({"file": out["file"], "width": w, "height": h})
    return {"renders": results, "engine": engine, "warnings": warnings, "objects": len(objs)}


def convert(job):
    img = bpy.data.images.load(job["file"])
    img.filepath_raw = job["out"]
    img.file_format = "PNG"
    img.save()
    return {"file": job["out"], "width": img.size[0], "height": img.size[1]}


def main():
    lower_priority()
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    job_file, out_file = argv[0], argv[1]
    with open(job_file, "r", encoding="utf-8") as f:
        job = json.load(f)
    try:
        task = job.get("task")
        if task == "models":
            result = task_models(job)
        elif task == "render":
            result = render(job)
        elif task == "convert":
            result = convert(job)
        else:
            raise RuntimeError("unknown task %r" % task)
        result = {"ok": True, "result": result}
    except Exception as e:
        result = {"ok": False, "error": str(e), "trace": traceback.format_exc(limit=4)}
    with open(out_file + ".part", "w", encoding="utf-8") as f:
        json.dump(result, f)
    os.replace(out_file + ".part", out_file)


main()
