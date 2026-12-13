"""兼容原有命令。所有图标改用同一份矢量母版和本地 Electron 生成。"""
from pathlib import Path
import shutil
import subprocess

subprocess.run([shutil.which("npm") or "npm", "run", "icons"], cwd=Path(__file__).resolve().parents[1], check=True)
