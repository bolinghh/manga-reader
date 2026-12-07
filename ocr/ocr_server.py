"""Loopback-only RapidOCR service. Page images and OCR results stay in memory."""
import argparse
import base64
import io
import json
import os
import threading
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse
from tencent_bridge import BridgeError, forward_tencent
from ocr_layout import result_blocks
from ocr_models import manage_optional_pack, optional_packs_status
from ocr_preprocess import run_ocr_with_preprocessing
import ocr_providers

MODEL_DIR = Path(os.environ.get("MANGAREADER_OCR_MODELS", str(Path(__file__).resolve().parent / "models")))
BUNDLED_MODELS = Path(os.environ.get("MANGAREADER_OCR_BUNDLED_MODELS", str(MODEL_DIR)))
ENGINES = OrderedDict()
ENGINE_LOCK = threading.Lock()
MODEL_STATUS = {}
STATUS_LOCK = threading.Lock()
LANGUAGES = {"ja": "japan", "en": "en", "ko": "korean", "zh-Hans": "ch", "zh-Hant": "chinese_cht", "fr": "latin", "es": "latin", "de": "latin"}


def prepare_model(language):
    if language not in LANGUAGES:
        raise ValueError("Unsupported OCR language")
    name = LANGUAGES[language]
    with STATUS_LOCK:
        if MODEL_STATUS.get(name, {}).get("state") == "loading":
            return {"state": "loading"}
        MODEL_STATUS[name] = {"state": "loading", "stage": "下载或加载模型"}

    def prepare():
        try:
            with ENGINE_LOCK:
                get_engine(language)
            with STATUS_LOCK:
                MODEL_STATUS[name] = {"state": "ready", "stage": "模型已就绪"}
        except Exception:
            with STATUS_LOCK:
                MODEL_STATUS[name] = {"state": "error", "stage": "准备失败，请检查网络后重试"}
    threading.Thread(target=prepare, daemon=True).start()
    return {"state": "loading"}


def get_engine(language, execution_provider="auto"):
    from rapidocr import RapidOCR, LangRec, OCRVersion, ModelType
    name = LANGUAGES.get(language)
    if not name:
        raise ValueError("Unsupported OCR language")
    mode = execution_provider if execution_provider in ("auto", "gpu", "cpu") else "auto"
    gpu = None if mode == "cpu" else ocr_providers.gpu_provider_name()
    cache_key = (name, gpu or "cpu")
    if cache_key in ENGINES:
        ENGINES.move_to_end(cache_key)
        return ENGINES[cache_key]
    model_root = BUNDLED_MODELS if language in ("ja", "en", "zh-Hans") else MODEL_DIR
    params = {
        "Global.model_root_dir": str(model_root),
        "Global.text_score": 0.45,
        "Global.log_level": "warning",
        "Det.ocr_version": OCRVersion.PPOCRV5,
        "Det.model_type": ModelType.MOBILE,
        "Rec.ocr_version": OCRVersion.PPOCRV4 if name in ("japan", "chinese_cht") else OCRVersion.PPOCRV5,
        "Rec.model_type": ModelType.MOBILE,
        "Rec.lang_type": LangRec(name),
        "Cls.ocr_version": OCRVersion.PPOCRV4,
        "Cls.model_type": ModelType.MOBILE,
        "EngineConfig.onnxruntime.intra_op_num_threads": ocr_providers.recommended_intra_threads(),
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    }
    if gpu == "DmlExecutionProvider":
        params["EngineConfig.onnxruntime.use_dml"] = True
    elif gpu == "CUDAExecutionProvider":
        params["EngineConfig.onnxruntime.use_cuda"] = True
    try:
        engine = RapidOCR(params=params)
    except Exception:
        if gpu:
            params.pop("EngineConfig.onnxruntime.use_dml", None)
            params.pop("EngineConfig.onnxruntime.use_cuda", None)
            engine = RapidOCR(params=params)
        else:
            raise
    ENGINES[cache_key] = engine
    while len(ENGINES) > 3:
        ENGINES.popitem(last=False)
    return engine


class _RgbImage:
    """Zero-copy wrapper carrying decoded RGB ndarray while preserving PIL `.size` interface."""
    __slots__ = ("_rgb", "size", "width", "height")

    def __init__(self, rgb):
        self._rgb = rgb
        self.height, self.width = rgb.shape[:2]
        self.size = (self.width, self.height)

    def __array__(self, dtype=None, copy=None):
        return self._rgb if dtype is None else self._rgb.astype(dtype, copy=False)


def decode_image(value):
    import cv2
    import numpy as np
    if not isinstance(value, str) or not value.startswith(("data:image/jpeg;base64,", "data:image/png;base64,")):
        raise ValueError("Expected a local JPEG or PNG data URL")
    encoded = value.split(",", 1)[1]
    if len(encoded) > 18_000_000:
        raise ValueError("Image too large")
    raw = base64.b64decode(encoded, validate=True)
    arr = np.frombuffer(raw, dtype=np.uint8)
    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if bgr is None or bgr.ndim != 3 or bgr.shape[0] < 1 or bgr.shape[1] < 1:
        raise ValueError("Invalid image data")
    if bgr.shape[0] * bgr.shape[1] > 4_500_000:
        raise ValueError("Image dimensions exceed the OCR limit")
    return _RgbImage(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB))


def recognize(body):
    if body.get("language") not in LANGUAGES or body.get("readingDirection") not in ("ltr", "rtl"):
        raise ValueError("Invalid language or reading direction")
    detector = body.get("detector", "auto")
    inpainter = body.get("inpainter", "auto")
    execution_provider = body.get("executionProvider", "auto")
    if detector not in ("auto", "rapidocr", "ctd") or inpainter not in ("auto", "telea", "lama") or execution_provider not in ("auto", "gpu", "cpu"):
        raise ValueError("Invalid detector, inpainter, or executionProvider mode")
    image = decode_image(body.get("image"))
    rgb = image._rgb if isinstance(image, _RgbImage) else image
    with ENGINE_LOCK:
        result = run_ocr_with_preprocessing(get_engine(body["language"], execution_provider=execution_provider), rgb, detector=detector, execution_provider=execution_provider)
    with STATUS_LOCK:
        MODEL_STATUS[LANGUAGES[body["language"]]] = {"state": "ready", "stage": "模型已就绪"}
    return {"blocks": result_blocks(result, rgb, body["readingDirection"], body["language"], raw_mask=getattr(result, "raw_mask", None), inpainter=inpainter, execution_provider=execution_provider)}


def allowed_origin(origin):
    if not origin:
        return True
    if origin in ("tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"):
        return True
    parsed = urlparse(origin)
    return parsed.scheme in ("http", "https") and parsed.hostname in ("localhost", "127.0.0.1", "::1")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass  # Request paths and image data are never logged.

    def write_json(self, status, data):
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        origin = self.headers.get("Origin")
        if origin and allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_OPTIONS(self):
        self.write_json(200 if allowed_origin(self.headers.get("Origin")) else 403, {})

    def do_GET(self):
        if not allowed_origin(self.headers.get("Origin")):
            return self.write_json(403, {"error": "Origin not allowed"})
        if self.path != "/health":
            return self.write_json(404, {"error": "Unknown endpoint"})
        try:
            import rapidocr, onnxruntime, PIL  # noqa: F401
            with STATUS_LOCK:
                models = dict(MODEL_STATUS)
            available = ocr_providers.available_execution_providers()
            gpu = ocr_providers.gpu_provider_name(available)
            self.write_json(200, {
                "ok": True, "protocolVersion": 2, "typesettingGeometry": True,
                "panelSorting": True, "colorBubbles": True, "verticalTypesetting": True,
                "optionalEnhancements": True, "optionalPacks": optional_packs_status(),
                "availableProviders": available, "gpuAvailable": gpu is not None, "gpuProvider": gpu,
                "engine": f"RapidOCR 3.9.2 / ONNX Runtime ({gpu or 'CPU'})", "languages": list(LANGUAGES),
                "models": models, "translationRelay": True, "modelPreparation": True,
            })
        except ImportError:
            self.write_json(503, {"ok": False, "error": "Run setup-ocr.cmd first"})

    def do_POST(self):
        self.connection.settimeout(20)
        if not allowed_origin(self.headers.get("Origin")):
            return self.write_json(403, {"error": "Origin not allowed"})
        if self.path not in ("/ocr", "/translate/tencent", "/models/prepare"):
            return self.write_json(404, {"error": "Unknown endpoint"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= (80_000 if self.path == "/translate/tencent" else 20_000_000):
                raise ValueError("Invalid request size")
            raw_body = self.rfile.read(length)
            # Allow up to 120s for CPU inference (e.g. CTD + multi-ROI LaMa) after body upload completes.
            self.connection.settimeout(120)
            body = json.loads(raw_body)
            if not isinstance(body, dict):
                raise ValueError("Expected JSON object")
            response_data = (
                forward_tencent(body) if self.path == "/translate/tencent"
                else (manage_optional_pack(body.get("pack"), body.get("action", "download")) if "pack" in body else prepare_model(body.get("language"))) if self.path == "/models/prepare"
                else recognize(body)
            )
            self.write_json(200, response_data)
        except BridgeError as error:
            self.write_json(400 if error.code == "invalid_request" else 502, {"bridgeError": error.code})
        except (ValueError, TypeError, OSError):
            self.write_json(400, {"error": "Invalid image or OCR request; select a smaller region"})
        except Exception:
            self.write_json(503, {"error": "OCR model unavailable; run setup or check model download connection"})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8876)
    parser.add_argument("--setup", help="Preload comma-separated language models, e.g. ja,en,zh-Hans")
    args = parser.parse_args()
    if args.setup:
        for language in args.setup.split(","):
            print(f"Preparing local OCR: {language}", flush=True)
            with ENGINE_LOCK:
                get_engine(language)
        print("Local OCR models ready.", flush=True)
        return
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    print(f"Local OCR: http://127.0.0.1:{args.port} (CPU, images stay on this computer)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
