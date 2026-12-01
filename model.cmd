@echo off
setlocal
chcp 65001 >nul
node "%~dp0scripts\model-run.mjs" %*
exit /b %ERRORLEVEL%
