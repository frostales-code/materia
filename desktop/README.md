# MATERIA · 材研 — Windows Tauri v2 Desktop App

Lightweight native Windows desktop wrapper built on **Tauri v2** + system **WebView2** (Evergreen Chromium).

## How It Works
- Launches a clean native `1440×900` Windows window instantaneously (`desktop/splash/index.html`).
- Spawns the local FastAPI engine (`server.app:app`) silently (`CREATE_NO_WINDOW`) on an OS-assigned loopback port `127.0.0.1:<port>` with isolated local persistence at `%LOCALAPPDATA%\MATERIA\data` (override via `MATERIA_DATA_DIR`).
- Binds the backend child process to a Windows **Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)** so closing the app guarantees zero orphaned Python processes.
- Unlocks full offline local capabilities out-of-the-box: **DXF/PDF/PNG/JPG floorplan import (`导入底图`)**, **CAD contour recognition**, **DXF export**, **SQLite persistence**, and **local RAG**.

## Build & Run (Windows)
1. Build the frontend once:
   ```powershell
   cd client
   npm ci
   npm run build
   ```
2. Build the native Tauri v2 release binary (`~6-9 MB` Rust shell):
   ```powershell
   cd desktop\src-tauri
   cargo build --release
   ```
3. Launch:
   ```powershell
   .\target\release\materia-desktop.exe
   ```

## Standalone Redistributable Sidecar Hook
Place a PyInstaller-packaged `materia-server.exe` next to `materia-desktop.exe` (accepting `--host` and `--port`) and the launcher automatically prefers it over a local Python virtual environment.
