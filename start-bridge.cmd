@echo off
rem Runs the Roblox Studio Bridge in this window (the MCP server and Blender also start it automatically).
title Roblox Studio Bridge
set "RSB_NODE=node"
if exist "%~dp0runtime\node\node.exe" set "RSB_NODE=%~dp0runtime\node\node.exe"
"%RSB_NODE%" "%~dp0bridge\bridge.js" --log "%~dp0bridge.log"
pause
