@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\gcdwork-launcher.ps1" -Mode stop
if errorlevel 1 pause
