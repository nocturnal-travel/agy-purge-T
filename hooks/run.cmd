@echo off
rem agy-purge hook launcher (Windows)
rem Usage: hooks\run.cmd pre-invocation.mjs
rem Note: hooks.json normally embeds the resolved absolute node.exe path.
rem       This wrapper is a fallback for manual hooks.json or portable setups.
rem       Never invokes Antigravity.exe directly (avoids Windows security prompts).
setlocal EnableExtensions
set "HERE=%~dp0"
set "NAME=%~1"
if "%NAME%"=="" goto empty
set "TARGET=%HERE%%NAME%"
set "NODE_BIN="

if not defined AGY_PURGE_NODE goto check_path
for %%A in ("%AGY_PURGE_NODE%") do if /i "%%~nxA"=="Antigravity.exe" goto check_path
if exist "%AGY_PURGE_NODE%" set "NODE_BIN=%AGY_PURGE_NODE%"
if defined NODE_BIN goto run_node

:check_path
for /f "delims=" %%I in ('where node.exe 2^>nul') do (
  if not defined NODE_BIN set "NODE_BIN=%%I"
)
if defined NODE_BIN goto run_node

if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\node.exe" set "NODE_BIN=%NVM_SYMLINK%\node.exe"
if defined NODE_BIN goto run_node
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if defined NODE_BIN goto run_node
if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles(x86)%\nodejs\node.exe"
if defined NODE_BIN goto run_node
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if defined NODE_BIN goto run_node
if exist "C:\nvm4w\nodejs\node.exe" set "NODE_BIN=C:\nvm4w\nodejs\node.exe"
if defined NODE_BIN goto run_node
if defined VOLTA_HOME if exist "%VOLTA_HOME%\bin\node.exe" set "NODE_BIN=%VOLTA_HOME%\bin\node.exe"
if defined NODE_BIN goto run_node
if exist "%LOCALAPPDATA%\Volta\bin\node.exe" set "NODE_BIN=%LOCALAPPDATA%\Volta\bin\node.exe"
if defined NODE_BIN goto run_node
if exist "%USERPROFILE%\scoop\apps\nodejs\current\node.exe" set "NODE_BIN=%USERPROFILE%\scoop\apps\nodejs\current\node.exe"
if defined NODE_BIN goto run_node
if exist "%USERPROFILE%\scoop\apps\nodejs-lts\current\node.exe" set "NODE_BIN=%USERPROFILE%\scoop\apps\nodejs-lts\current\node.exe"
if defined NODE_BIN goto run_node
if exist "%USERPROFILE%\scoop\shims\node.exe" set "NODE_BIN=%USERPROFILE%\scoop\shims\node.exe"
if defined NODE_BIN goto run_node
if exist "%APPDATA%\fnm\aliases\default\node.exe" set "NODE_BIN=%APPDATA%\fnm\aliases\default\node.exe"
if defined NODE_BIN goto run_node
if exist "%LOCALAPPDATA%\mise\shims\node.exe" set "NODE_BIN=%LOCALAPPDATA%\mise\shims\node.exe"
if defined NODE_BIN goto run_node

if not "%AGY_PURGE_ALLOW_APP_NODE%"=="1" goto empty
if exist "%APPDATA%\Antigravity\bin\agy-node.cmd" set "NODE_BIN=%APPDATA%\Antigravity\bin\agy-node.cmd"
if defined NODE_BIN goto run_node
if exist "%LOCALAPPDATA%\Antigravity\bin\agy-node.cmd" set "NODE_BIN=%LOCALAPPDATA%\Antigravity\bin\agy-node.cmd"
if defined NODE_BIN goto run_node
if exist "%LOCALAPPDATA%\Programs\Antigravity\bin\agy-node.cmd" set "NODE_BIN=%LOCALAPPDATA%\Programs\Antigravity\bin\agy-node.cmd"
if defined NODE_BIN goto run_node

:empty
echo {}
exit /b 0

:run_node
call "%NODE_BIN%" "%TARGET%"
exit /b %ERRORLEVEL%
