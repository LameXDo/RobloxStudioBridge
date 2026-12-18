# Roblox Studio Bridge

Links **Roblox Studio**, **Blender** and **Figma** with your AI agent (**Claude Code**, **Codex**, **Cursor**, **VS Code**, and any other MCP client) on your Windows PC.

```
 AI agent (MCP) ┐
 Roblox Studio ─┼── bridge (http://127.0.0.1:38741, local only) ──┬─ Blender (window, or hidden in the background)
               └────────────────────────────────────────────────┴─ Figma (plugin, or Figma links with the app closed)
```

## Install (Windows 10 or 11)

**One line:** open PowerShell and paste

```powershell
irm https://raw.githubusercontent.com/LameXDo/RobloxStudioBridge/main/get.ps1 | iex
```

**Or** download this repository (green **Code** button > **Download ZIP**, or `git clone`) and double-click **`setup.cmd`**.

The setup does everything, and it is safe to run again any time to update or repair:

| | What the setup does |
|---|---|
| Node.js | Uses yours (18 or newer). If there is none, it downloads a private copy for the bridge from nodejs.org (no admin needed, nothing else changes). |
| Roblox Studio | Finds it, or installs it with Roblox's official installer. Installs the bridge plugin into Studio's Plugins folder. |
| Blender | Finds it (3.6 or newer), or downloads the latest Blender from download.blender.org and installs it just for you (no admin needed, Start menu shortcut included). Installs and turns on the add-on. |
| Figma | Finds the desktop app, or installs it. Adds the bridge plugin to Figma's development plugins, so nobody has to import it by hand (if Figma was open, it is added the next time the bridge opens Figma, or press Fix on the setup page). |
| AI tools | Finds every AI tool on the PC and adds the `RobloxStudioBridge` MCP server to each one (list below). |
| Background | Runs the bridge hidden at low priority, starts it when you sign in to Windows, and adds the `RobloxStudioBridge` command. |

- It **asks before it downloads any app**. `setup.cmd --yes` installs whatever is missing without asking; `--skip blender,figma` leaves those out.
- Downloads come only from the official sites. Blender and Node.js are checked against the SHA-256 checksums their sites publish; the Figma and Roblox Studio installers must carry a valid Windows signature from Figma or Roblox, or they are deleted without running.
- `RobloxStudioBridge doctor` checks everything and says what is missing, without changing anything.
- **Setup check page:** [http://localhost:38741/setup](http://localhost:38741/setup) (or `RobloxStudioBridge setup-page`) shows every part with ✅ / ❌ and a **Fix** button for each one that is missing or broken.
- After installing an app for the first time, sign in to it once (Roblox Studio, Figma). Then start a new chat in your AI tool to load the tools.

### AI tools it connects

| AI tool | Settings file it adds the server to |
|---|---|
| Claude Code | `~/.claude.json` (every folder) |
| Claude Desktop | its `claude_desktop_config.json` (found wherever this Claude version keeps it) |
| Codex (app and CLI) | `~/.codex/config.toml` (with a 5 minute tool timeout) |
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| VS Code / VS Code Insiders (Copilot agent mode) | `%APPDATA%\Code\User\mcp.json` |
| Cline, Roo Code, Kilo Code (in VS Code, Cursor, Windsurf, ...) | the extension's MCP settings file |
| Gemini CLI, Qwen Code | `~/.gemini/settings.json`, `~/.qwen/settings.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` |
| opencode | `~/.config/opencode/opencode.json` |
| LM Studio, Kiro, Amazon Q, JetBrains Junie | `~/.lmstudio/mcp.json`, `~/.kiro/settings/mcp.json`, `~/.aws/amazonq/mcp.json`, `~/.junie/mcp/mcp.json` |
| Continue | `~/.continue/mcpServers/RobloxStudioBridge.yaml` |
| Zed | `settings.json` (`context_servers`) |

Only the `RobloxStudioBridge` entry is touched, settings you added to it yourself are kept, and a backup of every changed file is saved next to it (`*.bak-robloxstudio-bridge`). A settings file with comments is never rewritten: the setup prints the lines to paste instead. Installed a new AI tool later? Run `RobloxStudioBridge ai`.

## When something goes wrong

Every error is caught and turned into a **problem report** you can send to the developer:

- **During setup:** the failing part is marked ✗, and a report is saved in `%USERPROFILE%\RobloxStudioBridge\reports\` and copied to your clipboard. Paste it into a new issue at [github.com/LameXDo/RobloxStudioBridge/issues](https://github.com/LameXDo/RobloxStudioBridge/issues/new), or paste it into your AI and ask it to fix the bridge.
- **While you work:** when a bridge tool fails because of a bug in the bridge itself (not because of your request), the error is logged and the AI is told so. It can call the `bridge_report` tool to make the report and tell you where it is. `bridge_status` also lists the problems of the last 24 hours.
- **Any time:** `RobloxStudioBridge report "what went wrong"` checks the whole setup, adds recent errors and log lines, and copies the report.

Reports leave out your user name, home folder, Roblox player name, e-mail addresses and tokens. Look a report over before you send it.

## Updates

Once a day the bridge asks GitHub whether a newer version is out. It only tells you: on the status page, in `bridge_status` (so your AI can mention it), and with `RobloxStudioBridge update check`. It never installs anything by itself.

- **Update:** `RobloxStudioBridge update`, the **Update** button on the status page, or ask your AI (`bridge_update`). It downloads the new version from GitHub and runs its setup without installing any app. Then reopen your place in Studio and restart your AI app.
- The check sends nothing about you (the same request as opening the GitHub page). Turn it off with `RobloxStudioBridge updates off`.

## What it does

| From → To | How |
|---|---|
| Blender → Roblox | Meshes become MeshParts with UVs, vertex colors, material colors and base-color textures. Re-sending an object replaces it. A model with an armature becomes a **rig with its animations** (walk, jump, idle...). **Many models at once**: a list, a folder of model files, or every collection. |
| Icons | `make_icons` renders a model (from Studio, Blender or a file) or a picture into the experience icon, thumbnails, game pass, badge and product icons at Roblox's sizes. |
| Roblox → Blender | Parts (block, wedge, corner wedge, ball, cylinder, readable meshes) with colors, materials and transforms. |
| Figma → Roblox | Frames become a ScreenGui: Frames, TextLabels, buttons (layers named "button"/"btn"), corners, strokes, gradients, images and icons. Scale (responsive) or Offset (pixels). |
| AI → all | MCP tools: see and drive Studio, run Python in Blender, read/screenshot Figma and Blender, create Figma layers, and move content between apps. |

Imported meshes and images start as **live previews**. Press **Publish live meshes & images** in the Studio panel (or ask your AI) to upload them as your own Roblox assets so they save with the place. Studio asks you to confirm each upload.

## Always on, without slowing your PC down

- **The bridge starts hidden when you sign in to Windows** (a "Roblox Studio Bridge" entry in your Startup folder). When nothing is being built it sits idle, at below-normal priority: about 0% CPU and roughly 30-50 MB of memory, so games are not affected.
- **Blender does not need to be open.** When your AI or Roblox needs Blender and no Blender window is connected, the bridge starts a *hidden* Blender (no window, below-normal priority). It keeps its scene in `RobloxStudioBridge\blender-workspace.blend` (saved after every change, so work survives restarts) and quits after 10 idle minutes, giving its memory back. If you open Blender yourself, your window takes over and the hidden one steps aside.
- **Figma does not need to be open, and you never start the plugin yourself.** When a tool needs the Figma app (creating layers, your selection) and the plugin is not running, the bridge opens Figma's window *invisibly and click-through* (closed Figma included), opens the file it used last (or the Figma link you gave), starts the Roblox Studio Bridge plugin through Windows UI Automation (no mouse, no typing), then hides Figma again (no taskbar button) and gives the focus back to the window you were in. That takes about a minute when Figma was closed and is instant afterwards; the plugin keeps running while Figma is hidden. Rendering a frame (`figma_screenshot`) or exporting images makes Figma draw invisibly just for that job. If the bridge opened Figma and you never open its window, it closes the window after 10 idle minutes. With a Figma token (`RobloxStudioBridge figma-token`), Figma links are read straight from Figma without the app at all.
- Restart whenever you like: everything comes back by itself.

## The `RobloxStudioBridge` command

```
RobloxStudioBridge                     what is connected, and the settings
RobloxStudioBridge setup               install or repair everything (same as setup.cmd)
RobloxStudioBridge doctor              check everything, change nothing
RobloxStudioBridge report [problem]    make a problem report for the developer (copied to the clipboard)
RobloxStudioBridge ai                  add the MCP server to every AI tool found (ai check | ai remove)
RobloxStudioBridge start | stop | restart
RobloxStudioBridge open                status page in your browser (http://localhost:38741)
RobloxStudioBridge autostart on|off    start hidden when you sign in to Windows
RobloxStudioBridge blender on          hidden Blender starts when needed, quits when idle (default)
RobloxStudioBridge blender always      keep a hidden Blender running
RobloxStudioBridge blender off         only use a Blender window you opened
RobloxStudioBridge blender idle <min>  minutes before the hidden Blender quits
RobloxStudioBridge figma-token         save a Figma token (hidden prompt) for Figma links
RobloxStudioBridge figma-plugin        add the bridge plugin to Figma (figma-plugin restart: closes and reopens Figma to do it)
RobloxStudioBridge figma-app on        open Figma invisibly and start its plugin when a tool needs it (default)
RobloxStudioBridge figma-app off       only use the plugin when you start it yourself in Figma
RobloxStudioBridge figma-app idle <min> minutes before a Figma window the bridge opened is closed again
RobloxStudioBridge figma-app start [link]  start the plugin now (optionally in the file of a Figma link)
RobloxStudioBridge logs                latest log lines
RobloxStudioBridge setup-page          the setup check page (✅/❌ for every part, with Fix buttons)
RobloxStudioBridge update              get the newest version from GitHub (update check: only look)
RobloxStudioBridge updates on|off      the daily look for a new version (it only tells you)
RobloxStudioBridge uninstall           remove it from Studio, Figma, the AI tools and Windows startup (or double-click uninstall.cmd)
```

Settings live in `%USERPROFILE%\RobloxStudioBridge\config.json`.

### Where things go

1. **Roblox Studio**: the plugin is `%LOCALAPPDATA%\Roblox\Plugins\RobloxStudioBridge.lua`. Open a place: the plugin connects by itself (its button is in the Plugins tab > **Roblox Studio Bridge**). Studio loads a new plugin version only when a place is opened again.
2. **Blender**: the add-on is turned on (N panel > **Studio Bridge** tab). Nothing else to do.
3. **Figma**: the plugin is in Figma's development plugins, and the bridge starts it by itself. Figma's settings file can only be changed while Figma is closed, so if Figma was open during setup, the bridge adds the plugin the next time it opens Figma (or run `RobloxStudioBridge figma-plugin restart`). Optionally run `RobloxStudioBridge figma-token` so Figma links work with no Figma app at all.
4. **AI tools**: see the table above. Check with `claude mcp list` or `codex mcp list`.

## MCP tools

- **Roblox Studio**: `roblox_screenshot` (see Studio, optionally framing a model), `roblox_studio_state`, `roblox_run_luau`, `roblox_get_tree`, `roblox_search`, `roblox_inspect`, `roblox_get_selection`, `roblox_select`, `roblox_script_search`, `roblox_script_read`, `roblox_script_grep`, `roblox_script_edit`, `roblox_console`, `roblox_search_assets`, `roblox_insert_asset`, `roblox_undo`, `roblox_publish_assets`. `roblox_run_luau`, `roblox_get_tree`, `roblox_search`, `roblox_inspect` and `roblox_console` take `target`: `edit` (default), `server`, `client` or a player's name during a playtest.
- **Playtesting** (Studio runs the playtest in the background; nothing needs clicking):
  - `roblox_play`: play / run / multiplayer (several players, each in its own Studio window) / add_players / pause / stop / status. Server and every player's client get their own agent. When Studio still thinks a playtest is running although none is ("already running"), it notices and clears that by itself.
  - `roblox_device`: Studio's device emulator (phone, tablet, desktop, console, PS5, VR, or any device by name; `list`), orientation, and what the player's screen really is.
  - `roblox_play_screenshot`: what a player sees, at the emulated device's real size, with a report of the game's UI covering Roblox's own buttons (jump, thumbstick, top bar, chat).
  - `roblox_ui_click`: tap or click a button by its text or path, as a real player would. Reports when another element takes the tap (and from which side), and when an invisible hit-area button takes it on purpose.
  - `roblox_ui_check`: the HUD report on its own.
  - `roblox_playtest`: a scripted test run: start, walk_to (pathfinding), teleport, click, luau on server or client, expect, screenshot, ui_check, device, wait, stop.
  - `roblox_perf`: FPS, memory by category, draw calls and triangles, network, and the slowest script functions (Script Profiler).
- **Checkpoints and files**:
  - `roblox_checkpoint`: save the whole place (or chosen models/scripts), list, restore the place or a single model/script, delete. Restoring makes a backup checkpoint first. Stored under `checkpoints\`.
  - `roblox_sync`: sync script files into Studio (`to_studio`) or out of it (`from_studio`). Uses Rojo's layout (`default.project.json`, `.server.luau`, `.client.luau`, `init.luau`) without needing Rojo. Scripts open in Studio's editor are updated too. Takes a checkpoint first, offers `dry_run`, and `delete_missing` removes only scripts this sync made.
- **Before you publish**: `roblox_place_check` checks the open place: is it an **older copy** than one opened before (scripts missing or back to older text, a lower place version)? Are scripts in your project folder (the one `roblox_sync` used) missing or different in Studio ("your place is missing 6 scripts")? Does the game use things that need a setting, such as EditableImage / EditableMesh (needs **Allow Mesh / Image APIs**, which no API can read, so it reminds you), web requests with HTTP off, or loadstring? Are Blender meshes, Figma images or animations still unpublished previews? Studio's plugin also runs it by itself when a place opens and every 10 minutes, and warns in the Output and the bridge panel.
- **Blender**: `blender_run_python`, `blender_get_scene`, `blender_screenshot`, `roblox_to_blender`, and `blender_to_roblox`:
  - `model: "Chicken"` puts the import into one Model. With an armature (or animated objects) it becomes a rig: Motor6D joints (a mesh deformed by bones is split into one rigid piece per bone), an AnimationController with an Animator, and every Blender action (Walk, Jump, Idle...) as an Animation in `Model.Animations`. Play one with `model.AnimationController.Animator:LoadAnimation(model.Animations.Walk):Play()`. Walk/run/idle loop; names decide the priority (Idle, Movement, Action). `clips` picks or renames actions and frame ranges, `height` scales the model to a size in studs.
  - **Many at once**: `models: [{name, objects | collection | file}]`, `folder` (every .fbx .glb .gltf .obj .stl .ply .blend in it), or `all_collections`. They are placed side by side; one that fails does not stop the rest. Files are read by a separate hidden Blender, never your open scene.
  - Animations play in Studio and in playtests right away (registered for this Studio session); `roblox_publish_assets` uploads them for the published game.
- **Icons**: `make_icons`: a model in Studio (`roblox_path`), in Blender, a model file, a picture or a Figma frame, rendered in a hidden Blender with studio lighting and made into PNGs at Roblox's sizes: experience icon 512×512, thumbnail 1920×1080, game pass and badge icons 512×512 (kept inside the circle Roblox shows), developer product 512×512, UI icon 256×256 transparent, or any size. Background: transparent, a color or a gradient. Saved in `icons\<name>\`; nothing is uploaded.
- **Figma**: `figma_list_frames`, `figma_get_selection`, `figma_screenshot`, `figma_to_roblox` (all take a Figma link as `url`; `figma_to_roblox` can keep every image layer separate, each with its own image and Figma layer id, and `publish` them), `figma_create`, `roblox_ui_to_figma` (a Roblox ScreenGui back into Figma as editable layers: frames, text, images, gradients, strokes, corners), `roblox_compare_ui` (the Figma design next to the in-game UI at the same size, with a difference score and the places that differ most)
- `bridge_status`, `bridge_report` (a problem report for the developer), `bridge_update` (look for a new version; installs it only when you say so)

### Blender meshes and Figma images in Play

Imported Blender meshes and Figma images are live previews until they are published (`roblox_publish_assets`). The bridge keeps a copy of each one in `cache\`, and the plugin rebuilds them inside every playtest (on the server and on each player's client, also ones added later) and when the place is opened again. So they show properly in Play without publishing. `roblox_play` warns about any that have no cached copy. The published game still needs them published.

Roblox's own Studio MCP (`Roblox_Studio`) is a different server, registered in both Claude Code and Codex too. It adds Roblox's cloud AI features (generate meshes, materials, avatars, scenes), playtest input, and saving or opening places. Both can be used together.

## Notes

- Scale: 1 Blender unit = 1 stud by default (change it in the Blender panel).
- Roblox limits: meshes are split automatically at 19,000 triangles; textures and images are at most 1024 px.
- If MeshParts fail to appear: Game Settings > Security > enable **Allow Mesh / Image APIs**, and save the place once.
- Free models can contain harmful scripts. `roblox_insert_asset` lists every script it inserts and flags risky ones.
- The Studio plugin connects to `http://localhost:38741`: since December 2026 Studio refuses plugin requests to IP addresses such as 127.0.0.1 ("Request to private/reserved IP addresses is not allowed"), but allows the name `localhost`. If the plugin cannot connect, it writes the reason to Studio's Output. Studio loads a changed plugin only when a place is opened again.
- Security: the bridge listens on this computer only (127.0.0.1 / ::1) and rejects requests from websites. The Figma plugin can only send UI layouts to Roblox. The Figma token is stored only in your `config.json`.
- Uninstall: double-click `uninstall.cmd` (or `RobloxStudioBridge uninstall`). It stops the bridge and takes it out of Windows startup, PATH, Roblox Studio, Figma and your AI tools. Your settings, checkpoints and Blender scene stay in `%USERPROFILE%\RobloxStudioBridge` until you delete that folder.

## Development

- `node tests/run-all.js` runs every offline test (setup, hub, CLI, Figma, Blender in the background, playtest tools, place check, updates, setup page, icons, rigs and batch import when Blender is installed). They work in temporary folders and never touch your real settings.
- `tests/live-roblox-tools.js` and `tests/live-suite.js` need Roblox Studio with a test place open (save any empty place as `tests/BridgeTest.rbxlx`).
- `setup.cmd --check` from a clone shows what the setup would change on this PC.
