local p = Instance.new("Part")
p.Name = "BridgeTestPart"
p.Size = Vector3.new(4, 2, 6)
p.Position = Vector3.new(0, 1, 12)
p.Color = Color3.fromRGB(255, 120, 0)
p.Anchored = true
p.Parent = workspace
print("made", p:GetFullName(), "size", p.Size)
warn("this is a warning")
return p, 42, { a = 1 }
