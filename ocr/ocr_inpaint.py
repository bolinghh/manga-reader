"""Optional local-ROI LaMa ONNX inpainting for textured bubbles and borderless manga text."""
import threading
import cv2
import numpy as np
import ocr_models
import ocr_providers

_LAMA_LOCK = threading.Lock()
_LAMA_SESSION = None
_LAMA_PATH = None
_LAMA_MODE = None


def unload_lama_session():
    global _LAMA_SESSION, _LAMA_PATH, _LAMA_MODE
    with _LAMA_LOCK:
        _LAMA_SESSION = None
        _LAMA_PATH = None
        _LAMA_MODE = None


ocr_models.register_unload_callback("lama", unload_lama_session)


def get_lama_session(execution_provider="auto"):
    global _LAMA_SESSION, _LAMA_PATH, _LAMA_MODE
    if not ocr_models.is_pack_installed("lama"):
        return None
    target = str(ocr_models.pack_path("lama"))
    mode = execution_provider if execution_provider in ("auto", "gpu", "cpu") else "auto"
    with _LAMA_LOCK:
        if _LAMA_SESSION is not None and _LAMA_PATH == target and _LAMA_MODE == mode:
            return _LAMA_SESSION
        if not ocr_models.verify_pack_sha256("lama"):
            return None
        _LAMA_SESSION, _ = ocr_providers.create_ort_session(target, mode=mode, intra_threads=2, inter_threads=1)
        _LAMA_PATH = target
        _LAMA_MODE = mode
        return _LAMA_SESSION


def _resolve_lama_inputs(session, img_in, msk_in):
    inputs = session.get_inputs()
    feed = {}
    for inp in inputs:
        name = inp.name
        shape = getattr(inp, "shape", None) or []
        lower = name.lower()
        if "mask" in lower or (len(shape) == 4 and shape[1] == 1):
            feed[name] = msk_in
        elif "image" in lower or "img" in lower or (len(shape) == 4 and shape[1] == 3):
            feed[name] = img_in
    if len(feed) != len(inputs) and len(inputs) >= 2:
        feed = {inputs[0].name: img_in, inputs[1].name: msk_in}
    return feed


def inpaint_roi_lama(rgb, mask, patch_bounds=None, session=None):
    """Run 512x512 LaMa ONNX on a square context ROI around mask; return RGB crop matching patch_bounds."""
    session = session or get_lama_session()
    if session is None:
        return None

    page_h, page_w = rgb.shape[:2]
    bin_mask = (mask > 0).astype(np.uint8)
    ys, xs = np.where(bin_mask > 0)
    if not len(xs):
        return None

    mx1, my1, mx2, my2 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
    if patch_bounds is not None:
        bx1, by1, bx2, by2 = patch_bounds
        ux1, uy1, ux2, uy2 = min(mx1, bx1), min(my1, by1), max(mx2, bx2), max(my2, by2)
    else:
        ux1, uy1, ux2, uy2 = mx1, my1, mx2, my2

    bw, bh = max(1, ux2 - ux1), max(1, uy2 - uy1)
    pad = max(48, int(max(bw, bh) * 0.50))
    side = min(max(page_w, page_h), max(bw + 2 * pad, bh + 2 * pad, 256))
    cx, cy = (ux1 + ux2) // 2, (uy1 + uy2) // 2

    wx1 = max(0, min(cx - side // 2, page_w - side))
    wy1 = max(0, min(cy - side // 2, page_h - side))
    wx2 = min(page_w, max(ux2, wx1 + side))
    wy2 = min(page_h, max(uy2, wy1 + side))
    wx1 = min(wx1, ux1)
    wy1 = min(wy1, uy1)

    crop_rgb = np.ascontiguousarray(rgb[wy1:wy2, wx1:wx2])
    crop_mask = np.ascontiguousarray(bin_mask[wy1:wy2, wx1:wx2])
    ch, cw = crop_rgb.shape[:2]
    sq = max(ch, cw)
    if ch != sq or cw != sq:
        sq_rgb = cv2.copyMakeBorder(crop_rgb, 0, sq - ch, 0, sq - cw, cv2.BORDER_REFLECT_101)
        sq_mask = cv2.copyMakeBorder(crop_mask, 0, sq - ch, 0, sq - cw, cv2.BORDER_CONSTANT, value=0)
    else:
        sq_rgb = crop_rgb
        sq_mask = crop_mask

    interp_img = cv2.INTER_AREA if sq > 512 else cv2.INTER_LINEAR
    resized_rgb = cv2.resize(sq_rgb, (512, 512), interpolation=interp_img)
    if sq > 512:
        resized_mask = (cv2.resize(sq_mask.astype(np.float32), (512, 512), interpolation=cv2.INTER_AREA) > 0.05).astype(np.float32)
    else:
        resized_mask = cv2.resize(sq_mask, (512, 512), interpolation=cv2.INTER_NEAREST).astype(np.float32)

    img_in = np.ascontiguousarray(resized_rgb.transpose(2, 0, 1)[None], dtype=np.float32) / 255.0
    msk_in = np.ascontiguousarray(resized_mask[None, None], dtype=np.float32)

    out = session.run(None, _resolve_lama_inputs(session, img_in, msk_in))[0]
    out_arr = np.asarray(out, dtype=np.float32)
    if out_arr.ndim == 4:
        out_arr = out_arr[0]
    if out_arr.shape[0] == 3 and out_arr.ndim == 3:
        out_hwc = out_arr.transpose(1, 2, 0)
    else:
        out_hwc = out_arr
    if float(np.max(out_hwc)) <= 1.5:
        out_hwc = out_hwc * 255.0
    out_u8 = np.clip(np.round(out_hwc), 0, 255).astype(np.uint8)

    restored_sq = cv2.resize(out_u8, (sq, sq), interpolation=cv2.INTER_LINEAR if sq > 512 else cv2.INTER_AREA)
    restored_crop = restored_sq[:ch, :cw].astype(np.float32)

    hard = crop_mask.astype(np.float32)
    soft = cv2.GaussianBlur(hard, (5, 5), 0)
    alpha = np.maximum(hard, soft)[..., None]
    composited = np.clip(np.round(restored_crop * alpha + crop_rgb.astype(np.float32) * (1.0 - alpha)), 0, 255).astype(np.uint8)

    if patch_bounds is not None:
        rx1, ry1, rx2, ry2 = patch_bounds
        return np.ascontiguousarray(composited[ry1 - wy1:ry2 - wy1, rx1 - wx1:rx2 - wx1])
    return composited
