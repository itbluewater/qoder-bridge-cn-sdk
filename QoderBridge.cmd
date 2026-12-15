@echo off
setlocal
chcp 65001 >nul
if not exist "%~dp0runtime\node.exe" (
  echo Missing runtime\node.exe. Extract the complete ZIP first.
  pause
  exit /b 1
)
"%~dp0runtime\node.exe" "%~dp0tool.cjs" %*
exit /b %errorlevel%
