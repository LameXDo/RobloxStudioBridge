@echo off
rem Roblox Studio Bridge control: run "RobloxStudioBridge help" for the commands.
set "RSB_NODE=node"
if exist "%~dp0runtime\node\node.exe" set "RSB_NODE=%~dp0runtime\node\node.exe"
"%RSB_NODE%" "%~dp0bridge\cli.js" %*
