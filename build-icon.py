"""Regenerate platform icons from public_root/favicon.svg via Tauri CLI."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CMD = "npx.cmd" if sys.platform == "win32" else "npx"
subprocess.run([CMD, "tauri", "icon", "public_root/favicon.svg"], cwd=ROOT, check=True)
