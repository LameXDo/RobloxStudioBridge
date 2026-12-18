@echo off
rem Roblox Studio Bridge setup: double-click this file. It finds or installs Roblox Studio, Blender, Figma and Node.js,
rem installs the plugins, connects your AI tools (Claude Code, Codex, Cursor, ...) and runs the bridge in the background.
rem Safe to run again to update or repair. Options: --yes, --check, --skip studio,blender,figma,ai,autostart,path
setlocal
title Roblox Studio Bridge setup
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
set "RSB_CODE=%errorlevel%"
echo.
echo %* | findstr /i /c:"--no-pause" >nul || pause
exit /b %RSB_CODE%
