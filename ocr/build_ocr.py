"""Build the Windows x64, self-contained OCR directory used by the NSIS installer."""
import hashlib
import importlib.metadata as metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
PROJECT = ROOT.parent
OUT = PROJECT / "dist-desktop" / "ocr-runtime"
MODELS = ROOT / "models"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main():
    if sys.platform != "win32" or sys.maxsize < 2**32:
        raise SystemExit("OCR release packaging requires Windows x64 Python.")
    lock = ROOT / "requirements-build.lock"
    for line in lock.read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        name, version = line.split("==")
        if metadata.version(name) != version:
            raise SystemExit(f"Install the pinned OCR build dependencies: {lock}")
    model_manifest = json.loads((ROOT / "models-manifest.json").read_text())
    for item in model_manifest["files"]:
        path = MODELS / item["name"]
        if not path.exists() or digest(path) != item["sha256"]:
            raise SystemExit(f"Required model missing or mismatched: {path}. Run setup-ocr.cmd first.")
    environment = {**os.environ, "PYTHONHASHSEED": "0", "PYINSTALLER_CONFIG_DIR": str(PROJECT / ".qa" / "pyinstaller-cache")}
    subprocess.run([sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--distpath", str(OUT.parent),
                    "--workpath", str(PROJECT / "dist-desktop" / "ocr-build"), str(ROOT / "mangareader-ocr.spec")], cwd=ROOT, env=environment, check=True)
    # The entire onedir folder is shipped; never separate the executable from _internal.
    generated = OUT.parent / "mangareader-ocr"
    if OUT.exists():
        if OUT.resolve().parent != (PROJECT / "dist-desktop").resolve():
            raise SystemExit("Unsafe OCR output path")
        shutil.rmtree(OUT)
    shutil.copytree(generated, OUT)
    shutil.copytree(MODELS, OUT / "models", dirs_exist_ok=True, ignore=shutil.ignore_patterns("*.tmp", "optional"))
    shutil.copy2(ROOT / "models-manifest.json", OUT / "models" / "manifest.json")
    licenses = OUT / "licenses"
    licenses.mkdir(exist_ok=True)
    distributions = []
    for distribution in metadata.distributions():
        name = distribution.metadata["Name"]
        if name.lower() in ("pip", "setuptools"):
            continue
        distributions.append({"name": name, "version": distribution.version, "license": distribution.metadata.get("License-Expression") or distribution.metadata.get("License", "See bundled license files")})
        for item in distribution.files or []:
            if any(word in item.name.lower() for word in ("license", "copying", "notice")):
                source = Path(distribution.locate_file(item))
                if source.is_file():
                    target = licenses / name / str(item).replace("..", "_")
                    target.parent.mkdir(parents=True, exist_ok=True); shutil.copy2(source, target)
    (licenses / "dependencies.json").write_text(json.dumps(distributions, indent=2), encoding="utf-8")
    shutil.copy2(ROOT / "MODEL-LICENSE.txt", licenses / "MODEL-LICENSE.txt")
    files = [{"name": str(path.relative_to(OUT)).replace("\\", "/"), "sha256": digest(path)} for path in sorted(OUT.rglob("*")) if path.is_file()]
    source_hash = hashlib.sha256()
    inputs = ['ocr_server.py', 'ocr_layout.py', 'ocr_panels.py', 'ocr_preprocess.py', 'ocr_typesetting.py', 'ocr_models.py', 'ocr_providers.py', 'ocr_ctd.py', 'ocr_inpaint.py', 'tencent_bridge.py', 'requirements-build.lock', 'mangareader-ocr.spec', 'models-manifest.json', 'MODEL-LICENSE.txt', 'build_ocr.py']
    for name in inputs:
        source_hash.update(name.encode()+b'\0'); source_hash.update((ROOT / name).read_bytes())
    (OUT / "runtime-manifest.json").write_text(json.dumps({"protocolVersion": 2, "sourceFingerprint": source_hash.hexdigest(), "files": files}, indent=2), encoding="utf-8")
    print(f"Built {OUT}; {len(files)} verified files")


if __name__ == "__main__":
    main()
