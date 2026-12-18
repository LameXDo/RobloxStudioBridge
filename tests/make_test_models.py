# Makes small test models for tests/test-blender-jobs.js:
#   blender -b --factory-startup --python tests/make_test_models.py -- OUT_FOLDER
# critter.fbx / critter.glb / critter.blend: a box body with a skinned two-bone leg (actions Walk and Jump);
# rock.obj: a plain mesh.
import math
import os
import sys

import bpy

out = sys.argv[sys.argv.index("--") + 1]
os.makedirs(out, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 24

arm_data = bpy.data.armatures.new("RigData")
arm = bpy.data.objects.new("Rig", arm_data)
scene.collection.objects.link(arm)
bpy.context.view_layer.objects.active = arm
bpy.ops.object.mode_set(mode="EDIT")
b1 = arm_data.edit_bones.new("Hip")
b1.head, b1.tail = (0, 0, 2), (0, 0, 1)
b2 = arm_data.edit_bones.new("Shin")
b2.head, b2.tail = (0, 0, 1), (0, 0, 0.1)
b2.parent = b1
bpy.ops.object.mode_set(mode="OBJECT")

bpy.ops.mesh.primitive_cylinder_add(vertices=8, radius=0.2, depth=2, location=(0, 0, 1))
leg = bpy.context.active_object
leg.name = "Leg"
bpy.ops.object.mode_set(mode="EDIT")
bpy.ops.mesh.subdivide(number_cuts=3)
bpy.ops.object.mode_set(mode="OBJECT")
mat = bpy.data.materials.new("LegRed")
mat.diffuse_color = (0.8, 0.1, 0.1, 1)
leg.data.materials.append(mat)
vh, vs = leg.vertex_groups.new(name="Hip"), leg.vertex_groups.new(name="Shin")
for v in leg.data.vertices:
    (vh if v.co.z + 1 >= 1.0 else vs).add([v.index], 1.0, "REPLACE")
leg.parent = arm
leg.modifiers.new("Armature", "ARMATURE").object = arm

bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 2.5))
body = bpy.context.active_object
body.name = "Body"
body.parent = arm
body.parent_type = "BONE"
body.parent_bone = "Hip"
body.matrix_parent_inverse = (arm.matrix_world @ arm.pose.bones["Hip"].matrix).inverted()

arm.animation_data_create()
for name, keys in (("Walk", [(1, 0, 0), (13, 30, -40), (25, 0, 0)]), ("Jump", [(1, 0, 0), (10, -20, 60), (20, 0, 0)])):
    act = bpy.data.actions.new(name)
    arm.animation_data.action = act
    for frame, hip, shin in keys:
        for bn, ang in (("Hip", hip), ("Shin", shin)):
            pb = arm.pose.bones[bn]
            pb.rotation_mode = "XYZ"
            pb.rotation_euler = (math.radians(ang), 0, 0)
            pb.keyframe_insert("rotation_euler", frame=frame)
    act.use_fake_user = True
arm.animation_data.action = bpy.data.actions["Walk"]
scene.frame_set(1)

bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out, "critter.blend"))
bpy.ops.export_scene.fbx(filepath=os.path.join(out, "critter.fbx"), bake_anim=True, bake_anim_use_all_actions=True, add_leaf_bones=False)
bpy.ops.export_scene.gltf(filepath=os.path.join(out, "critter.glb"), export_format="GLB", export_animations=True)

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=2, radius=1.5)
bpy.ops.wm.obj_export(filepath=os.path.join(out, "rock.obj"))
print("MADE TEST MODELS")
