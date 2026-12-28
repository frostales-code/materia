"""Start the local workbench without changing global services or shell settings."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

ROOT = Path(__file__).resolve().parents[1]


def resolve_venv_python() -> Path:
    candidates = (
        [ROOT / ".venv/Scripts/python.exe", ROOT / ".venv/bin/python"]
        if os.name == "nt"
        else [ROOT / ".venv/bin/python", ROOT / ".venv/Scripts/python.exe"]
    )
    for candidate in candidates:
        if candidate.exists():
            return candidate
    return candidates[0]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--port", type=int, default=8767)
    parser.add_argument("--entry", choices=("poc", "workbench"), default="poc")
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        parser.error("port must be between 1024 and 65535")
    python = resolve_venv_python()
    if not python.exists() or not (ROOT / "client/dist/index.html").exists():
        hint = "请先创建 .venv 并构建前端（npm --prefix client run build）。" if os.name == "nt" else "首次使用请先执行 ./install.sh，完成本地依赖安装和前端构建。"
        print(hint, file=sys.stderr)
        return 1
    url = f"http://127.0.0.1:{args.port}"
    entry_url = f"{url}/#{args.entry}"
    try:
        with urllib.request.urlopen(url + "/api/state?workspace=local", timeout=1) as res:
            state = json.load(res)
            if "materials" in state and "capabilities" in state:
                print("材研已在运行：" + entry_url)
                if not args.no_browser:
                    webbrowser.open(entry_url)
                return 0
    except (OSError, ValueError):
        pass
    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    env.setdefault("MATERIAL_ALPHA_DATA_DIR", str(ROOT / ".data"))
    process = subprocess.Popen([str(python), "-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", str(args.port)], cwd=ROOT, env=env)
    try:
        for _ in range(40):
            if process.poll() is not None:
                return process.returncode
            try:
                with urllib.request.urlopen(url + "/api/state?workspace=local", timeout=0.5) as res:
                    if res.status == 200:
                        print("材研：" + entry_url + "\n关闭本终端或按 Ctrl+C 可停止服务。", flush=True)
                        if not args.no_browser:
                            webbrowser.open(entry_url)
                        break
            except OSError:
                time.sleep(0.25)
        return process.wait()
    except KeyboardInterrupt:
        process.terminate()
        return process.wait()


if __name__ == "__main__":
    raise SystemExit(main())
