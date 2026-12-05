"""Registry, status reporting, and verified downloader for optional ONNX enhancement packs."""
import gc
import hashlib
import os
import threading
from pathlib import Path
import requests


def get_optional_dir():
    override = os.environ.get("MANGAREADER_OCR_OPTIONAL_MODELS")
    if override:
        return Path(override)
    base = os.environ.get("MANGAREADER_OCR_MODELS", str(Path(__file__).resolve().parent / "models"))
    return Path(base) / "optional"


OPTIONAL_PACKS = {
    "ctd": {
        "id": "ctd",
        "name": "漫画文字检测器 (CTD)",
        "description": "提升竖排、手写体、拟声词及无边框文字的检测召回率，并提供像素级文字掩码。",
        "filename": "comictextdetector.pt.onnx",
        "bytes": 94_669_756,
        "sha256": "1a86ace74961413cbd650002e7bb4dcec4980ffa21b2f19b86933372071d718f",
        "urls": [
            "https://huggingface.co/dreMaz/mit_models/resolve/main/comictextdetector.pt.onnx",
            "https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.3/comictextdetector.pt.onnx",
            "https://hf-mirror.com/dreMaz/mit_models/resolve/main/comictextdetector.pt.onnx",
        ],
    },
    "lama": {
        "id": "lama",
        "name": "复杂背景修复模型 (LaMa)",
        "description": "仅对复杂网点或画面背景文字区域进行局部 AI 去字修复（512×512 CPU 推理）。",
        "filename": "lama_fp32.onnx",
        "bytes": 208_044_816,
        "sha256": "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6",
        "urls": [
            "https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
            "https://hf-mirror.com/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx",
        ],
    },
}

PACK_LOCK = threading.Lock()
PACK_STATUS = {}
_UNLOAD_CALLBACKS = {}


def register_unload_callback(pack_id, fn):
    with PACK_LOCK:
        _UNLOAD_CALLBACKS[pack_id] = fn


def pack_path(pack_id):
    if pack_id not in OPTIONAL_PACKS:
        raise ValueError(f"Unsupported optional pack: {pack_id}")
    return get_optional_dir() / OPTIONAL_PACKS[pack_id]["filename"]


def is_pack_installed(pack_id):
    if pack_id not in OPTIONAL_PACKS:
        raise ValueError(f"Unsupported optional pack: {pack_id}")
    path = pack_path(pack_id)
    try:
        return path.is_file() and path.stat().st_size == OPTIONAL_PACKS[pack_id]["bytes"]
    except OSError:
        return False


def verify_pack_sha256(pack_id):
    if pack_id not in OPTIONAL_PACKS:
        raise ValueError(f"Unsupported optional pack: {pack_id}")
    spec = OPTIONAL_PACKS[pack_id]
    path = pack_path(pack_id)
    try:
        if not path.is_file() or path.stat().st_size != spec["bytes"]:
            return False
        hasher = hashlib.sha256()
        with path.open("rb") as stream:
            while True:
                chunk = stream.read(1024 * 1024)
                if not chunk:
                    break
                hasher.update(chunk)
        return hasher.hexdigest() == spec["sha256"]
    except OSError:
        return False


def optional_packs_status():
    result = {}
    with PACK_LOCK:
        snapshot = {k: dict(v) for k, v in PACK_STATUS.items()}
    for pack_id, spec in OPTIONAL_PACKS.items():
        installed = is_pack_installed(pack_id)
        entry = snapshot.get(pack_id, {})
        state = entry.get("state")
        if installed:
            state = "ready"
            stage = entry.get("stage") if entry.get("state") == "ready" else "已安装"
            downloaded = spec["bytes"]
        elif state in ("downloading", "error"):
            stage = entry.get("stage", "下载中…" if state == "downloading" else "下载失败")
            downloaded = int(entry.get("downloadedBytes", 0))
        else:
            state = "not_installed"
            stage = "未安装"
            downloaded = 0
        result[pack_id] = {
            "id": spec["id"],
            "name": spec["name"],
            "description": spec["description"],
            "bytes": spec["bytes"],
            "installed": installed,
            "state": state,
            "stage": stage,
            "downloadedBytes": downloaded,
            "totalBytes": spec["bytes"],
        }
    return result


def download_pack(pack_id):
    if pack_id not in OPTIONAL_PACKS:
        raise ValueError(f"Unsupported optional pack: {pack_id}")
    spec = OPTIONAL_PACKS[pack_id]
    if is_pack_installed(pack_id):
        with PACK_LOCK:
            PACK_STATUS[pack_id] = {
                "state": "ready",
                "stage": "已安装",
                "downloadedBytes": spec["bytes"],
            }
        return {"state": "ready", "installed": True}

    with PACK_LOCK:
        current = PACK_STATUS.get(pack_id, {})
        if current.get("state") == "downloading":
            return {"state": "downloading", "installed": False}
        PACK_STATUS[pack_id] = {
            "state": "downloading",
            "stage": "正在连接下载源…",
            "downloadedBytes": 0,
        }

    def worker():
        dest = pack_path(pack_id)
        dest.parent.mkdir(parents=True, exist_ok=True)
        total = spec["bytes"]
        total_mb = total / (1024 * 1024)
        last_error = "下载失败，请检查网络连接后重试"

        for url in spec["urls"]:
            tmp = dest.with_name(f"{spec['filename']}.tmp.{os.getpid()}.{threading.get_ident()}")
            try:
                with requests.get(
                    url,
                    stream=True,
                    timeout=(15, 60),
                    allow_redirects=True,
                    headers={"User-Agent": "MangaReader-OCR/2"},
                ) as response:
                    response.raise_for_status()
                    hasher = hashlib.sha256()
                    written = 0
                    with tmp.open("wb") as handle:
                        for chunk in response.iter_content(chunk_size=256 * 1024):
                            if not chunk:
                                continue
                            written += len(chunk)
                            if written > total:
                                raise ValueError("Downloaded file exceeds expected size")
                            handle.write(chunk)
                            hasher.update(chunk)
                            pct = min(99, int(written * 100 / total))
                            done_mb = written / (1024 * 1024)
                            with PACK_LOCK:
                                PACK_STATUS[pack_id] = {
                                    "state": "downloading",
                                    "stage": f"下载中 {pct}% ({done_mb:.1f} / {total_mb:.1f} MB)",
                                    "downloadedBytes": written,
                                }
                if written != total or hasher.hexdigest() != spec["sha256"]:
                    raise ValueError("Model checksum or size mismatch")
                os.replace(tmp, dest)
                with PACK_LOCK:
                    PACK_STATUS[pack_id] = {
                        "state": "ready",
                        "stage": "已安装",
                        "downloadedBytes": total,
                    }
                return
            except Exception:
                last_error = "下载或校验失败，请检查网络或代理后重试"
                try:
                    if tmp.exists():
                        tmp.unlink()
                except OSError:
                    pass

        with PACK_LOCK:
            PACK_STATUS[pack_id] = {
                "state": "error",
                "stage": last_error,
                "downloadedBytes": 0,
            }

    threading.Thread(target=worker, daemon=True).start()
    return {"state": "downloading", "installed": False}


def delete_pack(pack_id):
    if pack_id not in OPTIONAL_PACKS:
        raise ValueError(f"Unsupported optional pack: {pack_id}")
    with PACK_LOCK:
        if PACK_STATUS.get(pack_id, {}).get("state") == "downloading":
            raise ValueError("Pack is currently downloading")
        unload_fn = _UNLOAD_CALLBACKS.get(pack_id)

    if unload_fn is not None:
        unload_fn()
    gc.collect()

    target = pack_path(pack_id)
    try:
        if target.exists():
            target.unlink()
    except OSError as exc:
        raise ValueError(f"Failed to remove model file: {exc}") from exc

    parent = target.parent
    if parent.is_dir():
        prefix = OPTIONAL_PACKS[pack_id]["filename"] + ".tmp."
        for entry in parent.iterdir():
            if entry.is_file() and entry.name.startswith(prefix):
                try:
                    entry.unlink()
                except OSError:
                    pass

    with PACK_LOCK:
        PACK_STATUS.pop(pack_id, None)
    return {"state": "not_installed", "installed": False}


def manage_optional_pack(pack_id, action="download"):
    if action == "download":
        return download_pack(pack_id)
    if action == "delete":
        return delete_pack(pack_id)
    raise ValueError(f"Unsupported pack action: {action}")
