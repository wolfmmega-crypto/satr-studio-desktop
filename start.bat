@echo off
setlocal
chcp 65001 >nul
title Satr Studio
cd /d "%~dp0"

REM ---- locate Python ----
set "PY="
where py >nul 2>nul && set "PY=py -3"
if not defined PY ( where python >nul 2>nul && set "PY=python" )
if not defined PY (
  echo.
  echo  [X] Python 3.9+ is not installed.
  echo      Download it from https://www.python.org/downloads/  ^(tick "Add Python to PATH"^)
  echo.
  pause
  exit /b 1
)

REM ---- virtual environment + dependencies (first run only) ----
if not exist ".venv\Scripts\python.exe" (
  echo  [*] Creating virtual environment...
  %PY% -m venv .venv || goto :fail
)
if not exist ".venv\.deps_ok" (
  echo  [*] Installing dependencies...
  ".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q --upgrade pip
  ".venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q -r requirements.txt || goto :fail
  echo ok> ".venv\.deps_ok"
)

REM ---- run (opens the Satr Studio window) ----
".venv\Scripts\python.exe" run.py
pause
exit /b 0

:fail
echo.
echo  [X] Setup failed. Check your internet connection and try again.
pause
exit /b 1
