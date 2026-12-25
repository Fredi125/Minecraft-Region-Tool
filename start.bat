@echo off
title MC Region Tool
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo.
    echo   MC Region Tool needs Node.js, which is free.
    echo   Get it from https://nodejs.org, install it, then start this file again.
    echo.
    pause
    exit /b 1
)

node server.js %*
if errorlevel 1 pause
