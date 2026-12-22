@echo off
rem One-command local run: relay (serving the Flutter web app) + mock Pi extension.
rem Builds whatever is missing, then leaves both processes running in their own windows.
setlocal
cd /d "%~dp0.."

if not exist "relay\target\release\relay.exe" (
  echo [run-local] building relay...
  call e2e\scripts\cargo.cmd build --release --manifest-path relay\Cargo.toml || exit /b 1
)
if not exist "app\build\web\index.html" (
  echo [run-local] building flutter web...
  pushd app && flutter build web --no-tree-shake-icons && popd || exit /b 1
)

set PITETHER_WEB_DIR=%CD%\app\build\web
set PITETHER_RELAY_PORT=3100
set PITETHER_MESH_DB_PATH=%CD%\e2e\.tmp\mesh-local.db
if not exist "e2e\.tmp" mkdir "e2e\.tmp"
start "pitether-relay" /d relay\target\release relay.exe

set PITETHER_MOCK_PORT=3199
start "pitether-mock" cmd /c "cd /d %CD%\e2e && node_modules\.bin\tsx.cmd mock\index.ts"

echo.
echo [run-local] app:  http://127.0.0.1:3100
echo [run-local] mock: http://127.0.0.1:3199  (POST /scenario, GET /state)
echo [run-local] real extension: PI_TETHER_RELAY=http://127.0.0.1:3100
echo [run-local] close the two console windows (or taskkill pitether) to stop.
endlocal