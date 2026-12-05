"""ONNX Runtime execution-provider detection and safe GPU-to-CPU fallback."""
import logging

logger = logging.getLogger("mangareader.ocr")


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


def create_ort_session(model_path, mode="auto", intra_threads=2, inter_threads=1):
    import onnxruntime as ort

    providers = resolve_providers(mode)
    primary = providers[0]

    def build(chosen):
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = intra_threads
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
        return session, active
    except Exception as exc:
        if providers != ["CPUExecutionProvider"]:
            logger.warning("Failed to initialize %s (%s); falling back to CPUExecutionProvider.", primary, exc)
            session = build(["CPUExecutionProvider"])
            return session, "CPUExecutionProvider"
        raise
