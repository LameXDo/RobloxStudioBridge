# Run by install.ps1:  blender -b --python install_addon.py -- <robloxstudio_bridge.py> <bridge.js>
# Installs and enables the Roblox Studio Bridge add-on in Blender's user preferences, and removes the add-on from
# before the rename ("claude_bridge") so the two never run side by side.
import sys

import bpy

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
if len(argv) < 2:
    raise SystemExit("usage: blender -b --python install_addon.py -- <robloxstudio_bridge.py> <bridge.js>")
addon_path, bridge_js = argv[0], argv[1]

for old in ("claude_bridge",):
    try:
        if old in bpy.context.preferences.addons:
            bpy.ops.preferences.addon_disable(module=old)
        bpy.ops.preferences.addon_remove(module=old)
        print("ROBLOXSTUDIO_BRIDGE_OLD_ADDON_REMOVED", old)
    except Exception as e:  # not installed: nothing to remove
        print("old add-on %s: %s" % (old, e))

bpy.ops.preferences.addon_install(filepath=addon_path, overwrite=True)
bpy.ops.preferences.addon_enable(module="robloxstudio_bridge")
bpy.context.preferences.addons["robloxstudio_bridge"].preferences.bridge_script = bridge_js
bpy.ops.wm.save_userpref()
print("ROBLOXSTUDIO_BRIDGE_ADDON_OK")
