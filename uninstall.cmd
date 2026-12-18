@echo off
rem Removes Roblox Studio Bridge from Roblox Studio, Figma, your AI tools and Windows startup (your files stay).
setlocal
title Remove Roblox Studio Bridge
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" --uninstall %*
set "RSB_CODE=%errorlevel%"
echo.
echo %* | findstr /i /c:"--no-pause" >nul || pause
exit /b %RSB_CODE%
