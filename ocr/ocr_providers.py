"""ONNX Runtime execution-provider detection, thread-safe session wrapper, and safe GPU-to-CPU fallback."""
import logging
import os
import threading

logger = logging.getLogger("mangareader.ocr")


class ManagedOrtSession:
    """Serializes ONNX Runtime inference and model unloading for GPU/DirectML safety."""

    def __init__(self, session, active_provider):
        self._lock = threading.RLock()
        self._session = session
        self.active_provider = active_provider

    def get_inputs(self):
        with self._lock:
            if self._session is None:
                raise RuntimeError("ONNX session has been unloaded")
            return self._session.get_inputs()

    def get_providers(self):
        with self._lock:
            if self._session is None:
                return []
            return self._session.get_providers()

    def run(self, output_names, input_feed):
        with self._lock:
            if self._session is None:
                raise RuntimeError("ONNX session has been unloaded")
            return self._session.run(output_names, input_feed)

    def unload(self):
        with self._lock:
            self._session = None


def recommended_intra_threads():
    return min(max(2, (os.cpu_count() or 4) // 2), 8)


def available_execution_providers():
    try:
        import onnxruntime as ort
        providers = list(ort.get_available_providers())
        return providers or ["CPUExecutionProvider"]
    except Exception:
        return ["CPUExecutionProvider"]


def gpu_provider_name(available=None):
    providers = available if available is not None else available_execution_providers()
    for candidate in ("DmlExecutionProvider", "CUDAExecutionProvider", "CoreMLExecutionProvider"):
        if candidate in providers:
            return candidate
    return None


def resolve_providers(mode="auto", available=None):
    if mode == "cpu":
        return ["CPUExecutionProvider"]
    gpu = gpu_provider_name(available)
    if gpu:
        return [gpu, "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]


def create_ort_session(model_path, mode="auto", intra_threads=None, inter_threads=1):
    import onnxruntime as ort

    threads = recommended_intra_threads() if intra_threads is None else intra_threads
    providers = resolve_providers(mode)
    primary = providers[0]

    def build(chosen):
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = inter_threads
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        if chosen[0] == "DmlExecutionProvider":
            # DirectML requires disabling memory pattern and parallel execution.
            opts.enable_mem_pattern = False
            opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        return ort.InferenceSession(model_path, sess_options=opts, providers=chosen)

    try:
        session = build(providers)
        active = session.get_providers()[0] if session.get_providers() else primary
        return ManagedOrtSession(session, active), active
    except Exception as exc:
        if providers != ["CPUExecutionProvider"]:
            logger.warning("Failed to initialize %s (%s); falling back to CPUExecutionProvider.", primary, exc)
            session = build(["CPUExecutionProvider"])
            return ManagedOrtSession(session, "CPUExecutionProvider"), "CPUExecutionProvider"
        raise


class PackSessionCache:
    """Thread-safe lazy loader and unload-hook owner for optional ONNX model packs."""

    def __init__(self, pack_name):
        self.pack_name = pack_name
        self._lock = threading.Lock()
        self._session = None
        self._path = None
        self._mode = None
        import ocr_models
        ocr_models.register_unload_callback(pack_name, self.unload)

    def unload(self):
        with self._lock:
            if self._session is not None and hasattr(self._session, "unload"):
                self._session.unload()
            self._session = None
            self._path = None
            self._mode = None

    def get(self, execution_provider="auto"):
        import ocr_models
        if not ocr_models.is_pack_installed(self.pack_name):
            return None
        target = str(ocr_models.pack_path(self.pack_name))
        mode = execution_provider if execution_provider in ("auto", "gpu", "cpu") else "auto"
        with self._lock:
            if self._session is not None and self._path == target and self._mode == mode:
                return self._session
            if not ocr_models.verify_pack_sha256(self.pack_name):
                return None
            self._session, _ = create_ort_session(target, mode=mode, inter_threads=1)
            self._path = target
            self._mode = mode
            return self._session
