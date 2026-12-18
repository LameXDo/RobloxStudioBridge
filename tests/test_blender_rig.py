# Checks the rig/animation export (export_model) in a background Blender:
#   blender -b --factory-startup --python tests/test_blender_rig.py
# Builds a skinned two-bone "leg" with Walk and Jump actions, and an object-animated "wing", then checks the joints,
# the clips, and that a pose rebuilt from the exported data puts a vertex where Blender has it.
import importlib.util
import math
import os
import sys

import bpy
from mathutils import Matrix, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("rsb_core", os.path.join(HERE, "..", "blender", "robloxstudio_bridge.py"))
core = importlib.util.module_from_spec(spec)
spec.loader.exec_module(core)
core._setting = lambda name, default: default

failures = []


def check(cond, what):
    print(("ok   " if cond else "FAIL ") + what)
    if not cond:
        failures.append(what)


bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 24

# --- armature with two bones, and a mesh skinned to it ---
arm_data = bpy.data.armatures.new("RigData")
arm = bpy.data.objects.new("Rig", arm_data)
scene.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm
bpy.ops.object.mode_set(mode="EDIT")
b1 = arm_data.edit_bones.new("Hip")
b1.head, b1.tail = (0, 0, 2), (0, 0, 1)
b2 = arm_data.edit_bones.new("Shin")
b2.head, b2.tail = (0, 0, 1), (0, 0, 0)
b2.parent = b1
bpy.ops.object.mode_set(mode="OBJECT")

me = bpy.data.meshes.new("LegMesh")
verts = [(-0.2, -0.2, z) for z in (0, 1, 2)] + [(0.2, -0.2, z) for z in (0, 1, 2)] + [(0.2, 0.2, z) for z in (0, 1, 2)] + [(-0.2, 0.2, z) for z in (0, 1, 2)]
faces = []
for side in range(4):
    a, b = side * 3, ((side + 1) % 4) * 3
    faces += [(a, b, b + 1, a + 1), (a + 1, b + 1, b + 2, a + 2)]
me.from_pydata(verts, [], faces)
leg = bpy.data.objects.new("Leg", me)
scene.collection.objects.link(leg)
leg.parent = arm
vg_hip, vg_shin = leg.vertex_groups.new(name="Hip"), leg.vertex_groups.new(name="Shin")
for i, v in enumerate(verts):
    (vg_hip if v[2] >= 1.5 else vg_shin).add([i], 1.0, "REPLACE")
    if abs(v[2] - 1) < 1e-6:
        vg_hip.add([i], 0.6, "REPLACE")
        vg_shin.add([i], 0.4, "REPLACE")
mod = leg.modifiers.new("Armature", "ARMATURE")
mod.object = arm


def bone_action(name, keys):
    act = bpy.data.actions.new(name)
    _ = core  # noqa
    arm.animation_data_create()
    arm.animation_data.action = act
    for frame, hip, shin in keys:
        scene.frame_set(frame)
        arm.pose.bones["Hip"].rotation_mode = "XYZ"
        arm.pose.bones["Shin"].rotation_mode = "XYZ"
        arm.pose.bones["Hip"].rotation_euler = (math.radians(hip), 0, 0)
        arm.pose.bones["Shin"].rotation_euler = (math.radians(shin), 0, 0)
        arm.pose.bones["Hip"].keyframe_insert("rotation_euler", frame=frame)
        arm.pose.bones["Shin"].keyframe_insert("rotation_euler", frame=frame)
    return act


walk = bone_action("Walk", [(1, 0, 0), (13, 30, -40), (25, 0, 0)])
jump = bone_action("Jump", [(1, 0, 0), (10, -20, 60), (20, 0, 0)])
arm.animation_data.action = walk

# --- an object-animated wing parented to nothing ---
bpy.ops.mesh.primitive_cube_add(size=0.5, location=(2, 0, 1.5))
wing = bpy.context.active_object
wing.name = "Wing"
for frame, ang in ((1, 0), (7, 45), (13, 0)):
    wing.rotation_euler = (0, math.radians(ang), 0)
    wing.keyframe_insert("rotation_euler", frame=frame)
scene.frame_set(1)

res = core.export_model({"objects": ["Leg", "Wing"]})
joints = {j["name"]: j for j in res["joints"]}
check(set(joints) == {"Hip", "Shin", "Wing"}, "joints are the two bones and the wing: %s" % sorted(joints))
check(joints["Shin"]["parent"] == "Hip", "Shin hangs from Hip")
check(joints["Hip"]["parent"] is None and joints["Wing"]["parent"] is None, "Hip and Wing hang from the root")
check(all(abs(a - b) < 1e-4 for a, b in zip(joints["Shin"]["pivot"], (0, 1, 0))), "Shin pivot is at the knee in Roblox space (0,1,0): %s" % joints["Shin"]["pivot"])
pieces = {m["joint"] for m in res["meshes"]}
check(pieces == {"Hip", "Shin", "Wing"}, "the leg mesh is split into a Hip and a Shin piece: %s" % sorted(pieces))
clips = {c["name"]: c for c in res["clips"]}
check({"Walk", "Jump"} <= set(clips), "Walk and Jump clips found: %s" % sorted(clips))
check(clips["Walk"]["loop"] and clips["Walk"]["priority"] == "Movement", "Walk loops, priority Movement")
check(not clips["Jump"]["loop"] and clips["Jump"]["priority"] == "Action", "Jump does not loop, priority Action")
check(abs(clips["Walk"]["length"] - 1.0) < 1e-3, "Walk is 1 s long (24 frames at 24 fps): %s" % clips["Walk"]["length"])
check(len(clips["Walk"]["keyframes"]) < clips["Walk"]["frames"], "keyframes were reduced (%d of %d)" % (len(clips["Walk"]["keyframes"]), clips["Walk"]["frames"]))
check(arm.animation_data.action == walk and scene.frame_current == 1, "the scene's action and frame are restored")
check(arm.data.pose_position == "POSE", "the armature is back in pose position")


# rebuild the Shin's world transform at Walk frame 13 from the exported poses and compare with Blender
def cf(v):
    R = Matrix(((v[3], v[4], v[5]), (v[6], v[7], v[8]), (v[9], v[10], v[11])))
    M = R.to_4x4()
    M.translation = Vector(v[:3])
    return M


def tr(p):
    return Matrix.Translation(Vector(p))


k13 = next(k for k in clips["Walk"]["keyframes"] if abs(k["t"] - 0.5) < 1e-3)
hipT, shinT = cf(k13["poses"]["Hip"]), cf(k13["poses"]["Shin"])
# Motor6D: Part1 = Part0 * C0 * T * C1^-1, with C0 = Part0^-1 * pivot, C1 = Part1^-1 * pivot (pivot = translation)
# -> world delta of a joint = parentDelta * pivot * T * pivot^-1
hip_delta = tr(joints["Hip"]["pivot"]) @ hipT @ tr(joints["Hip"]["pivot"]).inverted()
shin_delta = hip_delta @ tr(joints["Shin"]["pivot"]) @ shinT @ tr(joints["Shin"]["pivot"]).inverted()
foot_rest_rbx = Vector((0.2, 0.0, 0.2))  # Blender (0.2, -0.2, 0) -> Roblox (x, z, -y)
got = shin_delta @ foot_rest_rbx
scene.frame_set(13)
dg = bpy.context.evaluated_depsgraph_get()
ev = leg.evaluated_get(dg).to_mesh()
bl = ev.vertices[3].co  # vertex (0.2, -0.2, 0), fully on Shin
want = Vector((bl.x, bl.z, -bl.y))
leg.evaluated_get(dg).to_mesh_clear()
scene.frame_set(1)
check((got - want).length < 1e-3, "rebuilt foot position matches Blender at frame 13: %s vs %s" % (tuple(round(x, 4) for x in got), tuple(round(x, 4) for x in want)))

res2 = core.export_model({"objects": ["Leg", "Wing"], "height": 4})
check(abs(res2["scale"] - 4 / 2.0) < 1e-6, "height 4 scales the 2-unit-tall model by 2: %s" % res2["scale"])
res3 = core.export_model({"objects": ["Wing"], "animations": False})
check(res3["clips"] == [] and [j["name"] for j in res3["joints"]] == ["Wing"], "animations: false gives no clips")

print("RIG TESTS %s" % ("PASSED" if not failures else "FAILED: %d" % len(failures)))
sys.exit(1 if failures else 0)
