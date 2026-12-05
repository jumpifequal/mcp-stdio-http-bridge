@echo off
setlocal
pushd "%~dp0" || exit /b 1

where node.exe >nul 2>&1
if errorlevel 1 goto missing_node
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 20 ? 0 : 1)"
if errorlevel 1 goto missing_node

where npm.cmd >nul 2>&1
if errorlevel 1 goto missing_node
call npm.cmd ls --depth=0 --silent >nul 2>&1
if not errorlevel 1 goto connect

echo Installing the bridge's OAuth dependencies...
call npm.cmd ci --ignore-scripts --no-fund --no-audit
if errorlevel 1 goto install_failed

:connect
node.exe "%~dp0mcp-stdio-http-bridge.mjs" login
set "bridge_exit=%ERRORLEVEL%"
goto finish

:missing_node
echo Node.js 20 or newer with npm is required. Install it and reopen this launcher.
set "bridge_exit=1"
goto finish

:install_failed
echo Could not install the OAuth dependencies. Check the npm output above.
set "bridge_exit=1"

:finish
popd
echo.
pause
exit /b %bridge_exit%
