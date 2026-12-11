@echo off
setlocal
where py.exe >nul 2>&1
if errorlevel 1 goto python
py.exe -3 -B "%~dp0mcp-admin.py" %*
goto finish

:python
python.exe -B "%~dp0mcp-admin.py" %*

:finish
set "gui_exit=%ERRORLEVEL%"
if not "%gui_exit%"=="0" pause
exit /b %gui_exit%
