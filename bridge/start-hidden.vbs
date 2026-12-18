' Starts the Roblox Studio Bridge hub with no window. Used by the "Roblox Studio Bridge" entry in the Windows Startup folder.
' Argument 1 (optional): full path of node.exe. If the hub is already running, the new copy exits by itself.
Option Explicit
Dim fso, sh, here, root, node
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
node = "node"
If WScript.Arguments.Count > 0 Then
  If fso.FileExists(WScript.Arguments(0)) Then node = WScript.Arguments(0)
End If
sh.CurrentDirectory = root
sh.Run """" & node & """ """ & here & "\bridge.js"" --log """ & root & "\bridge.log""", 0, False
