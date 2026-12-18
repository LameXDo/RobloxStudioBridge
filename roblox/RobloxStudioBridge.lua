--[[
	Roblox Studio Bridge for Roblox Studio
	Live link between Roblox Studio, Blender, Figma and your AI (Claude Code, Codex, ...) through the local Roblox Studio Bridge
	(http://localhost:38741). Open it from the Plugins tab > Roblox Studio Bridge.
]]

local RunService = game:GetService("RunService")
-- Studio also loads this plugin in the server and client DataModels of a playtest (Play, Run, multiplayer test).
-- There it is a small "play agent" (no panel) so AI tools can run code and inspect the live game on either side.
local PLAY_ROLE = nil
if not RunService:IsEdit() then
	PLAY_ROLE = RunService:IsClient() and "client" or "server"
end

local HttpService = game:GetService("HttpService")
local Selection = game:GetService("Selection")
local ChangeHistoryService = game:GetService("ChangeHistoryService")
local AssetService = game:GetService("AssetService")
local CollectionService = game:GetService("CollectionService")
local StarterGui = game:GetService("StarterGui")

local VERSION = "1.6.0"
local TAG_LIVE = "RobloxStudioBridgeLive"
local SID = HttpService:GenerateGUID(false)

local config = {
	-- "localhost", not 127.0.0.1: Studio refuses plugin requests to IP addresses in private/reserved ranges (Dec 2026)
	url = plugin:GetSetting("RobloxStudioBridge.Url") or "http://localhost:38741",
	autoConnect = plugin:GetSetting("RobloxStudioBridge.AutoConnect"),
	uiMode = plugin:GetSetting("RobloxStudioBridge.UiMode") or "scale",
}
if config.autoConnect == nil then
	config.autoConnect = true
end

-- Instances whose mesh/image is still a live (unpublished) EditableMesh/EditableImage.
local liveAssets = setmetatable({}, { __mode = "k" })

--------------------------------------------------------------------------------
-- Logging (rendered in the panel)
--------------------------------------------------------------------------------

local logLines = {}
local renderLog = function() end

local function log(text, kind)
	table.insert(logLines, { os.date("%H:%M:%S") .. "  " .. tostring(text), kind or "info" })
	if #logLines > 80 then
		table.remove(logLines, 1)
	end
	if kind == "error" then
		warn("[Roblox Studio Bridge] " .. tostring(text))
	end
	renderLog()
end

--------------------------------------------------------------------------------
-- HTTP
--------------------------------------------------------------------------------

local function request(method, path, body)
	local payload
	if body ~= nil then
		local okEncode, encoded = pcall(HttpService.JSONEncode, HttpService, body)
		if not okEncode then
			return nil, "could not encode JSON: " .. tostring(encoded)
		end
		payload = encoded
	end
	local options = { Url = config.url .. path, Method = method }
	if payload then
		options.Body = payload
		options.Headers = { ["Content-Type"] = "application/json" }
	end
	local ok, res = pcall(HttpService.RequestAsync, HttpService, options)
	if not ok and string.find(tostring(res), "private/reserved", 1, true) then
		-- Studio blocks IP addresses like 127.0.0.1 for plugins but allows the name "localhost": switch to it
		local byName = string.gsub(config.url, "://127%.0%.0%.1", "://localhost")
		byName = string.gsub(byName, "://%[::1%]", "://localhost")
		if byName ~= config.url then
			config.url = byName
			options.Url = config.url .. path
			ok, res = pcall(HttpService.RequestAsync, HttpService, options)
		end
	end
	if not ok then
		return nil, tostring(res)
	end
	if not res.Success then
		return nil, ("HTTP %d %s"):format(res.StatusCode, string.sub(res.Body or "", 1, 200))
	end
	local okDecode, data = pcall(HttpService.JSONDecode, HttpService, res.Body)
	if not okDecode then
		return nil, "bridge sent invalid JSON"
	end
	return data
end

local function push(target, op, args)
	local data, err = request("POST", "/push", { target = target, op = op, args = args or {}, from = "roblox" })
	if not data then
		return false, err
	end
	return true, data.delivered
end

--------------------------------------------------------------------------------
-- Helpers
--------------------------------------------------------------------------------

local function resolvePath(path)
	if path == nil or path == "" or path == "game" then
		return game
	end
	if typeof(path) ~= "string" then
		error("path must be a string", 0)
	end
	local current = game
	local first = true
	for segment in string.gmatch(path, "[^%./]+") do
		if not (first and (segment == "game" or segment == "Game")) then
			local nextInst = current:FindFirstChild(segment)
			if not nextInst and current == game then
				if string.lower(segment) == "workspace" then
					nextInst = workspace
				else
					local ok, service = pcall(game.GetService, game, segment)
					if ok then
						nextInst = service
					end
				end
			end
			if not nextInst then
				error(("Could not find %q in %s"):format(segment, current:GetFullName()), 0)
			end
			current = nextInst
		end
		first = false
	end
	return current
end

local function getOrCreate(parent, className, name)
	local existing = parent:FindFirstChild(name)
	if existing and existing:IsA(className) then
		return existing
	end
	local inst = Instance.new(className)
	inst.Name = name
	inst.Parent = parent
	return inst
end

-- Runs fn inside one undo step. Cancels (reverts) on error unless commitOnError.
local function withUndo(name, fn, commitOnError)
	local recording
	pcall(function()
		recording = ChangeHistoryService:TryBeginRecording(name)
	end)
	local results = table.pack(pcall(fn))
	if recording then
		local op = (results[1] or commitOnError) and Enum.FinishRecordingOperation.Commit or Enum.FinishRecordingOperation.Cancel
		pcall(function()
			ChangeHistoryService:FinishRecording(recording, op)
		end)
	else
		pcall(function()
			ChangeHistoryService:SetWaypoint(name)
		end)
	end
	if not results[1] then
		error(results[2], 0)
	end
	return table.unpack(results, 2, results.n)
end

local function describe(value, depth)
	depth = depth or 0
	local t = typeof(value)
	if t == "Instance" then
		return value:GetFullName() .. " [" .. value.ClassName .. "]"
	elseif t == "string" then
		return string.format("%q", value)
	elseif t == "table" then
		if depth > 2 then
			return "{...}"
		end
		local parts, n = {}, 0
		for k, v in pairs(value) do
			n += 1
			if n > 40 then
				table.insert(parts, "...")
				break
			end
			table.insert(parts, tostring(k) .. " = " .. describe(v, depth + 1))
		end
		return "{" .. table.concat(parts, ", ") .. "}"
	end
	return tostring(value)
end

local B64_INDEX = {}
do
	local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	for i = 1, 64 do
		B64_INDEX[string.byte(alphabet, i)] = i - 1
	end
end

local function base64ToBuffer(s)
	local okNative, native = pcall(function()
		return game:GetService("EncodingService"):Base64Decode(buffer.fromstring(s))
	end)
	if okNative and typeof(native) == "buffer" then
		return native
	end
	s = string.gsub(s, "[^%w%+/]", "")
	local len = #s
	local outLen = (len * 3) // 4
	local buf = buffer.create(outLen)
	local o = 0
	for i = 1, len, 4 do
		local a, b, c, d = string.byte(s, i, i + 3)
		local n = bit32.bor(
			bit32.lshift(B64_INDEX[a] or 0, 18),
			bit32.lshift(B64_INDEX[b] or 0, 12),
			bit32.lshift(c and B64_INDEX[c] or 0, 6),
			d and B64_INDEX[d] or 0
		)
		if o < outLen then
			buffer.writeu8(buf, o, bit32.rshift(n, 16))
			o += 1
		end
		if o < outLen then
			buffer.writeu8(buf, o, bit32.band(bit32.rshift(n, 8), 255))
			o += 1
		end
		if o < outLen then
			buffer.writeu8(buf, o, bit32.band(n, 255))
			o += 1
		end
	end
	return buf
end

local function makeEditableImage(tex)
	local w, h = math.floor(tonumber(tex.width) or 0), math.floor(tonumber(tex.height) or 0)
	if w < 1 or h < 1 or w > 1024 or h > 1024 then
		error(("image size %dx%d is outside 1..1024"):format(w, h), 0)
	end
	local pixels = base64ToBuffer(tex.rgba_b64 or "")
	if buffer.len(pixels) < w * h * 4 then
		error("image data is truncated", 0)
	end
	local img = AssetService:CreateEditableImage({ Size = Vector2.new(w, h) })
	if not img then
		error("Studio's memory budget for live (unpublished) images is full. Publish some of them (roblox_publish_assets) or remove unused imports", 0)
	end
	img:WritePixelsBuffer(Vector2.zero, Vector2.new(w, h), pixels)
	return img
end

local function materialFromName(name)
	if typeof(name) ~= "string" then
		return nil
	end
	local ok, mat = pcall(function()
		return Enum.Material[name]
	end)
	return ok and mat or nil
end

local function color3(arr)
	return Color3.new(arr[1] or 0, arr[2] or 0, arr[3] or 0)
end

--------------------------------------------------------------------------------
-- Ops: run code / inspect
--------------------------------------------------------------------------------

local Ops = {}

local function compileChunk(code)
	-- Same line as the user's first line so error line numbers stay right.
	local source = "local print, warn = ...; " .. code
	if typeof(loadstring) == "function" then
		local ok, fn, err = pcall(loadstring, source, "=BridgeCode")
		if ok and fn then
			return fn
		end
		local message = tostring(ok and err or fn)
		if not (string.find(message, "not available", 1, true) or string.find(message, "loadstring", 1, true)) then
			return nil, message
		end
	end
	local module = Instance.new("ModuleScript")
	module.Name = "BridgeCode"
	module.Source = "return function(...) " .. source .. "\nend"
	local ok, result = pcall(require, module)
	module:Destroy()
	if not ok then
		return nil, result
	end
	if typeof(result) ~= "function" then
		return nil, "code did not compile"
	end
	return result
end

Ops.ping = function()
	return { pong = true, place = game.Name, place_id = game.PlaceId, plugin = VERSION }
end

Ops.run_luau = function(args)
	local code = args.code
	if typeof(code) ~= "string" or code == "" then
		error("code is required", 0)
	end
	local output = {}
	local function capture(prefix, sink)
		return function(...)
			local n = select("#", ...)
			local parts = table.create(n)
			for i = 1, n do
				parts[i] = tostring((select(i, ...)))
			end
			local line = table.concat(parts, " ")
			if #output < 500 then
				table.insert(output, prefix .. line)
			end
			sink("[Bridge] " .. line)
		end
	end
	local fn, compileErr = compileChunk(code)
	if not fn then
		return { success = false, error = "Compile error: " .. tostring(compileErr), output = output }
	end
	local results
	withUndo("Bridge: run Luau", function()
		results = table.pack(xpcall(fn, function(e)
			return debug.traceback(tostring(e), 2)
		end, capture("", print), capture("warn: ", warn)))
	end, true)
	if not results[1] then
		return { success = false, error = tostring(results[2]), output = output }
	end
	local returns = {}
	for i = 2, results.n do
		table.insert(returns, describe(results[i]))
	end
	return { success = true, output = output, returns = returns }
end

Ops.get_tree = function(args)
	local root = resolvePath(args.path or "Workspace")
	local depth = math.clamp(tonumber(args.depth) or 2, 0, 6)
	local maxChildren = math.clamp(tonumber(args.max_children) or 40, 1, 500)
	local function walk(inst, d)
		local node = { name = inst.Name, class = inst.ClassName }
		local ok, children = pcall(inst.GetChildren, inst)
		children = ok and children or {}
		node.count = #children
		if d > 0 and #children > 0 then
			node.children = {}
			for i, child in ipairs(children) do
				if i > maxChildren then
					node.more = #children - maxChildren
					break
				end
				table.insert(node.children, walk(child, d - 1))
			end
		end
		return node
	end
	return { path = root:GetFullName(), tree = walk(root, depth) }
end

Ops.get_selection = function()
	local out = {}
	for _, inst in ipairs(Selection:Get()) do
		table.insert(out, { path = inst:GetFullName(), class = inst.ClassName, name = inst.Name })
	end
	return { selection = out }
end

--------------------------------------------------------------------------------
-- Ops: Blender -> Roblox meshes
--------------------------------------------------------------------------------

local function buildEditableMesh(m)
	local em = AssetService:CreateEditableMesh()
	if not em then
		-- Studio hands out live meshes only up to a memory budget per session
		error("Studio's memory budget for live (unpublished) meshes is full. Publish some of them (roblox_publish_assets) or remove unused imports", 0)
	end
	local pos = m.positions or {}
	local vcount = #pos // 3
	local vids = table.create(vcount)
	for i = 0, vcount - 1 do
		vids[i + 1] = em:AddVertex(Vector3.new(pos[i * 3 + 1], pos[i * 3 + 2], pos[i * 3 + 3]))
	end

	local function addAttribute(list, stride, add)
		if typeof(list) ~= "table" or #list ~= vcount * stride then
			return nil
		end
		local ids = table.create(vcount)
		local ok = pcall(function()
			for i = 0, vcount - 1 do
				ids[i + 1] = add(list, i * stride)
			end
		end)
		return ok and ids or nil
	end

	local nids = addAttribute(m.normals, 3, function(l, o)
		return em:AddNormal(Vector3.new(l[o + 1], l[o + 2], l[o + 3]))
	end)
	local uids = addAttribute(m.uvs, 2, function(l, o)
		return em:AddUV(Vector2.new(l[o + 1], l[o + 2]))
	end)
	local cids = addAttribute(m.colors, 4, function(l, o)
		return em:AddColor(Color3.new(l[o + 1], l[o + 2], l[o + 3]), l[o + 4])
	end)

	local idx = m.indices or {}
	for t = 0, #idx // 3 - 1 do
		local a, b, c = idx[t * 3 + 1] + 1, idx[t * 3 + 2] + 1, idx[t * 3 + 3] + 1
		local face = em:AddTriangle(vids[a], vids[b], vids[c])
		if nids then
			nids = pcall(em.SetFaceNormals, em, face, { nids[a], nids[b], nids[c] }) and nids or nil
		end
		if uids then
			uids = pcall(em.SetFaceUVs, em, face, { uids[a], uids[b], uids[c] }) and uids or nil
		end
		if cids then
			cids = pcall(em.SetFaceColors, em, face, { cids[a], cids[b], cids[c] }) and cids or nil
		end
		if t % 5000 == 4999 then
			task.wait()
		end
	end
	return em
end

local MESH_API_TIP = "If this keeps failing: File > Game Settings > Security > turn on 'Allow Mesh / Image APIs' (save/publish the place once first)."

local function createMeshPart(em)
	local ok, part = pcall(function()
		return AssetService:CreateMeshPartAsync(Content.fromObject(em))
	end)
	if not ok then
		error("Could not create a MeshPart: " .. tostring(part) .. ". " .. MESH_API_TIP, 0)
	end
	return part
end

--------------------------------------------------------------------------------
-- Rigs and animations from Blender: Motor6D joints, an AnimationController, and the animations as
-- KeyframeSequences (inside Animation objects, so scripts can load them). Until they are published
-- (roblox_publish_assets) their ids are temporary Studio ids: they play in Studio and in playtests only.
--------------------------------------------------------------------------------

local TEMP_ANIM_ATTR = "RobloxStudioBridgeTemporaryAnimation"
local TEMP_ANIM_TAG = "RobloxStudioBridgeTempAnimation"

local function registerClip(kfs)
	local ok, id = pcall(function()
		return game:GetService("AnimationClipProvider"):RegisterAnimationClip(kfs)
	end)
	if ok and id and id ~= "" then
		return tostring(id)
	end
	local ok2, id2 = pcall(function()
		return game:GetService("KeyframeSequenceProvider"):RegisterKeyframeSequence(kfs)
	end)
	if ok2 and id2 and id2 ~= "" then
		return tostring(id2)
	end
	return nil, tostring(ok and "no id" or id)
end

-- Temporary animation ids exist only in the session that registered them: register them again where needed
-- (a reopened place, each side of a playtest).
local function reregisterAnimations()
	local n, failed = 0, {}
	for _, anim in ipairs(CollectionService:GetTagged(TEMP_ANIM_TAG)) do
		local kfs = anim:IsA("Animation") and anim:FindFirstChildOfClass("KeyframeSequence")
		if kfs and anim:GetAttribute(TEMP_ANIM_ATTR) then
			local id, err = registerClip(kfs)
			if id then
				anim.AnimationId = id
				n += 1
			elseif #failed < 10 then
				table.insert(failed, anim:GetFullName() .. ": " .. tostring(err))
			end
		end
	end
	return n, failed
end

local function buildRig(model, rig, warnings)
	local joints = typeof(rig.joints) == "table" and rig.joints or {}
	if #joints == 0 then
		table.insert(warnings, "no joints to rig")
		return nil
	end
	local parts = {}
	for _, d in ipairs(model:GetDescendants()) do
		if d:IsA("BasePart") then
			table.insert(parts, d)
		end
	end
	local bbCf = model:GetBoundingBox()
	local root = Instance.new("Part")
	root.Name = "HumanoidRootPart"
	root.Size = Vector3.new(1, 1, 1)
	root.Transparency = 1
	root.CanCollide = false
	root.Anchored = true
	root.CFrame = CFrame.new(bbCf.Position)
	root.Parent = model
	model.PrimaryPart = root

	local byJoint = {}
	for _, p in ipairs(parts) do
		local j = p:GetAttribute("RobloxStudioBridgeJoint")
		if j then
			byJoint[j] = byJoint[j] or {}
			table.insert(byJoint[j], p)
		end
	end
	-- each joint's part is named after the joint (the animations' poses find it by name); other pieces are welded to it
	local used, poseName, jointPart, moved = { HumanoidRootPart = true }, {}, {}, {}
	for _, j in ipairs(joints) do
		local n = j.name == "HumanoidRootPart" and "HumanoidRootPart_Joint" or tostring(j.name)
		poseName[j.name] = n
		used[n] = true
	end
	local function uniqueName(n)
		local name, i = n, 2
		while used[name] do
			name = n .. "_" .. i
			i += 1
		end
		used[name] = true
		return name
	end
	for _, j in ipairs(joints) do
		local list = byJoint[j.name] or {}
		local pivot = CFrame.new(j.pivot[1], j.pivot[2], j.pivot[3])
		local main = list[1]
		if not main then
			main = Instance.new("Part")
			main.Size = Vector3.new(0.2, 0.2, 0.2)
			main.Transparency = 1
			main.CanCollide = false
			main.CFrame = pivot
			main.Parent = model
		end
		main.Name = poseName[j.name]
		jointPart[j.name] = main
		table.insert(moved, main)
		for i = 2, #list do
			local piece = list[i]
			piece.Name = uniqueName(piece.Name)
			local w = Instance.new("WeldConstraint")
			w.Part0 = main
			w.Part1 = piece
			w.Parent = piece
			table.insert(moved, piece)
		end
	end
	for _, j in ipairs(joints) do
		local p0 = (j.parent and jointPart[j.parent]) or root
		local p1 = jointPart[j.name]
		local pivot = CFrame.new(j.pivot[1], j.pivot[2], j.pivot[3])
		local m = Instance.new("Motor6D")
		m.Name = poseName[j.name]
		m.Part0 = p0
		m.Part1 = p1
		m.C0 = p0.CFrame:Inverse() * pivot
		m.C1 = p1.CFrame:Inverse() * pivot
		m.Parent = p0
	end
	for _, p in ipairs(moved) do
		p.Anchored = false
		p.Massless = true
	end
	local ac = model:FindFirstChildOfClass("AnimationController") or Instance.new("AnimationController")
	ac.Parent = model
	if not ac:FindFirstChildOfClass("Animator") then
		Instance.new("Animator").Parent = ac
	end

	local clips = {}
	if typeof(rig.clips) == "table" and #rig.clips > 0 then
		local folder = Instance.new("Folder")
		folder.Name = "Animations"
		for _, c in ipairs(rig.clips) do
			local kfs = Instance.new("KeyframeSequence")
			kfs.Name = tostring(c.name)
			kfs.Loop = c.loop == true
			pcall(function()
				kfs.Priority = Enum.AnimationPriority[c.priority or "Action"]
			end)
			for _, k in ipairs(c.keyframes or {}) do
				local kf = Instance.new("Keyframe")
				kf.Time = tonumber(k.t) or 0
				local rootPose = Instance.new("Pose")
				rootPose.Name = "HumanoidRootPart"
				rootPose.Parent = kf
				local poses = {}
				for _, j in ipairs(joints) do
					local v = typeof(k.poses) == "table" and k.poses[j.name]
					local pose = Instance.new("Pose")
					pose.Name = poseName[j.name]
					pose.EasingStyle = Enum.PoseEasingStyle.Linear
					if typeof(v) == "table" and #v == 12 then
						pose.CFrame = CFrame.new(table.unpack(v))
					end
					pose.Parent = (j.parent and poses[j.parent]) or rootPose
					poses[j.name] = pose
				end
				kf.Parent = kfs
			end
			local anim = Instance.new("Animation")
			anim.Name = kfs.Name
			kfs.Parent = anim
			local id, err = registerClip(kfs)
			if id then
				anim.AnimationId = id
			else
				table.insert(warnings, ("animation %s: Studio did not register it (%s)"):format(kfs.Name, tostring(err)))
			end
			anim:SetAttribute(TEMP_ANIM_ATTR, true)
			CollectionService:AddTag(anim, TEMP_ANIM_TAG)
			anim.Parent = folder
			table.insert(clips, ("%s (%.2f s%s)"):format(kfs.Name, tonumber(c.length) or 0, kfs.Loop and ", loops" or ""))
		end
		folder.Parent = model
		-- also in the Animation Editor's saved animations for this rig, to edit or publish them there
		pcall(function()
			local ServerStorage = game:GetService("ServerStorage")
			local saves = ServerStorage:FindFirstChild("RBX_ANIMSAVES") or Instance.new("Model")
			saves.Name = "RBX_ANIMSAVES"
			saves.Parent = ServerStorage
			local old = saves:FindFirstChild(model.Name)
			if old and old:IsA("ObjectValue") and old:GetAttribute("RobloxStudioBridge") then
				old:Destroy()
			end
			local holder = Instance.new("ObjectValue")
			holder.Name = model.Name
			holder.Value = model
			holder:SetAttribute("RobloxStudioBridge", true)
			for _, anim in ipairs(folder:GetChildren()) do
				local kfs = anim:FindFirstChildOfClass("KeyframeSequence")
				if kfs then
					kfs:Clone().Parent = holder
				end
			end
			holder.Parent = saves
		end)
	end
	return { joints = #joints, clips = clips }
end

Ops.import_meshes = function(args)
	local meshes = args.meshes or {}
	if #meshes == 0 then
		error("No meshes received. Select mesh objects in Blender first.", 0)
	end
	local source = args.source or "blender"
	local parent = args.parent_path and resolvePath(args.parent_path) or nil
	local warnings, createdInstances = {}, {}

	local images = {}
	local function imageFor(key)
		if not key or typeof(args.textures) ~= "table" or not args.textures[key] then
			return nil
		end
		if images[key] == nil then
			local ok, img = pcall(makeEditableImage, args.textures[key])
			images[key] = ok and img or false
			if not ok then
				table.insert(warnings, ("texture %s: %s"):format(tostring(key), tostring(img)))
			end
		end
		return images[key] or nil
	end

	local groups, order = {}, {}
	for _, m in ipairs(meshes) do
		local key = tostring(m.object or m.name or "Mesh")
		if not groups[key] then
			groups[key] = {}
			table.insert(order, key)
		end
		table.insert(groups[key], m)
	end

	local container, rigInfo, layoutOut
	local modelName = typeof(args.model) == "string" and args.model ~= "" and args.model or nil
	withUndo("Roblox Studio Bridge: import from Blender", function()
		parent = parent or getOrCreate(workspace, "Folder", "Blender Imports")
		local outer = parent
		if modelName then
			-- one Model for the whole import (an animal, a prop): sending it again replaces it
			for _, child in ipairs(parent:GetChildren()) do
				if child:GetAttribute("RobloxStudioBridgeModel") == modelName and child:GetAttribute("RobloxStudioBridgeSource") == source then
					child:Destroy()
				end
			end
			container = Instance.new("Model")
			container.Name = modelName
			container:SetAttribute("RobloxStudioBridgeModel", modelName)
			container:SetAttribute("RobloxStudioBridgeSource", source)
			parent = container
		end
		local flat = modelName and typeof(args.rig) == "table"
		for _, key in ipairs(order) do
			local entries = groups[key]
			for _, child in ipairs(parent:GetChildren()) do
				if child:GetAttribute("RobloxStudioBridgeObject") == key and child:GetAttribute("RobloxStudioBridgeSource") == source then
					child:Destroy()
				end
			end
			local model
			if #entries > 1 and not flat then
				model = Instance.new("Model")
				model.Name = key
				model:SetAttribute("RobloxStudioBridgeObject", key)
				model:SetAttribute("RobloxStudioBridgeSource", source)
			end
			for _, m in ipairs(entries) do
				local em = buildEditableMesh(m)
				local part = createMeshPart(em)
				part.Name = (model or flat) and tostring(m.name or key) or key
				part.Anchored = true
				if m.joint then
					part:SetAttribute("RobloxStudioBridgeJoint", tostring(m.joint))
				end
				local c = m.center or { 0, 0, 0 }
				part.CFrame = CFrame.new(c[1], c[2], c[3])
				local img = imageFor(m.texture)
				if img then
					local okTex = pcall(function()
						part.TextureContent = Content.fromObject(img)
					end)
					if not okTex then
						table.insert(warnings, part.Name .. ": this Studio version cannot show live textures")
					end
					part.Color = Color3.new(1, 1, 1)
				elseif m.colors then
					part.Color = Color3.new(1, 1, 1)
				elseif m.color then
					part.Color = color3(m.color)
				end
				part.Transparency = math.clamp(1 - (tonumber(m.alpha) or 1), 0, 1)
				local mat = materialFromName(m.material)
				if mat then
					part.Material = mat
				end
				if not model then
					part:SetAttribute("RobloxStudioBridgeObject", key)
					part:SetAttribute("RobloxStudioBridgeSource", source)
				end
				CollectionService:AddTag(part, TAG_LIVE)
				liveAssets[part] = { mesh = em, image = img }
				-- where the bridge keeps this mesh's data, so playtests and a reopened place can rebuild it
				if typeof(m.cache_id) == "string" then
					part:SetAttribute("RobloxStudioBridgeMeshCache", m.cache_id)
				end
				local texCache = typeof(args.texture_cache) == "table" and m.texture and args.texture_cache[m.texture]
				if img and typeof(texCache) == "string" then
					part:SetAttribute("RobloxStudioBridgeTextureCache", texCache)
				end
				part.Parent = model or parent
				if not model then
					table.insert(createdInstances, part)
				end
			end
			if model then
				model.Parent = parent
				table.insert(createdInstances, model)
			end
		end
		if container then
			createdInstances = { container }
			if typeof(args.rig) == "table" then
				rigInfo = buildRig(container, args.rig, warnings)
			end
			if not container.PrimaryPart then
				container.WorldPivot = CFrame.new((container:GetBoundingBox()).Position)
			end
			-- side by side with the other models of a batch, standing on the ground
			local lay = args.layout
			if typeof(lay) == "table" then
				local cf, size = container:GetBoundingBox()
				local target = Vector3.new((tonumber(lay.x) or 0) + size.X / 2, (tonumber(lay.ground) or 0) + size.Y / 2, tonumber(lay.z) or 0)
				container:PivotTo(container:GetPivot() + (target - cf.Position))
				layoutOut = { next_x = (tonumber(lay.x) or 0) + size.X + (tonumber(lay.gap) or 4) }
			end
			container.Parent = outer
		end
	end)

	local created = {}
	for _, inst in ipairs(createdInstances) do
		table.insert(created, inst:GetFullName())
	end
	Selection:Set(createdInstances)
	log(("Imported %d object(s) from Blender"):format(#created))
	local size
	if container then
		local _, sz = container:GetBoundingBox()
		size = { sz.X, sz.Y, sz.Z }
	end
	return { created = created, warnings = warnings, rig = rigInfo, layout = layoutOut, size = size }
end

--------------------------------------------------------------------------------
-- Ops: Roblox -> Blender parts
--------------------------------------------------------------------------------

local function shapeOf(p)
	if p:IsA("MeshPart") then
		return "Mesh"
	elseif p:IsA("WedgePart") then
		return "Wedge"
	elseif p:IsA("CornerWedgePart") then
		return "CornerWedge"
	elseif p:IsA("Part") then
		return p.Shape.Name
	end
	return "Block"
end

local function meshGeometry(p, budget)
	local em
	local live = liveAssets[p]
	if live and live.mesh then
		em = live.mesh
	else
		em = AssetService:CreateEditableMeshAsync(p.MeshContent)
	end
	local verts = em:GetVertices()
	local faces = em:GetFaces()
	if #faces == 0 or #faces > budget then
		return nil
	end
	local minV = Vector3.new(math.huge, math.huge, math.huge)
	local maxV = -minV
	local positions = {}
	for i, vid in ipairs(verts) do
		local v = em:GetPosition(vid)
		positions[i] = v
		minV = minV:Min(v)
		maxV = maxV:Max(v)
	end
	local center = (minV + maxV) / 2
	local extent = maxV - minV
	local size = p.Size
	local sx = extent.X > 1e-6 and size.X / extent.X or 1
	local sy = extent.Y > 1e-6 and size.Y / extent.Y or 1
	local sz = extent.Z > 1e-6 and size.Z / extent.Z or 1
	local index = {}
	local flat = table.create(#verts * 3)
	for i, vid in ipairs(verts) do
		index[vid] = i - 1
		local v = positions[i] - center
		flat[#flat + 1] = v.X * sx
		flat[#flat + 1] = v.Y * sy
		flat[#flat + 1] = v.Z * sz
	end
	local indices = table.create(#faces * 3)
	for _, fid in ipairs(faces) do
		local fv = em:GetFaceVertices(fid)
		indices[#indices + 1] = index[fv[1]]
		indices[#indices + 1] = index[fv[2]]
		indices[#indices + 1] = index[fv[3]]
	end
	return { positions = flat, indices = indices }, #faces
end

Ops.export_parts = function(args)
	local roots = {}
	if typeof(args.paths) == "table" and #args.paths > 0 then
		for _, p in ipairs(args.paths) do
			table.insert(roots, resolvePath(p))
		end
	else
		roots = Selection:Get()
	end
	if #roots == 0 then
		error("Nothing is selected in Roblox Studio.", 0)
	end
	local parts, seen, notes = {}, {}, {}
	local triangleBudget = 400000
	local function add(inst, rootName)
		if seen[inst] or not inst:IsA("BasePart") or #parts >= 5000 then
			return
		end
		seen[inst] = true
		local cf = inst.CFrame
		local entry = {
			name = inst.Name,
			path = inst:GetFullName(),
			class = inst.ClassName,
			root = rootName,
			shape = shapeOf(inst),
			size = { inst.Size.X, inst.Size.Y, inst.Size.Z },
			cframe = { cf:GetComponents() },
			color = { inst.Color.R, inst.Color.G, inst.Color.B },
			transparency = inst.Transparency,
			material = inst.Material.Name,
		}
		if entry.shape == "Mesh" then
			local ok, geo, tris = pcall(meshGeometry, inst, math.min(60000, triangleBudget))
			if ok and geo then
				entry.mesh = geo
				triangleBudget -= tris
			else
				entry.shape = "Block"
				table.insert(notes, inst.Name .. ": mesh not readable (sent as a box)")
			end
		elseif inst:IsA("UnionOperation") or inst:IsA("IntersectOperation") then
			entry.shape = "Block"
			table.insert(notes, inst.Name .. ": unions are sent as boxes")
		end
		table.insert(parts, entry)
	end
	for _, root in ipairs(roots) do
		add(root, root.Name)
		for _, d in ipairs(root:GetDescendants()) do
			add(d, root.Name)
		end
	end
	if #parts == 0 then
		error("The selection contains no parts.", 0)
	end
	return { parts = parts, notes = notes }
end

--------------------------------------------------------------------------------
-- Ops: Figma -> Roblox UI
--------------------------------------------------------------------------------

local KNOWN_FONTS = {}
for _, name in ipairs({
	"AmaticSC", "Arial", "Arimo", "Bangers", "BuilderSans", "Creepster", "DenkOne", "Fondamento", "FredokaOne",
	"GothamSSm", "GrenzeGotisch", "HighwayGothic", "Inconsolata", "IndieFlower", "JosefinSans", "Jura", "Kalam",
	"LuckiestGuy", "Merriweather", "Michroma", "Montserrat", "Nunito", "Oswald", "PatrickHand", "PermanentMarker",
	"Roboto", "RobotoCondensed", "RobotoMono", "Sarpanch", "SourceSansPro", "SpecialElite", "TitilliumWeb", "Ubuntu",
}) do
	KNOWN_FONTS[string.lower(name)] = name
end
local FONT_ALIASES = {
	gotham = "GothamSSm", ["gothamssm"] = "GothamSSm", ["sourcesans3"] = "SourceSansPro", fredoka = "FredokaOne",
	poppins = "Montserrat", ["dmsans"] = "BuilderSans", inter = "BuilderSans", ["sfpro"] = "BuilderSans",
	["sfprodisplay"] = "BuilderSans", ["sfprotext"] = "BuilderSans", helvetica = "Arimo", ["helveticaneue"] = "Arimo",
	["segoeui"] = "BuilderSans", lato = "Nunito", ["opensans"] = "SourceSansPro", raleway = "Montserrat",
}
local WEIGHTS = {
	{ 100, "Thin" }, { 200, "ExtraLight" }, { 300, "Light" }, { 400, "Regular" }, { 500, "Medium" },
	{ 600, "SemiBold" }, { 700, "Bold" }, { 800, "ExtraBold" }, { 900, "Heavy" },
}

local function fontFor(family, weight, style)
	local key = string.lower(string.gsub(tostring(family or ""), "[%s%-_]", ""))
	local name = KNOWN_FONTS[key] or FONT_ALIASES[key] or "BuilderSans"
	local w = tonumber(weight) or 400
	local best, bestD = "Regular", math.huge
	for _, e in ipairs(WEIGHTS) do
		local d = math.abs(e[1] - w)
		if d < bestD then
			best, bestD = e[2], d
		end
	end
	local italic = string.find(string.lower(tostring(style or "")), "italic", 1, true) ~= nil
	return Font.fromName(name, Enum.FontWeight[best], italic and Enum.FontStyle.Italic or Enum.FontStyle.Normal)
end

local function topPaint(paints, allowImage)
	if typeof(paints) ~= "table" then
		return nil
	end
	for i = #paints, 1, -1 do
		local p = paints[i]
		if p.type ~= "IMAGE" or allowImage then
			return p
		end
	end
	return nil
end

local function sequenceKeys(stops, pick)
	table.sort(stops, function(a, b)
		return (a.pos or 0) < (b.pos or 0)
	end)
	local keys = {}
	for i, s in ipairs(stops) do
		if i > 20 then
			break
		end
		table.insert(keys, { math.clamp(s.pos or 0, 0, 1), pick(s) })
	end
	if keys[1][1] > 0 then
		table.insert(keys, 1, { 0, keys[1][2] })
	end
	if keys[#keys][1] < 1 then
		table.insert(keys, { 1, keys[#keys][2] })
	end
	keys[1][1], keys[#keys][1] = 0, 1
	return keys
end

local function applyGradient(gui, paint)
	local stops = paint.stops
	if typeof(stops) ~= "table" or #stops == 0 then
		return
	end
	local g = Instance.new("UIGradient")
	local colorKeys = {}
	for _, k in ipairs(sequenceKeys(stops, function(s)
		return color3(s.color)
	end)) do
		table.insert(colorKeys, ColorSequenceKeypoint.new(k[1], k[2]))
	end
	local alphaKeys = {}
	for _, k in ipairs(sequenceKeys(stops, function(s)
		return 1 - (s.color[4] or 1)
	end)) do
		table.insert(alphaKeys, NumberSequenceKeypoint.new(k[1], k[2]))
	end
	pcall(function()
		g.Color = ColorSequence.new(colorKeys)
		g.Transparency = NumberSequence.new(alphaKeys)
	end)
	g.Rotation = tonumber(paint.angle) or 0
	g.Parent = gui
end

local function isButtonName(name)
	name = string.lower(tostring(name or ""))
	return string.find(name, "button", 1, true) ~= nil or string.match(name, "%f[%a]btn%f[%A]") ~= nil
end

local H_ALIGN = { LEFT = Enum.TextXAlignment.Left, CENTER = Enum.TextXAlignment.Center, RIGHT = Enum.TextXAlignment.Right, JUSTIFIED = Enum.TextXAlignment.Left }
local V_ALIGN = { TOP = Enum.TextYAlignment.Top, CENTER = Enum.TextYAlignment.Center, BOTTOM = Enum.TextYAlignment.Bottom }

local function buildUiNode(node, parentNode, parentGui, ctx, z)
	local image = node.image
	local isText = node.type == "TEXT" and typeof(node.text) == "table"
	local className
	if isText then
		className = "TextLabel"
	elseif image then
		className = isButtonName(node.name) and "ImageButton" or "ImageLabel"
	elseif isButtonName(node.name) then
		className = "TextButton"
	else
		className = "Frame"
	end
	local gui = Instance.new(className)
	gui.Name = tostring(node.name or node.type or "Layer")
	gui.BorderSizePixel = 0
	if node.id then
		gui:SetAttribute("FigmaLayerId", tostring(node.id))
	end
	gui.AnchorPoint = Vector2.new(0.5, 0.5)
	gui.ZIndex = z
	gui.LayoutOrder = z
	gui.Visible = node.visible ~= false
	ctx.elements += 1

	local opacity = tonumber(node.opacity) or 1
	local w, h = tonumber(node.w) or 0, tonumber(node.h) or 0
	local rotation = -(tonumber(node.rotation) or 0)
	if image and image.baked then
		w, h, rotation = tonumber(node.bw) or w, tonumber(node.bh) or h, 0
	end

	if parentNode == nil then
		-- Root frame
		if ctx.fullScreen and ctx.mode == "scale" then
			gui.Size = UDim2.fromScale(1, 1)
			local aspect = Instance.new("UIAspectRatioConstraint")
			aspect.AspectRatio = (h > 0) and (w / h) or 1
			aspect.Parent = gui
		else
			gui.Size = UDim2.fromOffset(w, h)
		end
		gui.Position = UDim2.fromScale(0.5, 0.5)
	else
		local pw, ph = tonumber(parentNode.w) or 0, tonumber(parentNode.h) or 0
		local left = (tonumber(parentNode.cx) or 0) - pw / 2
		local top = (tonumber(parentNode.cy) or 0) - ph / 2
		local rx, ry = (tonumber(node.cx) or 0) - left, (tonumber(node.cy) or 0) - top
		if ctx.mode == "scale" and pw > 0 and ph > 0 then
			gui.Position = UDim2.fromScale(rx / pw, ry / ph)
			gui.Size = UDim2.fromScale(w / pw, h / ph)
		else
			gui.Position = UDim2.fromOffset(rx, ry)
			gui.Size = UDim2.fromOffset(w, h)
		end
	end
	gui.Rotation = rotation

	if isText then
		local t = node.text
		gui.BackgroundTransparency = 1
		gui.Text = tostring(t.characters or "")
		local paint = topPaint(t.fills, false)
		if paint and paint.type == "SOLID" then
			gui.TextColor3 = color3(paint.color)
			gui.TextTransparency = math.clamp(1 - (paint.opacity or 1) * opacity, 0, 1)
		elseif paint and typeof(paint.stops) == "table" and paint.stops[1] then
			gui.TextColor3 = color3(paint.stops[1].color)
		else
			gui.TextColor3 = Color3.new(0, 0, 0)
		end
		pcall(function()
			gui.FontFace = fontFor(t.family, t.weight, t.style)
		end)
		local size = math.clamp(math.floor((tonumber(t.fontSize) or 14) + 0.5), 1, 100)
		gui.TextSize = size
		if ctx.scaleText then
			gui.TextScaled = true
			local limit = Instance.new("UITextSizeConstraint")
			limit.MaxTextSize = math.clamp(size * 2, 1, 100)
			limit.Parent = gui
		end
		gui.TextWrapped = t.autoResize ~= "WIDTH_AND_HEIGHT"
		gui.TextXAlignment = H_ALIGN[t.alignH] or Enum.TextXAlignment.Left
		gui.TextYAlignment = V_ALIGN[t.alignV] or Enum.TextYAlignment.Top
	elseif image then
		gui.BackgroundTransparency = 1
		gui.ScaleType = Enum.ScaleType.Stretch
		local ok, img = pcall(makeEditableImage, image)
		if ok then
			local okSet = pcall(function()
				gui.ImageContent = Content.fromObject(img)
			end)
			if okSet then
				liveAssets[gui] = { image = img }
				CollectionService:AddTag(gui, TAG_LIVE)
				ctx.images += 1
				if typeof(image.cache_id) == "string" then
					gui:SetAttribute("RobloxStudioBridgeImageCache", image.cache_id)
				end
				table.insert(ctx.layers, { gui = gui, figma_id = node.id, name = gui.Name })
			else
				table.insert(ctx.warnings, gui.Name .. ": this Studio version cannot show live images")
			end
		else
			table.insert(ctx.warnings, gui.Name .. ": " .. tostring(img) .. ". " .. MESH_API_TIP)
		end
	else
		local paint = topPaint(node.fills, false)
		if paint == nil then
			gui.BackgroundTransparency = 1
		elseif paint.type == "SOLID" then
			gui.BackgroundColor3 = color3(paint.color)
			gui.BackgroundTransparency = math.clamp(1 - (paint.opacity or 1) * opacity, 0, 1)
		elseif string.sub(tostring(paint.type), 1, 9) == "GRADIENT_" then
			gui.BackgroundColor3 = Color3.new(1, 1, 1)
			gui.BackgroundTransparency = math.clamp(1 - (paint.opacity or 1) * opacity, 0, 1)
			applyGradient(gui, paint)
		else
			gui.BackgroundTransparency = 1
		end
		if parentNode == nil and ctx.fullScreen and not ctx.keepRootBackground then
			gui.BackgroundTransparency = 1
		end
	end
	if gui:IsA("GuiButton") then
		gui.AutoButtonColor = true
		if gui:IsA("TextButton") then
			gui.Text = ""
		end
	end

	if not (image and image.baked) and not isText then
		local radius = tonumber(node.radius) or 0
		if node.type == "ELLIPSE" then
			local corner = Instance.new("UICorner")
			corner.CornerRadius = UDim.new(0.5, 0)
			corner.Parent = gui
		elseif radius > 0 then
			local corner = Instance.new("UICorner")
			corner.CornerRadius = UDim.new(0, radius)
			corner.Parent = gui
		end
	end
	if not (image and image.baked) then
		local stroke = topPaint(node.strokes, false)
		local weight = tonumber(node.strokeWeight) or 0
		if stroke and stroke.type == "SOLID" and weight > 0 then
			local s = Instance.new("UIStroke")
			s.Color = color3(stroke.color)
			s.Transparency = math.clamp(1 - (stroke.opacity or 1) * opacity, 0, 1)
			s.Thickness = weight
			s.ApplyStrokeMode = isText and Enum.ApplyStrokeMode.Contextual or Enum.ApplyStrokeMode.Border
			s.Parent = gui
		end
	end
	if node.clips then
		gui.ClipsDescendants = true
	end

	if not (image and image.baked) and typeof(node.children) == "table" then
		for i, child in ipairs(node.children) do
			buildUiNode(child, node, gui, ctx, i)
		end
	end
	gui.Parent = parentGui
	return gui
end

Ops.build_ui = function(args)
	local frames = args.frames or {}
	if #frames == 0 then
		error("Nothing is selected in Figma.", 0)
	end
	local mode = (args.mode == "offset") and "offset" or "scale"
	local parent = args.parent_path and resolvePath(args.parent_path) or StarterGui
	local createdInstances = {}
	local ctx = { mode = mode, elements = 0, images = 0, warnings = {}, layers = {}, keepRootBackground = args.keep_root_background == true }

	withUndo("Roblox Studio Bridge: import from Figma", function()
		for _, frame in ipairs(frames) do
			for _, child in ipairs(parent:GetChildren()) do
				if child:GetAttribute("RobloxStudioBridgeFigmaId") == frame.id then
					child:Destroy()
				end
			end
			ctx.fullScreen = (tonumber(frame.w) or 0) >= 800 and (tonumber(frame.h) or 0) >= 450
			ctx.scaleText = ctx.fullScreen and mode == "scale"
			local top
			if parent:IsA("LayerCollector") or parent:IsA("GuiObject") then
				top = buildUiNode(frame, nil, parent, ctx, 1)
			else
				local screen = Instance.new("ScreenGui")
				screen.Name = tostring(frame.name or "FigmaFrame")
				screen.ResetOnSpawn = false
				screen.ZIndexBehavior = Enum.ZIndexBehavior.Sibling
				screen.IgnoreGuiInset = ctx.fullScreen
				buildUiNode(frame, nil, screen, ctx, 1)
				screen.Parent = parent
				top = screen
			end
			top:SetAttribute("RobloxStudioBridgeFigmaId", frame.id)
			table.insert(createdInstances, top)
		end
	end)

	local created = {}
	for _, inst in ipairs(createdInstances) do
		table.insert(created, inst:GetFullName())
	end
	Selection:Set(createdInstances)
	log(("Built %d UI element(s) from Figma"):format(ctx.elements))
	local layers = {}
	for _, l in ipairs(ctx.layers) do
		if l.gui.Parent then
			table.insert(layers, { path = l.gui:GetFullName(), figma_id = l.figma_id, name = l.name, class = l.gui.ClassName })
		end
	end
	return { created = created, elements = ctx.elements, images = ctx.images, warnings = ctx.warnings, layers = layers }
end

--------------------------------------------------------------------------------
-- Ops: publish live meshes / images as real assets
--------------------------------------------------------------------------------

Ops.publish_assets = function(args)
	args = typeof(args) == "table" and args or {}
	local published, skipped, failed = 0, 0, {}
	local assets = {}
	-- only under these paths (e.g. one Figma import), when given
	local roots
	if typeof(args.paths) == "table" and #args.paths > 0 then
		roots = {}
		for _, p in ipairs(args.paths) do
			table.insert(roots, resolvePath(p))
		end
	end
	local function inScope(inst)
		if not roots then
			return true
		end
		for _, r in ipairs(roots) do
			if inst == r or inst:IsDescendantOf(r) then
				return true
			end
		end
		return false
	end
	local uploadedImages = {}
	local function uploadImage(img, name)
		if uploadedImages[img] then
			return uploadedImages[img]
		end
		local result, assetId = AssetService:CreateAssetAsync(img, Enum.AssetType.Image, { Name = name, Description = "Imported with Roblox Studio Bridge" })
		if result ~= Enum.CreateAssetResult.Success then
			error("image upload: " .. tostring(result), 0)
		end
		uploadedImages[img] = assetId
		published += 1
		return assetId
	end
	local items = {}
	for inst, live in pairs(liveAssets) do
		if inScope(inst) then
			table.insert(items, { inst, live })
		end
	end
	local anims = {}
	for _, anim in ipairs(CollectionService:GetTagged(TEMP_ANIM_TAG)) do
		if anim:IsA("Animation") and anim:IsDescendantOf(game) and inScope(anim) and anim:FindFirstChildOfClass("KeyframeSequence") then
			table.insert(anims, anim)
		end
	end
	if #items == 0 and #anims == 0 then
		return { published = 0, skipped = 0, failed = {}, note = "Nothing to publish." }
	end
	local animFailed = false
	withUndo("Roblox Studio Bridge: publish assets", function()
		for _, item in ipairs(items) do
			local inst, live = item[1], item[2]
			if not inst:IsDescendantOf(game) then
				skipped += 1
				continue
			end
			local entry = { path = inst:GetFullName(), name = inst.Name, figma_id = inst:GetAttribute("FigmaLayerId") }
			local ok, err = pcall(function()
				if live.mesh then
					local result, assetId = AssetService:CreateAssetAsync(live.mesh, Enum.AssetType.Mesh, { Name = inst.Name, Description = "Imported with Roblox Studio Bridge" })
					if result ~= Enum.CreateAssetResult.Success then
						error("mesh upload: " .. tostring(result), 0)
					end
					published += 1
					local persistent = AssetService:CreateMeshPartAsync(Content.fromAssetId(assetId))
					inst:ApplyMesh(persistent)
					persistent:Destroy()
					entry.mesh_id = assetId
				end
				if live.image then
					local id = uploadImage(live.image, inst.Name)
					if inst:IsA("MeshPart") then
						inst.TextureContent = Content.fromAssetId(id)
					elseif inst:IsA("ImageLabel") or inst:IsA("ImageButton") then
						inst.ImageContent = Content.fromAssetId(id)
					end
					entry.image_id = id
				end
			end)
			if ok then
				liveAssets[inst] = nil
				CollectionService:RemoveTag(inst, TAG_LIVE)
				for _, attr in ipairs({ "RobloxStudioBridgeMeshCache", "RobloxStudioBridgeTextureCache", "RobloxStudioBridgeImageCache" }) do
					inst:SetAttribute(attr, nil)
				end
				table.insert(assets, entry)
			else
				table.insert(failed, inst:GetFullName() .. ": " .. tostring(err))
			end
		end
		-- Blender animations: upload the KeyframeSequence as an Animation asset, then use its id
		for _, anim in ipairs(anims) do
			local kfs = anim:FindFirstChildOfClass("KeyframeSequence")
			local model = anim:FindFirstAncestorOfClass("Model")
			local name = string.sub((model and (model.Name .. " ") or "") .. anim.Name, 1, 50)
			local ok, err = pcall(function()
				local result, assetId = AssetService:CreateAssetAsync(kfs, Enum.AssetType.Animation, { Name = name, Description = "Imported with Roblox Studio Bridge" })
				if result ~= Enum.CreateAssetResult.Success then
					error("animation upload: " .. tostring(result), 0)
				end
				anim.AnimationId = "rbxassetid://" .. tostring(assetId)
				anim:SetAttribute(TEMP_ANIM_ATTR, nil)
				CollectionService:RemoveTag(anim, TEMP_ANIM_TAG)
				published += 1
				table.insert(assets, { path = anim:GetFullName(), name = anim.Name, animation_id = assetId })
			end)
			if not ok then
				table.insert(failed, anim:GetFullName() .. ": " .. tostring(err))
				animFailed = true
			end
		end
	end, true)
	log(("Published %d asset(s)"):format(published))
	local note
	if animFailed then
		note = "Some animations could not be uploaded from the plugin. Publish them from Studio's Animation Editor: select the model, open the Animation Editor, load the animation (it is in the editor's saved list), then use Publish to Roblox, and put the new id into the Animation's AnimationId."
	end
	return { published = published, skipped = skipped, failed = failed, assets = assets, note = note }
end

--------------------------------------------------------------------------------
-- Ops: Studio tools (inspect, search, scripts, console, camera, play, assets, undo)
--------------------------------------------------------------------------------

local ScriptEditorService = game:GetService("ScriptEditorService")
local LogService = game:GetService("LogService")
local InsertService = game:GetService("InsertService")
local ReflectionService
pcall(function()
	ReflectionService = game:GetService("ReflectionService")
end)

local function round3(n)
	return math.round(n * 1000) / 1000
end

local function v3(arr, what)
	if typeof(arr) ~= "table" or #arr < 3 then
		error(what .. " must be [x, y, z]", 0)
	end
	return Vector3.new(tonumber(arr[1]) or 0, tonumber(arr[2]) or 0, tonumber(arr[3]) or 0)
end

-- Values as plain JSON (numbers rounded, Roblox types spelled out the way Studio shows them).
local function encodeValue(v)
	local t = typeof(v)
	if t == "number" then
		if v ~= v or v == math.huge or v == -math.huge then
			return tostring(v)
		end
		return round3(v)
	elseif t == "boolean" or t == "nil" then
		return v
	elseif t == "string" then
		return #v > 300 and (string.sub(v, 1, 300) .. "...") or v
	elseif t == "Instance" then
		return v:GetFullName()
	elseif t == "Vector3" then
		return { round3(v.X), round3(v.Y), round3(v.Z) }
	elseif t == "Vector2" then
		return { round3(v.X), round3(v.Y) }
	elseif t == "Color3" then
		return { math.round(v.R * 255), math.round(v.G * 255), math.round(v.B * 255) }
	elseif t == "BrickColor" then
		return v.Name
	elseif t == "CFrame" then
		local rx, ry, rz = v:ToOrientation()
		return { position = { round3(v.X), round3(v.Y), round3(v.Z) }, orientation = { round3(math.deg(rx)), round3(math.deg(ry)), round3(math.deg(rz)) } }
	elseif t == "EnumItem" then
		return tostring(v)
	end
	return tostring(v)
end

local COMMON_PROPS = { "Name", "ClassName", "Parent", "Archivable", "Position", "Size", "CFrame", "Orientation", "Color", "BrickColor", "Material", "Transparency", "Anchored", "CanCollide", "Locked", "Shape", "MeshId", "TextureID", "Text", "TextColor3", "TextSize", "Font", "BackgroundColor3", "BackgroundTransparency", "Visible", "AnchorPoint", "ZIndex", "Image", "Enabled", "Disabled", "RunContext", "Value", "PrimaryPart", "WorldPivot", "Brightness", "Range", "SoundId", "Volume", "Playing", "Looped", "Health", "MaxHealth", "WalkSpeed", "JumpPower" }

local function propertyNames(className)
	local names = {}
	if ReflectionService then
		local ok, list = pcall(ReflectionService.GetPropertiesOfClass, ReflectionService, className)
		if ok and typeof(list) == "table" then
			for _, p in ipairs(list) do
				local display = typeof(p.Display) == "table" and p.Display or {}
				local permits = typeof(p.Permits) == "table" and p.Permits or {}
				local first = string.sub(p.Name, 1, 1)
				if permits.Read ~= nil and not display.DeprecationMessage and first == string.upper(first) then
					table.insert(names, p.Name)
				end
			end
		end
	end
	if #names == 0 then
		names = COMMON_PROPS
	end
	table.sort(names)
	return names
end

Ops.inspect = function(args)
	local inst = resolvePath(args.path)
	local props = {}
	for _, name in ipairs(propertyNames(inst.ClassName)) do
		local ok, value = pcall(function()
			return (inst :: any)[name]
		end)
		local t = typeof(value)
		if ok and t ~= "function" and t ~= "RBXScriptSignal" then
			props[name] = encodeValue(value)
		end
	end
	local attributes = {}
	for k, v in pairs(inst:GetAttributes()) do
		attributes[k] = encodeValue(v)
	end
	local children = inst:GetChildren()
	local byClass, sample = {}, {}
	for i, child in ipairs(children) do
		byClass[child.ClassName] = (byClass[child.ClassName] or 0) + 1
		if i <= 50 then
			table.insert(sample, child.Name .. " [" .. child.ClassName .. "]")
		end
	end
	local result = {
		path = inst:GetFullName(),
		class = inst.ClassName,
		properties = props,
		attributes = attributes,
		tags = CollectionService:GetTags(inst),
		children = { count = #children, by_class = byClass, first = sample },
	}
	if inst:IsA("Model") then
		local ok, cf, size = pcall(inst.GetBoundingBox, inst)
		if ok then
			result.bounding_box = { center = encodeValue(cf.Position), size = encodeValue(size) }
		end
	end
	if inst:IsA("LuaSourceContainer") then
		local ok, src = pcall(function()
			return ScriptEditorService:GetEditorSource(inst)
		end)
		src = ok and src or ""
		result.script = { lines = select(2, string.gsub(src, "\n", "")) + 1, characters = #src }
	end
	return result
end

-- Every instance we may look at (skips services a plugin cannot read).
local function eachDescendant(root, fn)
	local roots = root == game and game:GetChildren() or { root }
	local seen = 0
	for _, r in ipairs(roots) do
		local ok, list = pcall(r.GetDescendants, r)
		if ok then
			if fn(r) == false then
				return
			end
			for _, inst in ipairs(list) do
				seen += 1
				if seen % 20000 == 0 then
					task.wait()
				end
				if fn(inst) == false then
					return
				end
			end
		end
	end
end

Ops.search = function(args)
	local root = resolvePath(args.root or "game")
	local name = typeof(args.name) == "string" and string.lower(args.name) or nil
	local class = typeof(args.class) == "string" and args.class ~= "" and args.class or nil
	local tag = typeof(args.tag) == "string" and args.tag ~= "" and args.tag or nil
	local limit = math.clamp(tonumber(args.limit) or 50, 1, 500)
	local results, total = {}, 0
	eachDescendant(root, function(inst)
		if name and not string.find(string.lower(inst.Name), name, 1, true) then
			return
		end
		if class then
			local ok, isA = pcall(inst.IsA, inst, class)
			if not (ok and isA) then
				return
			end
		end
		if tag and not CollectionService:HasTag(inst, tag) then
			return
		end
		total += 1
		if #results < limit then
			table.insert(results, { path = inst:GetFullName(), class = inst.ClassName })
		end
	end)
	return { root = root:GetFullName(), matches = results, total = total, truncated = total > #results }
end

local function scriptSource(s)
	local ok, src = pcall(function()
		return ScriptEditorService:GetEditorSource(s)
	end)
	if ok and typeof(src) == "string" then
		return src
	end
	return s.Source
end

local function allScripts()
	local list = {}
	eachDescendant(game, function(inst)
		if inst:IsA("LuaSourceContainer") then
			table.insert(list, inst)
		end
	end)
	return list
end

local function splitLines(src)
	local lines = string.split(src, "\n")
	for i, l in ipairs(lines) do
		lines[i] = string.gsub(l, "\r$", "")
	end
	return lines
end

Ops.script_read = function(args)
	local s = resolvePath(args.path)
	if not s:IsA("LuaSourceContainer") then
		error(s:GetFullName() .. " is a " .. s.ClassName .. ", not a script", 0)
	end
	local lines = splitLines(scriptSource(s))
	local first = math.max(1, math.floor(tonumber(args.start_line) or 1))
	local last = math.min(#lines, math.floor(tonumber(args.end_line) or (first + 499)))
	local out = table.create(math.max(0, last - first + 1))
	for i = first, last do
		table.insert(out, i .. "→" .. lines[i])
	end
	return { path = s:GetFullName(), class = s.ClassName, total_lines = #lines, from = first, to = last, text = table.concat(out, "\n") }
end

Ops.script_search = function(args)
	local query = string.lower(tostring(args.query or ""))
	local limit = math.clamp(tonumber(args.limit) or 20, 1, 200)
	local scored = {}
	for _, s in ipairs(allScripts()) do
		local name = string.lower(s.Name)
		local full = string.lower(s:GetFullName())
		local score
		if query == "" then
			score = 1
		elseif name == query then
			score = 100
		elseif string.sub(name, 1, #query) == query then
			score = 80
		elseif string.find(name, query, 1, true) then
			score = 60
		elseif string.find(full, query, 1, true) then
			score = 40
		else
			-- letters in order (fuzzy): "plyctl" finds "PlayerController"
			local pos = 1
			for ch in string.gmatch(query, ".") do
				pos = string.find(name, ch, pos, true)
				if not pos then
					break
				end
				pos += 1
			end
			score = pos and 20 or nil
		end
		if score then
			table.insert(scored, { score = score, path = s:GetFullName(), class = s.ClassName })
		end
	end
	table.sort(scored, function(a, b)
		if a.score ~= b.score then
			return a.score > b.score
		end
		return a.path < b.path
	end)
	local out = {}
	for i = 1, math.min(limit, #scored) do
		table.insert(out, { path = scored[i].path, class = scored[i].class })
	end
	return { matches = out, total = #scored }
end

Ops.script_grep = function(args)
	local pattern = tostring(args.pattern or "")
	if pattern == "" then
		error("pattern is required", 0)
	end
	local plain = args.regex ~= true
	local caseSensitive = args.case_sensitive == true
	local needle = caseSensitive and pattern or string.lower(pattern)
	local limit = math.clamp(tonumber(args.limit) or 50, 1, 500)
	local matches, total, files = {}, 0, 0
	for _, s in ipairs(allScripts()) do
		local hit = false
		for i, line in ipairs(splitLines(scriptSource(s))) do
			local hay = caseSensitive and line or string.lower(line)
			local ok, found = pcall(string.find, hay, needle, 1, plain)
			if not ok then
				error("bad pattern: " .. tostring(found), 0)
			end
			if found then
				total += 1
				hit = true
				if #matches < limit then
					table.insert(matches, { path = s:GetFullName(), line = i, text = string.sub(line, 1, 300) })
				end
			end
		end
		if hit then
			files += 1
		end
	end
	return { matches = matches, total = total, files = files, truncated = total > #matches }
end

local function countPlain(hay, needle)
	local n, pos = 0, 1
	while true do
		local s, e = string.find(hay, needle, pos, true)
		if not s then
			return n
		end
		n += 1
		pos = e + 1
	end
end

local function replacePlain(hay, old, new, all)
	local out, pos = {}, 1
	while true do
		local s, e = string.find(hay, old, pos, true)
		if not s then
			break
		end
		table.insert(out, string.sub(hay, pos, s - 1))
		table.insert(out, new)
		pos = e + 1
		if not all then
			break
		end
	end
	table.insert(out, string.sub(hay, pos))
	return table.concat(out)
end

Ops.script_edit = function(args)
	local ok, s = pcall(resolvePath, args.path)
	local created = false
	if not ok then
		local class = args.create_class
		if class ~= "Script" and class ~= "LocalScript" and class ~= "ModuleScript" then
			error(tostring(s) .. ' (pass create_class "Script", "LocalScript" or "ModuleScript" to create it)', 0)
		end
		local parentPath, name = string.match(tostring(args.path), "^(.*)[%./]([^%./]+)$")
		if not parentPath then
			error("path must include the parent, e.g. ServerScriptService.MyScript", 0)
		end
		local parent = resolvePath(parentPath)
		s = Instance.new(class)
		s.Name = name
		created = true
		withUndo("Bridge: create " .. name, function()
			s.Parent = parent
		end)
	end
	if not s:IsA("LuaSourceContainer") then
		error(s:GetFullName() .. " is a " .. s.ClassName .. ", not a script", 0)
	end
	local old = scriptSource(s)
	local new = old
	if typeof(args.source) == "string" then
		new = args.source
	end
	for i, edit in ipairs(typeof(args.edits) == "table" and args.edits or {}) do
		local from, to = tostring(edit.old or ""), tostring(edit.new or "")
		if from == "" then
			error(("edit %d: old text is empty"):format(i), 0)
		end
		local n = countPlain(new, from)
		if n == 0 then
			error(("edit %d: text not found in %s (nothing was changed)"):format(i, s:GetFullName()), 0)
		elseif n > 1 and not edit.replace_all then
			error(("edit %d: text found %d times; add more surrounding text or set replace_all (nothing was changed)"):format(i, n), 0)
		end
		new = replacePlain(new, from, to, edit.replace_all == true)
	end
	if new ~= old then
		withUndo("Bridge: edit " .. s.Name, function()
			local okUpdate = pcall(function()
				ScriptEditorService:UpdateSourceAsync(s, function()
					return new
				end)
			end)
			if not okUpdate then
				s.Source = new
			end
		end)
	end
	return { path = s:GetFullName(), class = s.ClassName, created = created, changed = new ~= old, lines = #splitLines(new) }
end

local MESSAGE_TYPES = {
	[Enum.MessageType.MessageOutput] = "output",
	[Enum.MessageType.MessageInfo] = "info",
	[Enum.MessageType.MessageWarning] = "warning",
	[Enum.MessageType.MessageError] = "error",
}

Ops.console = function(args)
	local since = tonumber(args.since) or 0
	local limit = math.clamp(tonumber(args.limit) or 100, 1, 1000)
	local contains = typeof(args.contains) == "string" and string.lower(args.contains) or nil
	local types
	if typeof(args.types) == "table" and #args.types > 0 then
		types = {}
		for _, t in ipairs(args.types) do
			types[string.lower(tostring(t))] = true
		end
	end
	local picked = {}
	local latest = since
	for _, e in ipairs(LogService:GetLogHistory()) do
		local kind = MESSAGE_TYPES[e.messageType] or "output"
		latest = math.max(latest, e.timestamp or 0)
		if (e.timestamp or 0) > since and (not types or types[kind]) and (not contains or string.find(string.lower(e.message), contains, 1, true)) then
			table.insert(picked, { time = e.timestamp, type = kind, message = string.sub(e.message, 1, 2000) })
		end
	end
	local first = math.max(1, #picked - limit + 1)
	local out = table.create(#picked - first + 1)
	for i = first, #picked do
		table.insert(out, picked[i])
	end
	return { entries = out, total = #picked, latest = latest }
end

local function cameraInfo()
	local cam = workspace.CurrentCamera
	return {
		position = encodeValue(cam.CFrame.Position),
		look_at = encodeValue(cam.CFrame.Position + cam.CFrame.LookVector * 20),
		cframe = { cam.CFrame:GetComponents() },
		field_of_view = cam.FieldOfView,
		viewport = encodeValue(cam.ViewportSize),
	}
end

Ops.camera = function(args)
	local cam = workspace.CurrentCamera
	local before = cameraInfo()
	before.show_ui = StarterGui.ShowDevelopmentGui
	if typeof(args.restore) == "table" and #args.restore == 12 then
		cam.CFrame = CFrame.new(table.unpack(args.restore))
	elseif args.focus then
		local inst = resolvePath(args.focus)
		local cf, size
		if inst:IsA("Model") then
			cf, size = inst:GetBoundingBox()
		elseif inst:IsA("BasePart") then
			cf, size = inst.CFrame, inst.Size
		else
			error("focus must be a Model or a part", 0)
		end
		local center = cf.Position
		local radius = math.max(size.Magnitude / 2, 0.5)
		local dist = radius / math.sin(math.rad(cam.FieldOfView / 2)) * 1.15
		local dir = args.direction and v3(args.direction, "direction").Unit or Vector3.new(1, 0.75, 1).Unit
		cam.CFrame = CFrame.lookAt(center + dir * dist, center)
		cam.Focus = CFrame.new(center)
	elseif args.position then
		local pos = v3(args.position, "position")
		local target = args.look_at and v3(args.look_at, "look_at") or (pos + cam.CFrame.LookVector)
		cam.CFrame = CFrame.lookAt(pos, target)
		cam.Focus = CFrame.new(target)
	end
	if typeof(args.show_ui) == "boolean" then
		StarterGui.ShowDevelopmentGui = args.show_ui
	end
	task.wait(0.15) -- let Studio draw the new view
	return { before = before, after = cameraInfo() }
end

Ops.select = function(args)
	local list = {}
	for _, p in ipairs(typeof(args.paths) == "table" and args.paths or {}) do
		table.insert(list, resolvePath(p))
	end
	Selection:Set(list)
	return Ops.get_selection()
end

Ops.state = function()
	local mode = RunService:IsRunning() and "running" or "edit"
	local count = 0
	pcall(function()
		count = #workspace:GetDescendants()
	end)
	return {
		place = game.Name,
		place_id = game.PlaceId,
		game_id = game.GameId,
		mode = mode,
		studio_version = version(),
		plugin = VERSION,
		selection = Ops.get_selection().selection,
		camera = cameraInfo(),
		workspace_instances = count,
	}
end

Ops.play = function(args)
	local action = tostring(args.action or "")
	if action == "run" then
		if RunService:IsRunning() then
			return { mode = "running", note = "already running" }
		end
		RunService:Run()
	elseif action == "stop" then
		if not RunService:IsRunning() then
			return { mode = "edit", note = "not running" }
		end
		RunService:Stop()
	elseif action == "pause" then
		RunService:Pause()
	else
		error('action must be "run", "pause" or "stop"', 0)
	end
	task.wait(0.3)
	return { mode = RunService:IsRunning() and "running" or "edit" }
end

local RISKY = { "require%s*%(%s*%d", "getfenv", "setfenv", "loadstring", "HttpService", "TeleportService", "MarketplaceService", "string%.reverse", "\\%d%d%d" }

Ops.insert_asset = function(args)
	local id = math.floor(tonumber(args.asset_id) or 0)
	if id <= 0 then
		error("asset_id must be a number", 0)
	end
	local objects
	local ok, model = pcall(InsertService.LoadAsset, InsertService, id)
	if ok and model then
		objects = model:GetChildren()
	else
		local ok2, list = pcall(function()
			return game:GetObjects("rbxassetid://" .. id)
		end)
		if not ok2 then
			error(("could not load asset %d: %s"):format(id, tostring(ok and "empty" or model)), 0)
		end
		objects = list
	end
	local parent = args.parent_path and resolvePath(args.parent_path) or workspace
	local cam = workspace.CurrentCamera
	local inserted, scripts, warnings = {}, {}, {}
	withUndo("Bridge: insert asset " .. id, function()
		for _, obj in ipairs(objects) do
			obj.Parent = parent
			if obj:IsA("PVInstance") and (parent == workspace or parent:IsDescendantOf(workspace)) then
				local target = args.position and v3(args.position, "position") or (cam.CFrame.Position + cam.CFrame.LookVector * 25)
				pcall(function()
					obj:PivotTo(CFrame.new(target) * obj:GetPivot().Rotation)
				end)
			end
			table.insert(inserted, obj:GetFullName())
			for _, d in ipairs(obj:GetDescendants()) do
				if d:IsA("LuaSourceContainer") then
					local src = scriptSource(d)
					table.insert(scripts, { path = d:GetFullName(), class = d.ClassName, lines = #splitLines(src) })
					for _, pat in ipairs(RISKY) do
						if string.find(src, pat) then
							table.insert(warnings, ("%s uses %s - read it before playing"):format(d:GetFullName(), (string.gsub(pat, "%%", ""))))
						end
					end
				end
			end
		end
	end)
	if #scripts > 0 then
		table.insert(warnings, 1, ("This asset has %d script(s). Free models sometimes hide harmful scripts; review them with roblox_script_read."):format(#scripts))
	end
	Selection:Set(objects)
	return { inserted = inserted, scripts = scripts, warnings = warnings }
end

Ops.undo = function(args)
	local steps = math.clamp(math.floor(tonumber(args.steps) or 1), 1, 50)
	for _ = 1, steps do
		if args.redo then
			ChangeHistoryService:Redo()
		else
			ChangeHistoryService:Undo()
		end
	end
	return { done = steps, redo = args.redo == true }
end

--------------------------------------------------------------------------------
-- Files the bridge keeps on disk for Studio (RobloxStudioBridge\checkpoints, RobloxStudioBridge\cache)
--------------------------------------------------------------------------------

local EncodingService = game:GetService("EncodingService")
local SerializationService = game:GetService("SerializationService")
local StudioTestService = game:GetService("StudioTestService")
local Players = game:GetService("Players")
local GuiService = game:GetService("GuiService")
local UserInputService = game:GetService("UserInputService")
local PathfindingService = game:GetService("PathfindingService")
local Stats = game:GetService("Stats")

local function bufferToBase64(buf)
	return buffer.tostring(EncodingService:Base64Encode(buf))
end

local function query(params)
	local parts = {}
	for k, v in pairs(params) do
		table.insert(parts, k .. "=" .. HttpService:UrlEncode(tostring(v)))
	end
	return table.concat(parts, "&")
end

local FILE_CHUNK = 3 * 1024 * 1024

local function putFile(area, path, buf)
	local n = buffer.len(buf)
	local offset = 0
	repeat
		local len = math.min(FILE_CHUNK, n - offset)
		local part = buffer.create(len)
		buffer.copy(part, 0, buf, offset, len)
		local data, err = request("POST", "/files/put?" .. query({ area = area, path = path, offset = offset }), { b64 = bufferToBase64(part) })
		if not data then
			error(("could not save %s: %s"):format(path, tostring(err)), 0)
		end
		offset += len
	until offset >= n
	return n
end

-- A playtest client that may not use HTTP reads files through the playtest server instead (set below).
local fileViaRelay = nil
local RELAY_CHUNK = 512 * 1024

local function getFile(area, path)
	local parts, offset, size = {}, 0, 0
	repeat
		local data, err
		if fileViaRelay then
			data, err = fileViaRelay(area, path, offset, RELAY_CHUNK)
		else
			data, err = request("GET", "/files/get?" .. query({ area = area, path = path, offset = offset, length = FILE_CHUNK }))
		end
		if not data then
			error(("could not read %s: %s"):format(path, tostring(err)), 0)
		end
		local part = base64ToBuffer(data.b64 or "")
		table.insert(parts, part)
		offset += buffer.len(part)
		size = tonumber(data.size) or 0
	until offset >= size or buffer.len(part) == 0
	if #parts == 1 then
		return parts[1]
	end
	local out = buffer.create(offset)
	local o = 0
	for _, p in ipairs(parts) do
		buffer.copy(out, o, p)
		o += buffer.len(p)
	end
	return out
end

local function putJson(area, path, t)
	return putFile(area, path, buffer.fromstring(HttpService:JSONEncode(t)))
end

local function getJson(area, path)
	return HttpService:JSONDecode(buffer.tostring(getFile(area, path)))
end

local function safeName(s, maxLen)
	s = string.gsub(tostring(s or ""), "[^%w%-_ ]", "_")
	s = string.gsub(s, "^%s+", "")
	s = string.gsub(s, "%s+$", "")
	if s == "" then
		s = "unnamed"
	end
	return string.sub(s, 1, maxLen or 60)
end

local function placeKey()
	if game.PlaceId ~= 0 then
		return "place-" .. tostring(game.PlaceId)
	end
	return safeName(game.Name, 60)
end

--------------------------------------------------------------------------------
-- Live (unpublished) Blender meshes and Figma images in playtests and reopened places
--------------------------------------------------------------------------------
-- A live mesh/image exists only in the Studio session that made it: a playtest's copies of the place (and the place
-- opened again later) show it as a grey block or a blank image. The bridge keeps a copy of each one's data on disk
-- (RobloxStudioBridge\cache) and this rebuilds them wherever they are missing, in the editor and in playtests.

local MESH_CACHE_ATTR = "RobloxStudioBridgeMeshCache"
local TEXTURE_CACHE_ATTR = "RobloxStudioBridgeTextureCache"
local IMAGE_CACHE_ATTR = "RobloxStudioBridgeImageCache"

local function liveSummary()
	local total, cached, uncached = 0, 0, {}
	for _, inst in ipairs(CollectionService:GetTagged(TAG_LIVE)) do
		if inst:IsDescendantOf(game) then
			total += 1
			if inst:GetAttribute(MESH_CACHE_ATTR) or inst:GetAttribute(TEXTURE_CACHE_ATTR) or inst:GetAttribute(IMAGE_CACHE_ATTR) then
				cached += 1
			elseif #uncached < 20 then
				table.insert(uncached, inst:GetFullName())
			end
		end
	end
	return { total = total, cached = cached, uncached = uncached }
end

local function restoreLiveAssets(force)
	local restored, failed = 0, {}
	local images = {}
	local function cachedImage(id)
		if images[id] == nil then
			local ok, img = pcall(function()
				return makeEditableImage(getJson("cache", id .. ".json"))
			end)
			images[id] = ok and img or false
			if not ok and #failed < 20 then
				table.insert(failed, "image " .. id .. ": " .. tostring(img))
			end
		end
		return images[id] or nil
	end
	for _, inst in ipairs(CollectionService:GetTagged(TAG_LIVE)) do
		if (liveAssets[inst] and not force) or not inst:IsDescendantOf(game) then
			continue
		end
		local ok, err = pcall(function()
			local live = {}
			local meshId = inst:GetAttribute(MESH_CACHE_ATTR)
			if inst:IsA("MeshPart") and typeof(meshId) == "string" then
				local em = buildEditableMesh(getJson("cache", meshId .. ".json"))
				local fresh = createMeshPart(em)
				inst:ApplyMesh(fresh)
				fresh:Destroy()
				live.mesh = em
			end
			local texId = inst:GetAttribute(TEXTURE_CACHE_ATTR)
			if inst:IsA("MeshPart") and typeof(texId) == "string" then
				local img = cachedImage(texId)
				if img then
					inst.TextureContent = Content.fromObject(img)
					live.image = img
				end
			end
			local imgId = inst:GetAttribute(IMAGE_CACHE_ATTR)
			if (inst:IsA("ImageLabel") or inst:IsA("ImageButton")) and typeof(imgId) == "string" then
				local img = cachedImage(imgId)
				if img then
					inst.ImageContent = Content.fromObject(img)
					live.image = img
				end
			end
			if live.mesh or live.image then
				liveAssets[inst] = live
				restored += 1
			end
		end)
		if not ok and #failed < 20 then
			table.insert(failed, inst:GetFullName() .. ": " .. tostring(err))
		end
	end
	return { restored = restored, failed = failed }
end

Ops.restore_live_assets = function(args)
	local r = restoreLiveAssets(args.force == true)
	r.summary = liveSummary()
	return r
end

local function liveWarning()
	local s = liveSummary()
	if s.total == 0 then
		return nil
	end
	local text = ("%d Blender mesh(es) / Figma image(s) are live previews, not published assets."):format(s.total)
	if s.cached > 0 then
		text ..= (" The bridge rebuilds %d of them inside the playtest from its cache."):format(s.cached)
	end
	if #s.uncached > 0 then
		text ..= (" %d have no cached copy (imported before bridge 1.4) and will show as grey blocks / blank images in Play: re-import them, or publish them with roblox_publish_assets (e.g. %s)."):format(s.total - s.cached, table.concat(s.uncached, ", ", 1, math.min(3, #s.uncached)))
	end
	text ..= " The published game needs them published (roblox_publish_assets)."
	return text
end

--------------------------------------------------------------------------------
-- Playtests: start/stop from the editor (StudioTestService), and the play agent's ops
--------------------------------------------------------------------------------

local session = nil
-- A test that was stopped with Studio's own Stop button (or that crashed) can leave the Execute*Async call above
-- without an answer, so the session looks "running" forever while Studio is idle. Once Studio is back in edit mode
-- for a while, such a session is over.
local STALE_SESSION_S = 12

local function editModeActive()
	local ok, v = pcall(function()
		return StudioTestService.EditModeActive
	end)
	if ok and typeof(v) == "boolean" then
		return v
	end
	return nil
end

local function sessionRunning()
	if not session or session.done then
		return false
	end
	if editModeActive() == true and os.time() - session.started >= STALE_SESSION_S then
		session.done = true
		session.ok = false
		session.stale = true
		session.result = "ended (Studio was back in edit mode)"
		session.ended = os.time()
		log("Cleared a playtest record that had ended without telling the bridge")
		return false
	end
	return true
end

Ops.playtest_start = function(args)
	local editActive = editModeActive()
	local running = sessionRunning()
	if editActive == false or RunService:IsRunning() or running then
		return {
			already = true,
			reason = editActive == false and "studio_testing" or (running and "session" or "running"),
			session_age = session and (os.time() - session.started) or nil,
			note = "a playtest is already running",
		}
	end
	local mode = tostring(args.mode or "play")
	local players = math.clamp(math.floor(tonumber(args.players) or 1), 1, 8)
	local s = { mode = mode, players = players, started = os.time(), done = false }
	session = s
	task.spawn(function()
		local ok, result = pcall(function()
			local testArgs = { startedBy = "RobloxStudioBridge" }
			if mode == "run" then
				return StudioTestService:ExecuteRunModeAsync(testArgs)
			elseif mode == "multiplayer" then
				return StudioTestService:ExecuteMultiplayerTestAsync(players, testArgs)
			end
			return StudioTestService:ExecutePlayModeAsync(testArgs)
		end)
		s.done = true
		s.ok = ok
		s.result = ok and encodeValue(result) or tostring(result)
		s.ended = os.time()
		log(("Playtest (%s) ended%s"):format(mode, ok and "" or (": " .. tostring(result))))
	end)
	task.wait(0.4)
	if s.done and not s.ok then
		error("could not start the playtest: " .. tostring(s.result), 0)
	end
	log(("Started a playtest (%s%s)"):format(mode, mode == "multiplayer" and (", " .. players .. " players") or ""))
	return { started = true, mode = mode, players = players, warning = liveWarning() }
end

Ops.playtest_status = function()
	local wasStale = session and not session.done
	local running = sessionRunning()
	local editActive = editModeActive()
	local edit = editActive
	if edit == nil then
		edit = not RunService:IsRunning()
	end
	return {
		edit_mode = edit,
		edit_mode_known = editActive ~= nil,
		session_running = running,
		stale_cleared = (wasStale and session and session.stale) or nil,
		session = session and { mode = session.mode, players = session.players, done = session.done, ok = session.ok, result = session.result, started = session.started, ended = session.ended } or nil,
	}
end

-- The bridge found no playtest connected although a test looked "running": forget it (and ask Studio to stop).
Ops.playtest_reset = function(args)
	if session and not session.done then
		session.done = true
		session.ok = false
		session.stale = true
		session.result = "cleared by the bridge (no playtest was connected)"
		session.ended = os.time()
	end
	if typeof(args) == "table" and args.stop then
		pcall(function()
			RunService:Stop()
		end)
	end
	return Ops.playtest_status()
end

Ops.playtest_stop = function()
	-- Normally the server agent ends the test (StudioTestService:EndTest). This is the fallback from the editor.
	local ok, err = pcall(function()
		RunService:Stop()
	end)
	return { stopped = ok, error = ok and nil or tostring(err) }
end

Ops.end_test = function(args)
	if PLAY_ROLE ~= "server" then
		error("end the playtest from the server target", 0)
	end
	local value = args.result
	if value == nil then
		value = "ended by the Roblox Studio Bridge"
	end
	task.defer(function()
		local ok = pcall(function()
			StudioTestService:EndTest(value)
		end)
		if not ok then
			pcall(function()
				RunService:Stop()
			end)
		end
	end)
	return { ending = true }
end

Ops.add_players = function(args)
	if PLAY_ROLE ~= "server" then
		error("add players from the server target of a multiplayer test", 0)
	end
	local n = math.clamp(math.floor(tonumber(args.count) or 1), 1, 8)
	StudioTestService:AddPlayers(n)
	return { added = n }
end

local function characterParts(timeout)
	local lp = Players.LocalPlayer
	if not lp then
		error("this target has no player of its own (it is the server): use a client target", 0)
	end
	local deadline = os.clock() + (timeout or 15)
	local char = lp.Character
	while not (char and char:FindFirstChildOfClass("Humanoid") and char:FindFirstChild("HumanoidRootPart")) do
		if os.clock() > deadline then
			error(lp.Name .. " has no character (yet). Is CharacterAutoLoads off, or the player dead?", 0)
		end
		task.wait(0.1)
		char = lp.Character
	end
	return char, char:FindFirstChildOfClass("Humanoid"), char:FindFirstChild("HumanoidRootPart")
end

local function pointOf(inst)
	if inst:IsA("PVInstance") then
		return inst:GetPivot().Position
	elseif inst:IsA("Attachment") then
		return inst.WorldPosition
	end
	error(inst:GetFullName() .. " has no position", 0)
end

Ops.play_info = function()
	local players = {}
	for _, p in ipairs(Players:GetPlayers()) do
		local char = p.Character
		local root = char and char:FindFirstChild("HumanoidRootPart")
		local hum = char and char:FindFirstChildOfClass("Humanoid")
		local entry = { name = p.Name, user_id = p.UserId, team = p.Team and p.Team.Name or nil }
		if root then
			entry.position = encodeValue(root.Position)
		end
		if hum then
			entry.health = round3(hum.Health)
		end
		local ls = p:FindFirstChild("leaderstats")
		if ls then
			entry.leaderstats = {}
			for _, v in ipairs(ls:GetChildren()) do
				if v:IsA("ValueBase") then
					entry.leaderstats[v.Name] = encodeValue((v :: any).Value)
				end
			end
		end
		table.insert(players, entry)
	end
	local info = { role = PLAY_ROLE or "edit", place = game.Name, game_time = round3(workspace.DistributedGameTime), players = players }
	if PLAY_ROLE == "client" then
		info.local_player = Players.LocalPlayer and Players.LocalPlayer.Name
		info.viewport = encodeValue(workspace.CurrentCamera.ViewportSize)
		info.touch_enabled = UserInputService.TouchEnabled
		info.gamepad_enabled = UserInputService.GamepadEnabled
	end
	return info
end

Ops.move_to = function(args)
	local _, hum, root = characterParts(15)
	local target
	if args.path then
		target = pointOf(resolvePath(args.path))
	else
		target = v3(args.position, "position")
	end
	local started = os.clock()
	if args.teleport then
		root.CFrame = CFrame.new(target + Vector3.new(0, 3, 0)) * root.CFrame.Rotation
		task.wait(0.25)
		return { reached = true, teleported = true, position = encodeValue(root.Position), seconds = round3(os.clock() - started) }
	end
	local timeout = math.clamp(tonumber(args.timeout) or 20, 1, 120)
	local waypoints, usedPath = { { Position = target, Action = Enum.PathWaypointAction.Walk } }, false
	if args.pathfind ~= false then
		local path = PathfindingService:CreatePath({ AgentRadius = 2, AgentHeight = 5, AgentCanJump = true })
		local ok = pcall(function()
			path:ComputeAsync(root.Position, target)
		end)
		if ok and path.Status == Enum.PathStatus.Success then
			waypoints, usedPath = path:GetWaypoints(), true
		end
	end
	for _, wp in ipairs(waypoints) do
		if os.clock() - started >= timeout or hum.Health <= 0 then
			break
		end
		if wp.Action == Enum.PathWaypointAction.Jump then
			hum.Jump = true
		end
		local finished = false
		local conn = hum.MoveToFinished:Connect(function()
			finished = true
		end)
		hum:MoveTo(wp.Position)
		local t0 = os.clock()
		while not finished and os.clock() - t0 < 8 and os.clock() - started < timeout do
			task.wait(0.05)
		end
		conn:Disconnect()
	end
	local flat = Vector3.new(1, 0, 1)
	local dist = ((root.Position - target) * flat).Magnitude
	local tolerance = tonumber(args.tolerance) or 4
	return {
		reached = dist <= tolerance,
		distance = round3(dist),
		position = encodeValue(root.Position),
		seconds = round3(os.clock() - started),
		path = usedPath and #waypoints or nil,
		alive = hum.Health > 0,
	}
end

-- Where a ScreenGui's (0, 0) is on the screen: below Roblox's top bar unless it ignores the inset.
-- Where UI is drawn: the PlayerGui in a playtest client, CoreGui otherwise.
local function guiHolder()
	if PLAY_ROLE == "client" then
		return Players.LocalPlayer and Players.LocalPlayer:FindFirstChildOfClass("PlayerGui")
	end
	return game:GetService("CoreGui")
end

-- AbsolutePosition is measured from just below Roblox's top bar, inside the device's safe area, for every ScreenGui.
-- This finds where the whole device screen starts in those terms (e.g. (0,-105) on a notched phone: 47 notch + 58 top
-- bar) and its size, with an invisible full-screen probe. Screen pixels = AbsolutePosition - origin.
local function screenFrame()
	local holder = guiHolder()
	if not holder then
		return Vector2.zero, workspace.CurrentCamera.ViewportSize
	end
	local sg = Instance.new("ScreenGui")
	sg.Name = "RobloxStudioBridgeProbe"
	sg.IgnoreGuiInset = true
	pcall(function()
		sg.ScreenInsets = Enum.ScreenInsets.None
	end)
	sg.ResetOnSpawn = false
	sg.Archivable = false
	local f = Instance.new("Frame")
	f.Size = UDim2.fromScale(1, 1)
	f.BackgroundTransparency = 1
	f.Parent = sg
	sg.Parent = holder
	local pos, size = f.AbsolutePosition, f.AbsoluteSize
	if size.X < 1 then
		RunService.Heartbeat:Wait()
		pos, size = f.AbsolutePosition, f.AbsoluteSize
	end
	sg:Destroy()
	return pos, size
end

local function visibleChain(obj, stop)
	local cur = obj
	while cur and cur ~= stop do
		if cur:IsA("GuiObject") and not cur.Visible then
			return false
		end
		if cur:IsA("LayerCollector") and not cur.Enabled then
			return false
		end
		cur = cur.Parent
	end
	return true
end

local function drawsSomething(o)
	if o.BackgroundTransparency < 0.98 then
		return true
	end
	if (o:IsA("TextLabel") or o:IsA("TextButton") or o:IsA("TextBox")) and o.Text ~= "" and o.TextTransparency < 0.98 then
		return true
	end
	if (o:IsA("ImageLabel") or o:IsA("ImageButton")) and o.ImageTransparency < 0.98 then
		return true
	end
	return false
end

-- Where Roblox's own UI sits on this screen, in screen pixels: the top bar buttons, and (approximately, from Roblox's
-- PlayerModule) the touch controls a phone/tablet shows. `off` = where the safe area (the camera viewport) starts.
local function coreZones(vp, touch, off)
	local inset = GuiService:GetGuiInset()
	local zones = {}
	local okTb, tb = pcall(function()
		return GuiService.TopbarInset
	end)
	local barH = math.max(inset.Y, okTb and tb.Max.Y or 0)
	if barH > 0 then
		local left = okTb and tb.Min.X or 120
		local right = okTb and tb.Max.X or vp.X
		table.insert(zones, { name = "Roblox top bar buttons (left: menu, chat)", x1 = 0, y1 = 0, x2 = left, y2 = barH })
		if right < vp.X - 1 then
			table.insert(zones, { name = "Roblox top bar buttons (right)", x1 = right, y1 = 0, x2 = vp.X, y2 = barH })
		end
	end
	if touch then
		local small = math.min(vp.X, vp.Y) <= 500
		local js = small and 70 or 120
		local jx = vp.X - (js * 1.5 - 10)
		local jy = small and (vp.Y - js - 20) or (vp.Y - js * 1.75)
		table.insert(zones, { name = "touch jump button (approx.)", x1 = jx, y1 = jy, x2 = jx + js, y2 = jy + js })
		local stick = small and 100 or 160
		table.insert(zones, { name = "touch thumbstick area (approx.)", x1 = 0, y1 = vp.Y - stick * 1.6, x2 = vp.X * 0.4, y2 = vp.Y })
	end
	for _, z in ipairs(zones) do
		z.x1, z.x2, z.y1, z.y2 = z.x1 + off.X, z.x2 + off.X, z.y1 + off.Y, z.y2 + off.Y
	end
	return zones
end

Ops.ui_layout = function(args)
	local lp = Players.LocalPlayer
	local root
	if PLAY_ROLE == "client" then
		root = lp and lp:FindFirstChildOfClass("PlayerGui")
		if not root then
			error("no PlayerGui yet", 0)
		end
	else
		root = StarterGui
	end
	local vp = workspace.CurrentCamera.ViewportSize
	local inset = GuiService:GetGuiInset()
	local origin, screen = screenFrame()
	-- where the safe area (camera viewport) starts on the screen: below a notch, beside a home bar
	local safe = -inset - origin
	local touch = args.assume_touch == true or UserInputService.TouchEnabled
	local zones = coreZones(vp, touch, safe)
	local elements, overlaps, offscreen, unsafe = {}, {}, {}, {}
	local limit = math.clamp(tonumber(args.limit) or 150, 1, 1000)
	for _, sg in ipairs(root:GetChildren()) do
		if not sg:IsA("ScreenGui") or not sg.Enabled or sg.Name == "RobloxStudioBridgeMarker" or sg.Name == "RobloxStudioBridgeProbe" then
			continue
		end
		for _, o in ipairs(sg:GetDescendants()) do
			if not o:IsA("GuiObject") or not visibleChain(o, sg) or not drawsSomething(o) then
				continue
			end
			local p, s = o.AbsolutePosition - origin, o.AbsoluteSize
			if s.X < 1 or s.Y < 1 then
				continue
			end
			local x1, y1, x2, y2 = p.X, p.Y, p.X + s.X, p.Y + s.Y
			local path = o:GetFullName()
			local rect = { math.round(x1), math.round(y1), math.round(s.X), math.round(s.Y) }
			if #elements < limit then
				local e = { path = path, class = o.ClassName, rect = rect }
				if (o:IsA("TextLabel") or o:IsA("TextButton")) and o.Text ~= "" then
					e.text = string.sub(o.Text, 1, 60)
				end
				table.insert(elements, e)
			end
			if x1 < -1 or y1 < -1 or x2 > screen.X + 1 or y2 > screen.Y + 1 then
				if #offscreen < 50 then
					table.insert(offscreen, { path = path, rect = rect })
				end
			elseif x1 < safe.X - 1 or y1 < safe.Y - 1 or x2 > safe.X + vp.X + 1 or y2 > safe.Y + vp.Y + 1 then
				-- on screen, but under a notch / rounded corner / home bar
				if #unsafe < 50 then
					table.insert(unsafe, { path = path, rect = rect })
				end
			end
			for _, z in ipairs(zones) do
				local ix = math.min(x2, z.x2) - math.max(x1, z.x1)
				local iy = math.min(y2, z.y2) - math.max(y1, z.y1)
				if ix > 1 and iy > 1 and #overlaps < 300 then
					table.insert(overlaps, {
						path = path,
						class = o.ClassName,
						rect = rect,
						zone = z.name,
						overlap_px = { math.round(ix), math.round(iy) },
						-- backgrounds / dim overlays that cover most of the screen
						full_screen = s.X * s.Y >= screen.X * screen.Y * 0.6 or nil,
						button = o:IsA("GuiButton") or nil,
					})
				end
			end
		end
	end
	for _, z in ipairs(zones) do
		z.x1, z.y1, z.x2, z.y2 = math.round(z.x1), math.round(z.y1), math.round(z.x2), math.round(z.y2)
	end
	return {
		coordinates = "screen pixels, (0,0) = top-left of the whole device screen; rect = [x, y, width, height]",
		screen = { math.round(screen.X), math.round(screen.Y) },
		safe_area = { math.round(safe.X), math.round(safe.Y), math.round(vp.X), math.round(vp.Y) },
		gui_inset = { math.round(inset.X), math.round(inset.Y) },
		touch = touch,
		gamepad = UserInputService.GamepadEnabled,
		orientation = PLAY_ROLE == "client" and Players.LocalPlayer and tostring(Players.LocalPlayer.PlayerGui.CurrentScreenOrientation.Name) or nil,
		roblox_zones = zones,
		overlaps = overlaps,
		offscreen = offscreen,
		outside_safe_area = unsafe,
		elements = elements,
	}
end

-- Finds a button (or any GuiObject) by path or by its text, for clicking. x/y = its centre in screen pixels.
Ops.gui_target = function(args)
	local obj
	if args.path then
		obj = resolvePath(args.path)
	elseif args.text then
		local want = string.lower(tostring(args.text))
		local lp = Players.LocalPlayer
		local root = PLAY_ROLE == "client" and lp and lp:FindFirstChildOfClass("PlayerGui") or StarterGui
		local best
		for _, o in ipairs(root:GetDescendants()) do
			if o:IsA("GuiObject") and visibleChain(o, root) then
				local text = (o:IsA("TextButton") or o:IsA("TextLabel")) and string.lower(o.Text) or ""
				local name = string.lower(o.Name)
				if text == want or name == want or string.find(text, want, 1, true) or string.find(name, want, 1, true) then
					-- prefer buttons, then exact matches
					local score = (o:IsA("GuiButton") and 2 or 0) + ((text == want or name == want) and 1 or 0)
					if not best or score > best[2] then
						best = { o, score }
					end
				end
			end
		end
		obj = best and best[1]
		-- a label inside a button: click the button
		if obj and not obj:IsA("GuiButton") then
			local b = obj:FindFirstAncestorWhichIsA("GuiButton")
			if b then
				obj = b
			end
		end
	end
	if not obj or not obj:IsA("GuiObject") then
		error("no visible UI element matches " .. tostring(args.path or args.text), 0)
	end
	local sg = obj:FindFirstAncestorWhichIsA("ScreenGui")
	local origin, screen = screenFrame()
	local pos, size = obj.AbsolutePosition, obj.AbsoluteSize
	local point = pos + size / 2
	-- What a tap at a point really hits: the topmost button / Active element there.
	local coveredBy, freeShare
	local pg = PLAY_ROLE == "client" and Players.LocalPlayer and Players.LocalPlayer:FindFirstChildOfClass("PlayerGui")
	local function hitAt(p)
		for _, o in ipairs(pg:GetGuiObjectsAtPosition(p.X, p.Y)) do
			if o:IsA("GuiButton") or o.Active then
				return o
			end
		end
		return nil
	end
	local function ours(o)
		return o == nil or o == obj or o:IsDescendantOf(obj)
	end
	local via, coveredWhere
	if pg and size.X >= 1 and size.Y >= 1 then
		-- An invisible button laid exactly over this one is its hit area (a common design): taps going there are fine.
		local overlay = {}
		local function isOverlay(o)
			if overlay[o] == nil then
				local fp, fs = o.AbsolutePosition, o.AbsoluteSize
				local ix = math.max(0, math.min(pos.X + size.X, fp.X + fs.X) - math.max(pos.X, fp.X))
				local iy = math.max(0, math.min(pos.Y + size.Y, fp.Y + fs.Y) - math.max(pos.Y, fp.Y))
				local inter = ix * iy
				local union = size.X * size.Y + fs.X * fs.Y - inter
				overlay[o] = union > 0 and inter / union >= 0.6
			end
			return overlay[o]
		end
		-- what a tap gets at 25 spots over the button
		local free, total, best, others, sumOff = 0, 0, nil, {}, Vector2.zero
		for gy = 1, 5 do
			for gx = 1, 5 do
				local p = pos + Vector2.new(size.X * (gx - 0.5) / 5, size.Y * (gy - 0.5) / 5)
				local hit = hitAt(p)
				total += 1
				if ours(hit) or isOverlay(hit) then
					free += 1
					if hit and not ours(hit) then
						via = via or hit:GetFullName()
					end
					if not best or (p - point).Magnitude < (best - point).Magnitude then
						best = p
					end
				else
					others[hit] = (others[hit] or 0) + 1
					sumOff += p - point
				end
			end
		end
		local worst, n = nil, 0
		for o, c in pairs(others) do
			if c > n then
				worst, n = o, c
			end
		end
		local blocked = total - free
		if worst and blocked >= 3 then
			coveredBy = worst:GetFullName()
			freeShare = round3(free / total)
			local off = sumOff / blocked
			local v = off.Y > size.Y * 0.15 and "bottom" or off.Y < -size.Y * 0.15 and "top" or ""
			local h = off.X > size.X * 0.15 and "right" or off.X < -size.X * 0.15 and "left" or ""
			coveredWhere = (v ~= "" and h ~= "") and (v .. "-" .. h) or (v .. h ~= "" and (v .. h) or "middle")
		end
		-- tap where it works, nearest the middle (unless asked for the exact middle)
		local centreHit = hitAt(point)
		if not (ours(centreHit) or isOverlay(centreHit)) and best and args.exact ~= true then
			point = best
		end
	end
	local at = point - origin
	return {
		path = obj:GetFullName(),
		class = obj.ClassName,
		visible = sg ~= nil and visibleChain(obj, sg),
		active = not obj:IsA("GuiButton") or obj.Active,
		x = round3(at.X),
		y = round3(at.Y),
		size = encodeValue(size),
		screen = encodeValue(screen),
		covered_by = coveredBy,
		covered_where = coveredWhere,
		free_share = freeShare,
		via = via,
	}
end

-- A full-screen block of one colour so the bridge can find exactly where the game view is inside Studio's window
-- (for cropped screenshots and clicks). Shown for a moment only.
Ops.viewport_marker = function(args)
	local name = "RobloxStudioBridgeMarker"
	local holder = guiHolder()
	if not holder then
		error("no screen to mark here", 0)
	end
	local old = holder:FindFirstChild(name)
	if old then
		old:Destroy()
	end
	if args.show then
		local c = typeof(args.color) == "table" and args.color or { 255, 0, 255 }
		local sg = Instance.new("ScreenGui")
		sg.Name = name
		sg.DisplayOrder = 2147483647
		sg.IgnoreGuiInset = true
		pcall(function()
			sg.ScreenInsets = Enum.ScreenInsets.None
		end)
		sg.ResetOnSpawn = false
		sg.Archivable = false
		local f = Instance.new("Frame")
		f.Size = UDim2.fromScale(1, 1)
		f.BorderSizePixel = 0
		f.BackgroundColor3 = Color3.fromRGB(c[1], c[2], c[3])
		f.ZIndex = 2147483647
		f.Parent = sg
		sg.Parent = holder
	end
	-- let Studio draw it (or draw without it) before the bridge takes its picture
	task.wait(0.05)
	RunService.Heartbeat:Wait()
	RunService.Heartbeat:Wait()
	task.wait(0.1)
	local _, screen = screenFrame()
	return {
		screen = encodeValue(screen),
		viewport = encodeValue(workspace.CurrentCamera.ViewportSize),
		gui_inset = encodeValue(GuiService:GetGuiInset()),
		touch = UserInputService.TouchEnabled,
		gamepad = UserInputService.GamepadEnabled,
	}
end

-- Screen orientation for this playtest's player (phones/tablets): portrait, landscape, or what the game sets.
Ops.set_orientation = function(args)
	if PLAY_ROLE ~= "client" then
		error("orientation is set on a playtest client", 0)
	end
	local pg = Players.LocalPlayer:FindFirstChildOfClass("PlayerGui")
	local want = string.lower(tostring(args.orientation or ""))
	local map = {
		portrait = Enum.ScreenOrientation.Portrait,
		landscape = Enum.ScreenOrientation.LandscapeSensor,
		landscape_left = Enum.ScreenOrientation.LandscapeLeft,
		landscape_right = Enum.ScreenOrientation.LandscapeRight,
		sensor = Enum.ScreenOrientation.Sensor,
		game = game:GetService("StarterGui").ScreenOrientation,
	}
	local value = map[want]
	if not value then
		error("orientation must be portrait, landscape, landscape_left, landscape_right, sensor or game", 0)
	end
	pg.ScreenOrientation = value
	local deadline = os.clock() + 2
	repeat
		RunService.Heartbeat:Wait()
	until os.clock() > deadline or (pg.CurrentScreenOrientation == value or value == Enum.ScreenOrientation.Sensor or value == Enum.ScreenOrientation.LandscapeSensor)
	task.wait(0.4)
	local vp = workspace.CurrentCamera.ViewportSize
	return { orientation = pg.CurrentScreenOrientation.Name, viewport = encodeValue(vp) }
end

local STAT_NAMES = { "FrameTime", "HeartbeatTime", "PhysicsStepTime", "RenderCPUFrameTime", "RenderGPUFrameTime", "SceneDrawcallCount", "SceneTriangleCount", "ShadowsDrawcallCount", "UI2DDrawcallCount", "InstanceCount", "PrimitivesCount", "MovingPrimitivesCount", "ContactsCount", "DataReceiveKbps", "DataSendKbps", "PhysicsReceiveKbps", "PhysicsSendKbps" }

local function profileSummary(json)
	local ok, data = pcall(function()
		return game:GetService("ScriptProfilerService"):DeserializeJSON(json)
	end)
	if not ok or typeof(data) ~= "table" then
		ok, data = pcall(HttpService.JSONDecode, HttpService, json)
	end
	if not ok or typeof(data) ~= "table" then
		return nil
	end
	local fns = {}
	for _, f in ipairs(typeof(data.Functions) == "table" and data.Functions or {}) do
		local total = tonumber(f.TotalDuration) or 0
		if total > 0 then
			table.insert(fns, { name = tostring(f.Name or "?"), source = tostring(f.Source or "?"), line = f.Line, ms = round3(total) })
		end
	end
	table.sort(fns, function(a, b)
		return a.ms > b.ms
	end)
	local top = {}
	for i = 1, math.min(15, #fns) do
		top[i] = fns[i]
	end
	local span = (tonumber(data.SessionEndTime) or 0) - (tonumber(data.SessionStartTime) or 0)
	return { functions = top, session_ms = span > 0 and round3(span) or nil }
end

Ops.perf_sample = function(args)
	local seconds = math.clamp(tonumber(args.seconds) or 5, 1, 30)
	local deltas = {}
	local signal = (PLAY_ROLE == "client") and RunService.RenderStepped or RunService.Heartbeat
	local conn = signal:Connect(function(dt)
		table.insert(deltas, dt)
	end)
	local profiler, profileJson, profileErr
	if args.profile then
		profiler = game:GetService("ScriptProfilerService")
		local ok, err = pcall(function()
			if PLAY_ROLE == "client" then
				profiler:ClientStart(Players.LocalPlayer, 1000)
			else
				profiler:ServerStart(1000)
			end
		end)
		if not ok then
			profileErr = tostring(err)
			profiler = nil
		end
	end
	local memStart = Stats:GetTotalMemoryUsageMb()
	task.wait(seconds)
	conn:Disconnect()
	if profiler then
		local got
		local c2 = profiler.OnNewData:Connect(function(_, json)
			got = json
		end)
		pcall(function()
			if PLAY_ROLE == "client" then
				profiler:ClientStop(Players.LocalPlayer)
				profiler:ClientRequestData(Players.LocalPlayer)
			else
				profiler:ServerStop()
				profiler:ServerRequestData()
			end
		end)
		local t0 = os.clock()
		while not got and os.clock() - t0 < 5 do
			task.wait(0.05)
		end
		c2:Disconnect()
		profileJson = got
		if not got then
			profileErr = "the script profiler sent no data"
		end
	end

	local n, sum, worst = #deltas, 0, 0
	local sorted = table.clone(deltas)
	table.sort(sorted)
	for _, d in ipairs(deltas) do
		sum += d
		worst = math.max(worst, d)
	end
	local frames = {
		count = n,
		fps = sum > 0 and round3(n / sum) or nil,
		avg_ms = n > 0 and round3(sum / n * 1000) or nil,
		p95_ms = n > 0 and round3(sorted[math.max(1, math.ceil(n * 0.95))] * 1000) or nil,
		worst_ms = round3(worst * 1000),
		over_33ms = 0,
	}
	for _, d in ipairs(deltas) do
		if d > 1 / 30 then
			frames.over_33ms += 1
		end
	end
	local stats = {}
	for _, name in ipairs(STAT_NAMES) do
		local ok, v = pcall(function()
			return (Stats :: any)[name]
		end)
		if ok and typeof(v) == "number" then
			stats[name] = round3(v)
		end
	end
	local memory = { total_mb = round3(Stats:GetTotalMemoryUsageMb()), grew_mb = round3(Stats:GetTotalMemoryUsageMb() - memStart), by_tag = {} }
	for _, tag in ipairs(Enum.DeveloperMemoryTag:GetEnumItems()) do
		local ok, mb = pcall(Stats.GetMemoryUsageMbForTag, Stats, tag)
		if ok and typeof(mb) == "number" and mb >= 0.5 then
			memory.by_tag[tag.Name] = round3(mb)
		end
	end
	local classes = {}
	local okD, all = pcall(workspace.GetDescendants, workspace)
	local parts, scripts = 0, 0
	for _, d in ipairs(okD and all or {}) do
		classes[d.ClassName] = (classes[d.ClassName] or 0) + 1
		if d:IsA("BasePart") then
			parts += 1
		end
	end
	for _, svc in ipairs(game:GetChildren()) do
		local okS, list = pcall(svc.GetDescendants, svc)
		for _, d in ipairs(okS and list or {}) do
			if d:IsA("BaseScript") and not d.Disabled then
				scripts += 1
			end
		end
	end
	local top = {}
	for cls, count in pairs(classes) do
		table.insert(top, { cls, count })
	end
	table.sort(top, function(a, b)
		return a[2] > b[2]
	end)
	local topClasses = {}
	for i = 1, math.min(10, #top) do
		topClasses[top[i][1]] = top[i][2]
	end
	return {
		role = PLAY_ROLE or "edit",
		seconds = seconds,
		frames = frames,
		stats = stats,
		memory = memory,
		workspace = { instances = okD and #all or nil, parts = parts, top_classes = topClasses },
		enabled_scripts = scripts,
		physics_fps = round3(workspace:GetRealPhysicsFPS()),
		profile = profileJson and profileSummary(profileJson) or nil,
		profile_error = profileErr,
	}
end

--------------------------------------------------------------------------------
-- Checkpoints: the whole place (or some models/scripts) saved to disk, restorable later
--------------------------------------------------------------------------------

local CHECKPOINT_CONTAINERS = { "Workspace", "Lighting", "MaterialService", "ReplicatedFirst", "ReplicatedStorage", "ServerScriptService", "ServerStorage", "StarterGui", "StarterPack", "StarterPlayer", "StarterPlayer.StarterPlayerScripts", "StarterPlayer.StarterCharacterScripts", "SoundService", "Teams" }
-- never removed or replaced: Studio's own objects and containers
local KEEP_CLASSES = { Terrain = true, Camera = true, StarterPlayerScripts = true, StarterCharacterScripts = true, Player = true }
local PROPERTY_SERVICES = { "Lighting", "Workspace", "StarterPlayer", "SoundService" }

local function eligibleChildren(container)
	local list = {}
	for _, child in ipairs(container:GetChildren()) do
		if child.Archivable and not KEEP_CLASSES[child.ClassName] then
			table.insert(list, child)
		end
	end
	return list
end

local function serializeList(list)
	if #list == 0 then
		return buffer.create(0)
	end
	return SerializationService:SerializeInstancesAsync(list)
end

local function exactEncode(v)
	local t = typeof(v)
	if t == "number" or t == "boolean" or t == "string" then
		return { t = t, v = v }
	elseif t == "Color3" then
		return { t = t, v = { v.R, v.G, v.B } }
	elseif t == "Vector3" then
		return { t = t, v = { v.X, v.Y, v.Z } }
	elseif t == "Vector2" then
		return { t = t, v = { v.X, v.Y } }
	elseif t == "EnumItem" then
		return { t = t, e = tostring(v.EnumType), v = v.Name }
	elseif t == "BrickColor" then
		return { t = t, v = v.Number }
	end
	return nil
end

local function exactDecode(e)
	if e.t == "number" or e.t == "boolean" or e.t == "string" then
		return e.v
	elseif e.t == "Color3" then
		return Color3.new(e.v[1], e.v[2], e.v[3])
	elseif e.t == "Vector3" then
		return Vector3.new(e.v[1], e.v[2], e.v[3])
	elseif e.t == "Vector2" then
		return Vector2.new(e.v[1], e.v[2])
	elseif e.t == "EnumItem" then
		return (Enum :: any)[e.e][e.v]
	elseif e.t == "BrickColor" then
		return BrickColor.new(e.v)
	end
	return nil
end

local function snapshotProperties(inst)
	local out = {}
	for _, name in ipairs(propertyNames(inst.ClassName)) do
		if name ~= "Name" and name ~= "Parent" and name ~= "ClassName" then
			local ok, value = pcall(function()
				return (inst :: any)[name]
			end)
			local e = ok and exactEncode(value)
			if e then
				out[name] = e
			end
		end
	end
	return out
end

local function restoreProperties(inst, props)
	local n = 0
	for name, e in pairs(props) do
		local ok = pcall(function()
			local v = exactDecode(e)
			if v ~= nil and (inst :: any)[name] ~= v then
				(inst :: any)[name] = v
				n += 1
			end
		end)
		local _ = ok
	end
	return n
end

local function terrainHasCells()
	local ok, n = pcall(function()
		return workspace.Terrain:CountCells()
	end)
	return ok and n > 0
end

Ops.checkpoint_save = function(args)
	local label = tostring(args.name or "checkpoint")
	local dir = placeKey() .. "/" .. os.date("!%Y%m%d-%H%M%S") .. "-" .. safeName(label, 40)
	local manifest = { version = 1, name = label, note = args.note, created = os.time(), place = game.Name, place_id = game.PlaceId, entries = {}, properties = {}, bytes = 0 }
	local started = os.clock()
	local function save(file, list)
		manifest.bytes += putFile("checkpoints", dir .. "/" .. file, serializeList(list))
	end
	local function names(list)
		local out = {}
		for _, inst in ipairs(list) do
			table.insert(out, inst.Name)
		end
		return out
	end
	if typeof(args.paths) == "table" and #args.paths > 0 then
		manifest.scope = "paths"
		for i, p in ipairs(args.paths) do
			local inst = resolvePath(p)
			if inst == game then
				error('to save the whole place, leave "paths" out', 0)
			end
			local isContainer = inst.Parent == game or KEEP_CLASSES[inst.ClassName]
			if isContainer then
				local kids = eligibleChildren(inst)
				local file = ("c%d.rbxm"):format(i)
				save(file, kids)
				table.insert(manifest.entries, { kind = "children", container = inst:GetFullName(), file = file, names = names(kids), count = #kids })
			else
				if not inst.Archivable then
					error(inst:GetFullName() .. " has Archivable off, so Studio cannot copy it", 0)
				end
				local file = ("i%d.rbxm"):format(i)
				save(file, { inst })
				table.insert(manifest.entries, { kind = "instance", path = inst:GetFullName(), parent = inst.Parent:GetFullName(), name = inst.Name, class = inst.ClassName, file = file })
			end
		end
	else
		manifest.scope = "place"
		for _, cpath in ipairs(CHECKPOINT_CONTAINERS) do
			local ok, container = pcall(resolvePath, cpath)
			if ok and container then
				local kids = eligibleChildren(container)
				local file = cpath .. ".rbxm"
				save(file, kids)
				table.insert(manifest.entries, { kind = "children", container = cpath, file = file, names = names(kids), count = #kids })
			end
			task.wait()
		end
		if terrainHasCells() then
			local t = workspace.Terrain
			local region = t:CopyRegion(t.MaxExtents)
			save("Terrain.rbxm", { region })
			local m = t.MaxExtents.Min
			manifest.terrain = { file = "Terrain.rbxm", corner = { m.X, m.Y, m.Z } }
			region:Destroy()
		else
			manifest.terrain = false
		end
		for _, svc in ipairs(PROPERTY_SERVICES) do
			manifest.properties[svc] = snapshotProperties(game:GetService(svc))
		end
	end
	manifest.seconds = round3(os.clock() - started)
	putJson("checkpoints", dir .. "/manifest.json", manifest)
	log(("Saved checkpoint \"%s\" (%.1f MB)"):format(label, manifest.bytes / 1048576))
	return { id = dir, name = label, scope = manifest.scope, bytes = manifest.bytes, entries = #manifest.entries, seconds = manifest.seconds }
end

local function splitPath(p)
	local segs = {}
	for s in string.gmatch(p, "[^%.]+") do
		table.insert(segs, s)
	end
	if segs[1] == "game" or segs[1] == "Game" then
		table.remove(segs, 1)
	end
	return segs
end

local function normPath(p)
	return table.concat(splitPath(p), ".")
end

-- The saved copy of `want` (a dot path) in a checkpoint, and the path of its parent.
local function findSaved(manifest, want, load)
	want = normPath(want)
	for _, e in ipairs(manifest.entries) do
		local base = e.kind == "children" and normPath(e.container) or normPath(e.path)
		if want == base and e.kind == "instance" then
			return load(e.file)[1], normPath(e.parent), e
		elseif want == base and e.kind == "children" then
			return nil, nil, e -- the whole container
		elseif string.sub(want, 1, #base + 1) == base .. "." then
			local rest = splitPath(string.sub(want, #base + 2))
			local cur
			if e.kind == "children" then
				for _, inst in ipairs(load(e.file)) do
					if inst.Name == rest[1] then
						cur = inst
						break
					end
				end
				table.remove(rest, 1)
			else
				cur = load(e.file)[1]
			end
			for _, seg in ipairs(rest) do
				cur = cur and cur:FindFirstChild(seg)
			end
			if cur then
				local segs = splitPath(want)
				table.remove(segs)
				return cur, table.concat(segs, "."), e
			end
		end
	end
	return nil
end

Ops.checkpoint_restore = function(args)
	local dir = tostring(args.id or "")
	if dir == "" then
		error("id is required", 0)
	end
	local manifest = getJson("checkpoints", dir .. "/manifest.json")
	local want = typeof(args.paths) == "table" and #args.paths > 0 and args.paths or nil
	local backup
	if args.backup ~= false then
		local scope = {}
		if want then
			for _, p in ipairs(want) do
				if pcall(resolvePath, p) then
					table.insert(scope, p)
				end
			end
		end
		if not want or #scope > 0 then
			backup = Ops.checkpoint_save({ name = "before restoring " .. tostring(manifest.name), paths = want and scope or nil }).id
		end
	end
	local loaded = {}
	local function load(file)
		if not loaded[file] then
			local buf = getFile("checkpoints", dir .. "/" .. file)
			loaded[file] = buffer.len(buf) > 0 and SerializationService:DeserializeInstancesAsync(buf) or {}
		end
		return loaded[file]
	end
	local function replaceChildren(container, file)
		for _, child in ipairs(eligibleChildren(container)) do
			pcall(child.Destroy, child)
		end
		local n = 0
		for _, inst in ipairs(load(file)) do
			inst.Parent = container
			n += 1
		end
		return n
	end
	local restored, missing = {}, {}
	withUndo("Roblox Studio Bridge: restore checkpoint " .. tostring(manifest.name), function()
		if want then
			for _, p in ipairs(want) do
				local inst, parentPath, entry = findSaved(manifest, p, load)
				if entry and not inst and entry.kind == "children" then
					local n = replaceChildren(resolvePath(entry.container), entry.file)
					table.insert(restored, ("%s (%d children)"):format(entry.container, n))
				elseif inst then
					local okCur, cur = pcall(resolvePath, p)
					if okCur and cur and cur ~= game and cur.Parent ~= game and not KEEP_CLASSES[cur.ClassName] then
						cur:Destroy()
					end
					inst.Parent = resolvePath(parentPath)
					table.insert(restored, inst:GetFullName())
				else
					table.insert(missing, p)
				end
			end
		else
			for _, e in ipairs(manifest.entries) do
				if e.kind == "children" then
					local ok, container = pcall(resolvePath, e.container)
					if ok and container then
						local n = replaceChildren(container, e.file)
						table.insert(restored, ("%s (%d)"):format(e.container, n))
					else
						table.insert(missing, e.container)
					end
				else
					local okCur, cur = pcall(resolvePath, e.path)
					if okCur and cur and cur ~= game then
						cur:Destroy()
					end
					load(e.file)[1].Parent = resolvePath(e.parent)
					table.insert(restored, e.path)
				end
				task.wait()
			end
			if manifest.terrain then
				local region = load(manifest.terrain.file)[1]
				local c = manifest.terrain.corner
				workspace.Terrain:Clear()
				workspace.Terrain:PasteRegion(region, Vector3int16.new(c[1], c[2], c[3]), true)
				table.insert(restored, "Terrain")
			elseif manifest.terrain == false and terrainHasCells() then
				workspace.Terrain:Clear()
				table.insert(restored, "Terrain (cleared, it was empty)")
			end
			for svc, props in pairs(manifest.properties or {}) do
				restoreProperties(game:GetService(svc), props)
			end
		end
	end)
	-- live meshes/images in the restored copy need their previews again
	task.spawn(restoreLiveAssets, false)
	log(("Restored checkpoint \"%s\""):format(tostring(manifest.name)))
	return { restored = restored, missing = missing, backup = backup, name = manifest.name }
end

--------------------------------------------------------------------------------
-- File sync: scripts from a folder on disk into Studio (and back)
--------------------------------------------------------------------------------

local FILE_ATTR = "RobloxStudioBridgeFile"
local ROOT_ATTR = "RobloxStudioBridgeSyncRoot" -- the folder on disk it was synced from
local SCRIPT_CLASS = { Script = true, LocalScript = true, ModuleScript = true }

local function editorSource(inst)
	local ok, s = pcall(ScriptEditorService.GetEditorSource, ScriptEditorService, inst)
	if ok and typeof(s) == "string" then
		return s
	end
	return inst.Source
end

-- Writes through the script editor, so a script that is open in a tab (or has a draft) gets the new text too
-- instead of Studio keeping its old copy.
local function setSource(inst, source)
	local ok = pcall(function()
		ScriptEditorService:UpdateSourceAsync(inst, function()
			return source
		end)
	end)
	if not ok or inst.Source ~= source then
		pcall(function()
			inst.Source = source
		end)
	end
end

Ops.sync_scripts = function(args)
	local items = typeof(args.items) == "table" and args.items or {}
	local dry = args.dry_run == true
	local r = { created = {}, updated = {}, unchanged = 0, converted = {}, folders = {}, deleted = {}, mismatched = {}, skipped = {} }
	local written = {}
	local function body()
		for _, it in ipairs(items) do
			local segs = it.path
			if typeof(segs) ~= "table" or #segs < 2 then
				table.insert(r.skipped, tostring(it.file) .. ": no Roblox path")
				continue
			end
			local okSvc, parent = pcall(game.GetService, game, segs[1])
			if not okSvc or not parent then
				table.insert(r.skipped, tostring(it.file) .. ": " .. tostring(segs[1]) .. " is not a Roblox service")
				continue
			end
			local blocked = false
			for i = 2, #segs - 1 do
				local nextInst = parent:FindFirstChild(segs[i])
				if not nextInst then
					if dry then
						table.insert(r.folders, parent:GetFullName() .. "." .. segs[i] .. " (would create)")
						blocked = true
						break
					end
					nextInst = Instance.new("Folder")
					nextInst.Name = segs[i]
					nextInst.Parent = parent
					table.insert(r.folders, nextInst:GetFullName())
				end
				parent = nextInst
			end
			if blocked then
				table.insert(r.created, table.concat(segs, ".") .. " (would create)")
				continue
			end
			local name = segs[#segs]
			local class = tostring(it.class or "ModuleScript")
			local existing = parent:FindFirstChild(name)
			if class == "Folder" then
				if not existing then
					if not dry then
						local f = Instance.new("Folder")
						f.Name = name
						f.Parent = parent
					end
					table.insert(r.folders, parent:GetFullName() .. "." .. name)
				end
				continue
			end
			if existing and existing.ClassName ~= class then
				if dry then
					table.insert(r.converted, existing:GetFullName() .. " " .. existing.ClassName .. " -> " .. class)
					continue
				end
				local fresh = Instance.new(class)
				fresh.Name = name
				for _, c in ipairs(existing:GetChildren()) do
					c.Parent = fresh
				end
				for k, v in pairs(existing:GetAttributes()) do
					fresh:SetAttribute(k, v)
				end
				fresh.Parent = parent
				table.insert(r.converted, fresh:GetFullName() .. " " .. existing.ClassName .. " -> " .. class)
				existing:Destroy()
				existing = fresh
				written[existing] = it.source
			end
			local source = tostring(it.source or "")
			if not existing then
				if dry then
					table.insert(r.created, parent:GetFullName() .. "." .. name .. " (would create)")
					continue
				end
				existing = Instance.new(class)
				existing.Name = name
				existing.Parent = parent
				table.insert(r.created, existing:GetFullName())
				written[existing] = source
			elseif editorSource(existing) == source and existing.Source == source then
				r.unchanged += 1
			elseif dry then
				table.insert(r.updated, existing:GetFullName() .. " (would update)")
			else
				table.insert(r.updated, existing:GetFullName())
				written[existing] = source
			end
			if not dry then
				if written[existing] then
					setSource(existing, source)
				end
				if it.file then
					existing:SetAttribute(FILE_ATTR, tostring(it.file))
					if args.sync_root then
						existing:SetAttribute(ROOT_ATTR, tostring(args.sync_root))
					end
				end
				if it.run_context and existing:IsA("Script") then
					pcall(function()
						existing.RunContext = (Enum.RunContext :: any)[it.run_context]
					end)
				end
			end
		end
		-- scripts synced from files (of this same folder) that are gone now
		local keep = {}
		for _, it in ipairs(items) do
			if it.file then
				keep[tostring(it.file)] = true
			end
		end
		for _, f in ipairs(typeof(args.keep_files) == "table" and args.keep_files or {}) do
			keep[tostring(f)] = true
		end
		for _, rootPath in ipairs(typeof(args.delete_missing) == "table" and args.delete_missing or {}) do
			local okRoot, rootInst = pcall(resolvePath, rootPath)
			if okRoot and rootInst then
				for _, d in ipairs(rootInst:GetDescendants()) do
					local f = d:GetAttribute(FILE_ATTR)
					local fromHere = not args.sync_root or d:GetAttribute(ROOT_ATTR) == tostring(args.sync_root)
					if typeof(f) == "string" and fromHere and not keep[f] and d.Parent then
						table.insert(r.deleted, d:GetFullName() .. (dry and " (would delete)" or ""))
						if not dry then
							d:Destroy()
						end
					end
				end
			end
		end
	end
	if dry then
		body()
	else
		withUndo("Roblox Studio Bridge: sync files into Studio", body)
	end
	-- check that Studio really holds the new text (editor and Source, which Play uses)
	for inst, source in pairs(written) do
		if inst.Parent then
			local ed, src = editorSource(inst), inst.Source
			if ed ~= source or src ~= source then
				table.insert(r.mismatched, ("%s: %s"):format(inst:GetFullName(), ed ~= source and "the script editor still shows other text (close its tab or commit its draft)" or "Source differs from the editor (a draft is open: commit it)"))
			end
		end
	end
	r.unchanged_count = r.unchanged
	return r
end

Ops.export_scripts = function(args)
	local out, total = {}, 0
	for _, rootPath in ipairs(typeof(args.roots) == "table" and args.roots or { "game" }) do
		local root = resolvePath(rootPath)
		local list = root == game and {} or { root }
		local okD, desc = pcall(root.GetDescendants, root)
		for _, d in ipairs(okD and desc or {}) do
			table.insert(list, d)
		end
		for _, d in ipairs(list) do
			if SCRIPT_CLASS[d.ClassName] then
				local src = editorSource(d)
				total += #src
				if total > 40 * 1024 * 1024 then
					error("more than 40 MB of scripts: pick smaller roots", 0)
				end
				local segs = splitPath(d:GetFullName())
				local hasScriptKids = false
				for _, c in ipairs(d:GetChildren()) do
					if SCRIPT_CLASS[c.ClassName] or c:IsA("Folder") then
						hasScriptKids = true
						break
					end
				end
				local rc
				if d:IsA("Script") then
					local ok, v = pcall(function()
						return d.RunContext.Name
					end)
					rc = ok and v or nil
				end
				table.insert(out, { path = segs, class = d.ClassName, source = src, file = d:GetAttribute(FILE_ATTR), sync_root = d:GetAttribute(ROOT_ATTR), has_children = hasScriptKids, run_context = rc })
			end
		end
	end
	return { scripts = out }
end

-- Everything the place check needs (bridge/place-check.js): scripts, settings the published game depends on,
-- unpublished bridge assets and animations.
local PLACE_SCRIPT_ROOTS = { "Workspace", "ReplicatedFirst", "ReplicatedStorage", "ServerScriptService", "ServerStorage", "StarterGui", "StarterPack", "StarterPlayer", "Lighting", "SoundService", "Teams", "TextChatService", "Chat" }
Ops.place_scan = function(args)
	local scripts, total = {}, 0
	for _, name in ipairs(PLACE_SCRIPT_ROOTS) do
		local okS, svc = pcall(function()
			return name == "Workspace" and workspace or game:FindService(name)
		end)
		if okS and svc then
			local okD, desc = pcall(svc.GetDescendants, svc)
			for _, d in ipairs(okD and desc or {}) do
				if SCRIPT_CLASS[d.ClassName] then
					local src = editorSource(d)
					total += #src
					if total > 40 * 1024 * 1024 then
						error("more than 40 MB of scripts", 0)
					end
					table.insert(scripts, { path = splitPath(d:GetFullName()), class = d.ClassName, source = src })
				end
			end
		end
	end
	local settings = {}
	pcall(function()
		settings.http_enabled = HttpService.HttpEnabled
	end)
	pcall(function()
		settings.loadstring_enabled = game:GetService("ServerScriptService").LoadStringEnabled
	end)
	pcall(function()
		settings.streaming_enabled = workspace.StreamingEnabled
	end)
	local temp = {}
	for _, d in ipairs(workspace:GetDescendants()) do
		if d:IsA("Animation") and d:GetAttribute(TEMP_ANIM_ATTR) then
			table.insert(temp, d:GetFullName())
		end
	end
	for _, name in ipairs({ "ReplicatedStorage", "ServerStorage" }) do
		local svc = game:FindService(name)
		if svc then
			for _, d in ipairs(svc:GetDescendants()) do
				if d:IsA("Animation") and d:GetAttribute(TEMP_ANIM_ATTR) then
					table.insert(temp, d:GetFullName())
				end
			end
		end
	end
	return {
		key = placeKey(),
		place = game.Name,
		place_id = game.PlaceId,
		game_id = game.GameId,
		place_version = game.PlaceVersion,
		session = SID,
		scripts = scripts,
		settings = settings,
		live = liveSummary(),
		temp_animations = temp,
	}
end

Ops.place_key = function()
	return { key = placeKey(), place = game.Name, place_id = game.PlaceId }
end

--------------------------------------------------------------------------------
-- Roblox UI as plain data (for Figma, and for comparing with a design)
--------------------------------------------------------------------------------

local function rgba(c, transparency)
	return { math.round(c.R * 255), math.round(c.G * 255), math.round(c.B * 255), round3(1 - (transparency or 0)) }
end

local function imagePixels(img)
	local size = img.Size
	if size.X * size.Y > 1024 * 1024 then
		return nil
	end
	local buf = img:ReadPixelsBuffer(Vector2.zero, size)
	return { width = size.X, height = size.Y, rgba_b64 = bufferToBase64(buf) }
end

Ops.export_ui = function(args)
	local root = resolvePath(args.path)
	local limit = math.clamp(tonumber(args.limit) or 1500, 1, 5000)
	local wantPixels = args.include_images ~= false
	local count, pixelsLeft = 0, 60
	local origin = Vector2.zero
	if root:IsA("GuiBase2d") then
		origin = root.AbsolutePosition
	end
	local function node(o)
		count += 1
		local n = { name = o.Name, class = o.ClassName, figma_id = o:GetAttribute("FigmaLayerId"), path = o:GetFullName() }
		if o:IsA("GuiBase2d") then
			local p, s = o.AbsolutePosition - origin, o.AbsoluteSize
			n.x, n.y, n.w, n.h = round3(p.X), round3(p.Y), round3(s.X), round3(s.Y)
		end
		if o:IsA("GuiObject") then
			n.visible = o.Visible
			n.rotation = round3(o.Rotation)
			n.z = o.ZIndex
			n.clips = o.ClipsDescendants
			n.bg = rgba(o.BackgroundColor3, o.BackgroundTransparency)
			if o:IsA("TextLabel") or o:IsA("TextButton") or o:IsA("TextBox") then
				local t = o :: any
				local okFace, face = pcall(function()
					return t.FontFace
				end)
				n.text = {
					value = t.Text,
					size = t.TextBounds.Y > 0 and t.TextScaled and math.round(t.TextBounds.Y) or t.TextSize,
					color = rgba(t.TextColor3, t.TextTransparency),
					family = okFace and string.match(tostring(face.Family), "([%w_]+)%.json$") or nil,
					weight = okFace and face.Weight.Name or nil,
					italic = okFace and face.Style == Enum.FontStyle.Italic or nil,
					x_align = t.TextXAlignment.Name,
					y_align = t.TextYAlignment.Name,
					wrapped = t.TextWrapped,
				}
			end
			if o:IsA("ImageLabel") or o:IsA("ImageButton") then
				local im = o :: any
				n.image = { id = im.Image ~= "" and im.Image or nil, tint = rgba(im.ImageColor3, im.ImageTransparency), scale_type = im.ScaleType.Name, cache = o:GetAttribute("RobloxStudioBridgeImageCache") }
				if wantPixels and pixelsLeft > 0 then
					local live = liveAssets[o]
					local ok, px = pcall(function()
						if live and live.image then
							return imagePixels(live.image)
						elseif im.Image ~= "" then
							local img = AssetService:CreateEditableImageAsync(Content.fromUri(im.Image))
							local out = imagePixels(img)
							img:Destroy()
							return out
						end
						return nil
					end)
					if ok and px then
						n.image.pixels = px
						pixelsLeft -= 1
					end
				end
			end
		end
		local corner = o:FindFirstChildOfClass("UICorner")
		if corner and n.w then
			n.radius = round3(corner.CornerRadius.Offset + corner.CornerRadius.Scale * math.min(n.w, n.h))
		end
		local stroke = o:FindFirstChildOfClass("UIStroke")
		if stroke and stroke.Enabled then
			n.stroke = { color = rgba(stroke.Color, stroke.Transparency), thickness = round3(stroke.Thickness) }
		end
		local grad = o:FindFirstChildOfClass("UIGradient")
		if grad and grad.Enabled then
			local stops = {}
			for _, k in ipairs(grad.Color.Keypoints) do
				table.insert(stops, { t = round3(k.Time), color = rgba(k.Value, 0) })
			end
			n.gradient = { rotation = round3(grad.Rotation), stops = stops }
		end
		local kids = {}
		for _, c in ipairs(o:GetChildren()) do
			if count >= limit then
				n.more = true
				break
			end
			if c:IsA("GuiObject") or c:IsA("LayerCollector") then
				table.insert(kids, node(c))
			end
		end
		if #kids > 0 then
			table.sort(kids, function(a, b)
				return (a.z or 0) < (b.z or 0)
			end)
			n.children = kids
		end
		return n
	end
	return { root = node(root), nodes = count, truncated = count >= limit }
end

--------------------------------------------------------------------------------
-- Ops triggered by the other apps' buttons
--------------------------------------------------------------------------------

Ops.send_selection_to = function(args)
	local target = args.to or "blender"
	local data = Ops.export_parts({})
	local ok, delivered = push(target, "import_parts", data)
	if not ok then
		error("could not reach the bridge: " .. tostring(delivered), 0)
	end
	log(("Sent %d part(s) to %s"):format(#data.parts, target))
	return { sent = #data.parts }
end

--------------------------------------------------------------------------------
-- Connection loop
--------------------------------------------------------------------------------

local state = { connected = false, online = false, generation = 0, peers = {}, inactive = false }
local renderStatus = function() end
local work = {}
local workSignal = Instance.new("BindableEvent")

local function runOp(msg)
	local handler = Ops[msg.op]
	local ok, result
	if not handler then
		ok, result = false, "unknown op: " .. tostring(msg.op)
	else
		ok, result = pcall(handler, typeof(msg.args) == "table" and msg.args or {}, msg)
	end
	if not ok then
		log(tostring(msg.op) .. " failed: " .. tostring(result), "error")
	end
	return ok, result
end

local function handleMessage(msg)
	local ok, result = runOp(msg)
	if msg.kind == "cmd" then
		local body = { id = msg.id, ok = ok }
		if ok then
			body.result = result
		else
			body.error = tostring(result)
		end
		local sent, err = request("POST", "/result", body)
		if not sent then
			request("POST", "/result", { id = msg.id, ok = false, error = "could not send result: " .. tostring(err) })
		end
	end
end

task.spawn(function()
	while true do
		if #work == 0 then
			workSignal.Event:Wait()
		end
		local msg = table.remove(work, 1)
		if msg then
			handleMessage(msg)
		end
	end
end)

-- The editor is "roblox". In a playtest: "roblox-server", and "roblox-client-<player>" for each player's client.
local CLIENT_NAME = "roblox"

local function clientInfo()
	local info = { app = "Roblox Studio", place = game.Name, plugin = VERSION }
	if PLAY_ROLE then
		info.role = PLAY_ROLE
		info.app = "Roblox Studio playtest " .. PLAY_ROLE
		local lp = Players.LocalPlayer
		if lp then
			info.player = lp.Name
		end
	end
	return info
end

local function sayHello()
	return request("POST", "/hello", {
		client = CLIENT_NAME,
		sid = SID,
		info = clientInfo(),
	})
end

local function refreshPeers(statusData)
	if typeof(statusData) == "table" and typeof(statusData.clients) == "table" then
		for _, name in ipairs({ "ai", "blender", "figma" }) do
			local c = statusData.clients[name]
			state.peers[name] = typeof(c) == "table" and c.online == true
		end
	end
	renderStatus()
end

local function connect()
	state.generation += 1
	local gen = state.generation
	state.connected = true
	renderStatus()
	task.spawn(function()
		local greeted = false
		local failures = 0
		while state.connected and state.generation == gen do
			if not greeted then
				local data, helloErr = sayHello()
				state.helloError = helloErr
				if data then
					greeted = true
					failures = 0
					state.lastError = nil
					if not state.online then
						state.online = true
						log("Connected to the Roblox Studio Bridge")
					end
					refreshPeers(data)
				end
			end
			local data, err
			if greeted then
				data, err = request("GET", "/poll?client=" .. CLIENT_NAME .. "&wait=20&sid=" .. SID)
			end
			if state.generation ~= gen then
				break
			end
			if data then
				state.inactive = data.inactive == true
				if data.hello == true then
					greeted = false -- the bridge restarted and wants us to introduce ourselves again
				end
				renderStatus()
				for _, msg in ipairs(data.messages or {}) do
					table.insert(work, msg)
				end
				if #work > 0 then
					workSignal:Fire()
				end
			else
				failures += 1
				greeted = false
				err = err or state.helloError
				if state.online then
					state.online = false
					log("Lost the bridge: " .. tostring(err), "error")
				elseif failures == 1 and err then
					log("Waiting for the bridge (it starts with Windows, or when your AI or Blender needs it)...")
				end
				-- say why in Output too (once per different reason), so it shows up without opening the panel
				if err and tostring(err) ~= state.lastError then
					state.lastError = tostring(err)
					warn("[Roblox Studio Bridge] can't reach the bridge at " .. config.url .. ": " .. tostring(err))
				end
				renderStatus()
				task.wait(math.min(2 + failures, 10))
			end
		end
	end)
	task.spawn(function()
		while state.connected and state.generation == gen do
			if state.online then
				local data = request("GET", "/status")
				if data then
					refreshPeers(data)
				end
			end
			task.wait(4)
		end
	end)
	-- Place check (bridge/place-check.js): when a place opens, and every 10 minutes when its scripts changed, the
	-- bridge compares it with earlier copies and with the project folder, and checks what the published game needs.
	-- Problems are shown here and in the Output window, so an old save is noticed before it is published.
	if not PLAY_ROLE then
		task.spawn(function()
			task.wait(8)
			local lastPrint, lastShown
			while state.connected and state.generation == gen do
				if state.online then
					local ok, scan = pcall(Ops.place_scan, {})
					if ok then
						local size = 0
						for _, sc in ipairs(scan.scripts) do
							size += #sc.source
						end
						local fp = ("%d:%d:%d:%d"):format(#scan.scripts, size, scan.place_version or 0, scan.place_id or 0)
						if fp ~= lastPrint then
							local data = request("POST", "/place/check", scan)
							if data and typeof(data.problems) == "table" then
								lastPrint = fp
								state.placeCheck = data
								if data.text ~= lastShown then
									lastShown = data.text
									for _, p in ipairs(data.problems) do
										if p.level == "error" then
											log("Place check: " .. tostring(p.text), "error")
										elseif p.level == "warn" then
											log("Place check: " .. tostring(p.text), "warn")
											warn("[Roblox Studio Bridge] Place check: " .. tostring(p.text))
										end
									end
								end
							end
						end
					end
					task.wait(600)
				else
					task.wait(5)
				end
			end
		end)
	end
end

local function disconnect()
	state.connected = false
	state.online = false
	state.generation += 1
	log("Disconnected")
	renderStatus()
end

--------------------------------------------------------------------------------
-- Play agent: in a playtest's server or client DataModel there is no panel, it just connects
--------------------------------------------------------------------------------

if PLAY_ROLE then
	local ReplicatedStorage = game:GetService("ReplicatedStorage")
	local RELAY = "RobloxStudioBridgeRelay"

	-- right away, before the game's scripts load the animations (no bridge needed for this)
	pcall(reregisterAnimations)

	-- live Blender meshes / Figma images are not part of the playtest's copy of the place: rebuild them here
	local rebuilding = false
	local function rebuildLive()
		if rebuilding then
			return
		end
		rebuilding = true
		local r = restoreLiveAssets(false)
		local nAnim, animFailed = reregisterAnimations()
		rebuilding = false
		if nAnim > 0 and PLAY_ROLE == "server" then
			print(("[Roblox Studio Bridge] %d Blender animation(s) ready for this playtest (not published yet: they will not play in the published game)"):format(nAnim))
		end
		for _, f in ipairs(animFailed) do
			warn("[Roblox Studio Bridge] animation not registered: " .. f)
		end
		if r.restored > 0 then
			print(("[Roblox Studio Bridge] rebuilt %d live mesh(es)/image(s) for this playtest (%s)"):format(r.restored, PLAY_ROLE))
		end
		for _, f in ipairs(r.failed) do
			warn("[Roblox Studio Bridge] could not rebuild " .. f)
		end
		local s = liveSummary()
		if s.total - s.cached > 0 and PLAY_ROLE == "server" then
			warn(("[Roblox Studio Bridge] %d live mesh(es)/image(s) have no cached copy and show as grey blocks / blank images in this playtest. Publish them (roblox_publish_assets) or import them again."):format(s.total - s.cached))
		end
	end
	-- ones that arrive later (streamed in, cloned by scripts, UI given to a player)
	local pendingRebuild = false
	local function later()
		if pendingRebuild then
			return
		end
		pendingRebuild = true
		task.delay(0.3, function()
			pendingRebuild = false
			rebuildLive()
		end)
	end
	CollectionService:GetInstanceAddedSignal(TAG_LIVE):Connect(later)
	CollectionService:GetInstanceAddedSignal(TEMP_ANIM_TAG):Connect(later)

	if PLAY_ROLE == "client" then
		task.spawn(function()
			local lp = Players.LocalPlayer
			while not lp do
				task.wait(0.1)
				lp = Players.LocalPlayer
			end
			local tag = string.lower(string.gsub(lp.Name, "[^%w_]", ""))
			CLIENT_NAME = "roblox-client-" .. string.sub(tag, 1, 40)
			-- A playtest client may not be allowed to make HTTP requests. Then the server's agent talks to the
			-- bridge for it and passes the work on through a RemoteFunction that exists only in this playtest.
			local direct, httpErr = request("GET", "/status")
			local relay = ReplicatedStorage:WaitForChild(RELAY, 30)
			if relay and relay:IsA("RemoteFunction") then
				relay.OnClientInvoke = function(kind, msg)
					if kind == "hello" then
						return { direct = direct ~= nil, name = CLIENT_NAME, info = clientInfo(), http_error = direct == nil and tostring(httpErr) or nil }
					elseif kind == "cmd" and typeof(msg) == "table" then
						local ok, result = runOp(msg)
						return { ok = ok, result = ok and result or nil, error = (not ok) and tostring(result) or nil }
					end
					return nil
				end
			end
			if direct then
				connect()
			elseif relay and relay:IsA("RemoteFunction") then
				-- cached live meshes/images come through the server too
				fileViaRelay = function(area, path, offset, length)
					local ok, r = pcall(relay.InvokeServer, relay, "file", area, path, offset, length)
					if ok and typeof(r) == "table" and not r.error then
						return r
					end
					return nil, ok and (typeof(r) == "table" and r.error or "the server did not answer") or tostring(r)
				end
			end
			rebuildLive()
		end)
	else
		CLIENT_NAME = "roblox-server"
		local relay = Instance.new("RemoteFunction")
		relay.Name = RELAY
		relay.Archivable = false
		-- Clients that may not use HTTP read cached live meshes/images through here (only that cache, nothing else).
		relay.OnServerInvoke = function(_player, kind, area, path, offset, length)
			if kind ~= "file" or area ~= "cache" or typeof(path) ~= "string" or not string.match(path, "^[%w%-_]+%.json$") then
				return { error = "not allowed" }
			end
			local data, err = request("GET", "/files/get?" .. query({ area = "cache", path = path, offset = math.max(0, tonumber(offset) or 0), length = math.clamp(tonumber(length) or RELAY_CHUNK, 1, RELAY_CHUNK) }))
			return data or { error = tostring(err) }
		end
		relay.Parent = ReplicatedStorage
		connect()
		local relays = {}
		local function relayFor(player)
			if relays[player] then
				return
			end
			relays[player] = true
			task.spawn(function()
				local okHello, hello = pcall(relay.InvokeClient, relay, player, "hello")
				if not okHello or typeof(hello) ~= "table" or hello.direct then
					return -- this client talks to the bridge itself
				end
				local name = tostring(hello.name)
				local sid = SID .. "-" .. tostring(player.UserId)
				local info = typeof(hello.info) == "table" and hello.info or {}
				info.relayed_by_server = true
				local function greet()
					return request("POST", "/hello", { client = name, sid = sid, info = info })
				end
				while player.Parent and state.connected do
					if greet() then
						while player.Parent and state.connected do
							local data = request("GET", "/poll?client=" .. name .. "&wait=20&sid=" .. sid)
							if not data then
								break
							end
							if data.hello then
								greet()
							end
							for _, msg in ipairs(data.messages or {}) do
								task.spawn(function()
									local okInv, r = pcall(relay.InvokeClient, relay, player, "cmd", msg)
									if msg.kind == "cmd" then
										local body = { id = msg.id, ok = okInv and typeof(r) == "table" and r.ok == true }
										if body.ok then
											body.result = r.result
										else
											body.error = okInv and (typeof(r) == "table" and r.error or "the client did not answer") or ("the client could not be reached: " .. tostring(r))
										end
										request("POST", "/result", body)
									end
								end)
							end
						end
					end
					task.wait(2)
				end
			end)
		end
		Players.PlayerAdded:Connect(relayFor)
		for _, p in ipairs(Players:GetPlayers()) do
			relayFor(p)
		end
		task.spawn(rebuildLive)
	end
	plugin.Unloading:Connect(function()
		state.connected = false
		state.generation += 1
	end)
	return
end

--------------------------------------------------------------------------------
-- Panel UI
--------------------------------------------------------------------------------

local toolbar = plugin:CreateToolbar("Roblox Studio Bridge")
local toggleButton = toolbar:CreateButton("Roblox Studio Bridge", "Open the Roblox Studio Bridge panel (Blender, Figma, AI)", "rbxasset://textures/ui/GuiImagePlaceholder.png", "Roblox Studio Bridge")
toggleButton.ClickableWhenViewportHidden = true

local widget = plugin:CreateDockWidgetPluginGui(
	"RobloxStudioBridgePanel",
	DockWidgetPluginGuiInfo.new(Enum.InitialDockState.Right, false, false, 300, 460, 260, 320)
)
widget.Title = "Roblox Studio Bridge"
widget.Name = "RobloxStudioBridge"
toggleButton.Click:Connect(function()
	widget.Enabled = not widget.Enabled
end)
widget:GetPropertyChangedSignal("Enabled"):Connect(function()
	toggleButton:SetActive(widget.Enabled)
end)

local theme = settings().Studio.Theme
local C = Enum.StudioStyleGuideColor
local themed = {}

local function make(className, props, parent)
	local inst = Instance.new(className)
	for k, v in pairs(props) do
		if k ~= "Theme" then
			inst[k] = v
		end
	end
	if props.Theme then
		table.insert(themed, { inst, props.Theme })
	end
	inst.Parent = parent
	return inst
end

local function applyTheme()
	for _, entry in ipairs(themed) do
		for prop, color in pairs(entry[2]) do
			entry[1][prop] = theme:GetColor(color)
		end
	end
end

local rootFrame = make("Frame", { Size = UDim2.fromScale(1, 1), BorderSizePixel = 0, Theme = { BackgroundColor3 = C.MainBackground } }, widget)
local content = make("Frame", { Size = UDim2.new(1, 0, 0, 0), AutomaticSize = Enum.AutomaticSize.Y, BackgroundTransparency = 1 }, rootFrame)
make("UIPadding", { PaddingTop = UDim.new(0, 10), PaddingLeft = UDim.new(0, 10), PaddingRight = UDim.new(0, 10), PaddingBottom = UDim.new(0, 6) }, content)
make("UIListLayout", { Padding = UDim.new(0, 6), SortOrder = Enum.SortOrder.LayoutOrder }, content)

local order = 0
local function nextOrder()
	order += 1
	return order
end

local function label(text, opts)
	opts = opts or {}
	return make("TextLabel", {
		Size = UDim2.new(1, 0, 0, opts.height or 18),
		BackgroundTransparency = 1,
		Text = text,
		TextXAlignment = Enum.TextXAlignment.Left,
		Font = opts.bold and Enum.Font.SourceSansBold or Enum.Font.SourceSans,
		TextSize = opts.size or 15,
		RichText = true,
		TextWrapped = true,
		LayoutOrder = nextOrder(),
		Theme = { TextColor3 = opts.dim and C.DimmedText or C.MainText },
	}, content)
end

local function button(text, onClick, primary)
	local b = make("TextButton", {
		Size = UDim2.new(1, 0, 0, 28),
		Text = text,
		Font = Enum.Font.SourceSansSemibold,
		TextSize = 15,
		AutoButtonColor = true,
		LayoutOrder = nextOrder(),
		Theme = primary and { BackgroundColor3 = C.DialogMainButton, TextColor3 = C.DialogMainButtonText }
			or { BackgroundColor3 = C.Button, TextColor3 = C.ButtonText },
	}, content)
	make("UICorner", { CornerRadius = UDim.new(0, 4) }, b)
	b.MouseButton1Click:Connect(function()
		task.spawn(function()
			local ok, err = pcall(onClick)
			if not ok then
				log(tostring(err), "error")
			end
		end)
	end)
	return b
end

local statusLabel = label("", { bold = true, size = 16, height = 20 })
local peersLabel = label("", { dim = true })
local connectButton = button("Connect", function()
	if state.connected then
		disconnect()
		config.autoConnect = false
	else
		config.autoConnect = true
		connect()
	end
	plugin:SetSetting("RobloxStudioBridge.AutoConnect", config.autoConnect)
end, true)

local function requireBridge()
	if not state.online then
		error("Not connected to the bridge yet. Start it (RobloxStudioBridge start), then press Connect.", 0)
	end
end

label("Blender", { bold = true, height = 22 })
button("Import Blender selection", function()
	requireBridge()
	local ok, delivered = push("blender", "send_selected_to", { to = "roblox" })
	if not ok then
		error(tostring(delivered), 0)
	end
	log(delivered and "Asked Blender for its selection..." or "Blender isn't connected; the request will run when it connects.")
end)
button("Send selection to Blender", function()
	requireBridge()
	local data = Ops.export_parts({})
	local ok, delivered = push("blender", "import_parts", data)
	if not ok then
		error(tostring(delivered), 0)
	end
	log(("Sent %d part(s) to Blender%s"):format(#data.parts, delivered and "" or " (queued until Blender connects)"))
end)

label("Figma", { bold = true, height = 22 })
local modeButton
button("Import Figma selection", function()
	requireBridge()
	local ok, delivered = push("figma", "send_selection_to", { to = "roblox", mode = config.uiMode })
	if not ok then
		error(tostring(delivered), 0)
	end
	log(delivered and "Asked Figma for its selection..." or "Figma isn't connected. Run the Roblox Studio Bridge plugin in Figma.")
end)
modeButton = button("", function()
	config.uiMode = (config.uiMode == "scale") and "offset" or "scale"
	plugin:SetSetting("RobloxStudioBridge.UiMode", config.uiMode)
	renderStatus()
end)

label("Assets", { bold = true, height = 22 })
button("Publish live meshes & images", function()
	local r = Ops.publish_assets()
	if r.note then
		log(r.note)
	end
	for _, f in ipairs(r.failed or {}) do
		log(f, "error")
	end
end)

local logFrame = make("ScrollingFrame", {
	Position = UDim2.fromOffset(10, 0),
	Size = UDim2.new(1, -20, 0, 100),
	BorderSizePixel = 0,
	ScrollBarThickness = 6,
	AutomaticCanvasSize = Enum.AutomaticSize.Y,
	CanvasSize = UDim2.new(),
	Theme = { BackgroundColor3 = C.InputFieldBackground, ScrollBarImageColor3 = C.ScrollBar },
}, rootFrame)
make("UIListLayout", { SortOrder = Enum.SortOrder.LayoutOrder }, logFrame)
make("UIPadding", { PaddingLeft = UDim.new(0, 6), PaddingRight = UDim.new(0, 6), PaddingTop = UDim.new(0, 4) }, logFrame)

local function layoutLog()
	local top = content.AbsoluteSize.Y + 4
	logFrame.Position = UDim2.fromOffset(10, top)
	logFrame.Size = UDim2.new(1, -20, 1, -(top + 10))
end
content:GetPropertyChangedSignal("AbsoluteSize"):Connect(layoutLog)
rootFrame:GetPropertyChangedSignal("AbsoluteSize"):Connect(layoutLog)

renderLog = function()
	for _, child in ipairs(logFrame:GetChildren()) do
		if child:IsA("TextLabel") then
			child:Destroy()
		end
	end
	for i, entry in ipairs(logLines) do
		make("TextLabel", {
			Size = UDim2.new(1, 0, 0, 0),
			AutomaticSize = Enum.AutomaticSize.Y,
			BackgroundTransparency = 1,
			Text = entry[1],
			TextWrapped = true,
			TextXAlignment = Enum.TextXAlignment.Left,
			Font = Enum.Font.Code,
			TextSize = 13,
			LayoutOrder = i,
			TextColor3 = entry[2] == "error" and Color3.fromRGB(235, 87, 87) or entry[2] == "warn" and Color3.fromRGB(232, 184, 74) or theme:GetColor(C.MainText),
		}, logFrame)
	end
	logFrame.CanvasPosition = Vector2.new(0, 1e6)
end

local function dot(on)
	return on and '<font color="#3ecf8e">●</font>' or '<font color="#8a8a8a">○</font>'
end

renderStatus = function()
	if not state.connected then
		statusLabel.Text = dot(false) .. " Not connected"
		connectButton.Text = "Connect"
	elseif not state.online then
		statusLabel.Text = '<font color="#e2b340">●</font> Looking for the bridge...'
		connectButton.Text = "Disconnect"
	elseif state.inactive then
		statusLabel.Text = '<font color="#e2b340">●</font> Another Studio window is linked'
		connectButton.Text = "Disconnect"
	else
		statusLabel.Text = dot(true) .. " Connected"
		connectButton.Text = "Disconnect"
	end
	peersLabel.Text = ("%s AI   %s Blender   %s Figma"):format(dot(state.peers.ai), dot(state.peers.blender), dot(state.peers.figma))
	modeButton.Text = "UI layout: " .. (config.uiMode == "scale" and "Scale (responsive)" or "Offset (exact pixels)")
end

applyTheme()
theme = settings().Studio.Theme
settings().Studio.ThemeChanged:Connect(function()
	theme = settings().Studio.Theme
	applyTheme()
	renderLog()
end)
renderStatus()
task.defer(layoutLog)

plugin.Unloading:Connect(function()
	state.connected = false
	state.generation += 1
	workSignal:Destroy()
end)

log("Roblox Studio Bridge " .. VERSION .. " loaded")
-- Blender animations that are not published yet have Studio-only ids that end with the session: make new ones
task.defer(function()
	local n = reregisterAnimations()
	if n > 0 then
		log(("%d Blender animation(s) ready in Studio (publish them with roblox_publish_assets for the published game)"):format(n))
	end
end)
if config.autoConnect then
	connect()
end

-- Live meshes/images from an earlier session (the place was closed and opened again) show as blocks: rebuild them
-- from the bridge's cache once the bridge answers.
task.spawn(function()
	for _ = 1, 30 do
		if state.online then
			break
		end
		task.wait(2)
	end
	if state.online and #CollectionService:GetTagged(TAG_LIVE) > 0 then
		local r = restoreLiveAssets(false)
		if r.restored > 0 then
			log(("Showing %d live mesh(es)/image(s) again from the bridge's cache"):format(r.restored))
		end
	end
end)
