@echo off
where node >nul 2>&1
if %errorlevel% neq 0 goto :fallback_electron
node "%~dp0..\..\out\cli\cviCli.js" %*
exit /b %errorlevel%

:fallback_electron
if defined CVI_TOOLS_ELECTRON_EXE (
  setlocal
  set ELECTRON_RUN_AS_NODE=1
  "%CVI_TOOLS_ELECTRON_EXE%" "%~dp0..\..\out\cli\cviCli.js" %*
  exit /b %errorlevel%
)
echo [X] Node.js not found in PATH and CVI_TOOLS_ELECTRON_EXE is unset. >&2
exit /b 1
