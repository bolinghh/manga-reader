"""Optional Comic Text Detector (CTD) ONNX inference and local stroke mask refiner."""
from types import SimpleNamespace
import cv2
import numpy as np
import pyclipper
import ocr_providers

_CTD_CACHE = ocr_providers.PackSessionCache("ctd")
unload_ctd_session = _CTD_CACHE.unload
get_ctd_session = _CTD_CACHE.get


def letterbox_rgb(rgb, input_size=1024):
    """Resize RGB image keeping aspect ratio and bottom/right pad to square input_size."""
    h, w = rgb.shape[:2]
    r = min(input_size / max(1, h), input_size / max(1, w))
    new_w = max(1, int(round(w * r)))
    new_h = max(1, int(round(h * r)))
    dw = max(0, input_size - new_w)
    dh = max(0, input_size - new_h)
    resized = cv2.resize(rgb, (new_w, new_h), interpolation=cv2.INTER_LINEAR) if (w, h) != (new_w, new_h) else rgb
    padded = cv2.copyMakeBorder(resized, 0, dh, 0, dw, cv2.BORDER_CONSTANT, value=(0, 0, 0))
    blob = np.ascontiguousarray(padded.transpose(2, 0, 1)[None], dtype=np.float32) / 255.0
    return blob, dw, dh


def _get_mini_boxes(contour):
    bounding_box = cv2.minAreaRect(contour)
    points = sorted(list(cv2.boxPoints(bounding_box)), key=lambda x: x[0])
    if points[1][1] > points[0][1]:
        index_1, index_4 = 0, 1
    else:
        index_1, index_4 = 1, 0
    if points[3][1] > points[2][1]:
        index_2, index_3 = 2, 3
    else:
        index_2, index_3 = 3, 2
    box = np.asarray([points[index_1], points[index_2], points[index_3], points[index_4]], dtype=np.float32)
    return box, float(min(bounding_box[1]))


def _box_score_fast(prob_map, contour):
    h, w = prob_map.shape[:2]
    box = contour.reshape(-1, 2)
    xmin = int(np.clip(np.floor(box[:, 0].min()), 0, w - 1))
    xmax = int(np.clip(np.ceil(box[:, 0].max()), 0, w - 1))
    ymin = int(np.clip(np.floor(box[:, 1].min()), 0, h - 1))
    ymax = int(np.clip(np.ceil(box[:, 1].max()), 0, h - 1))
    mask = np.zeros((ymax - ymin + 1, xmax - xmin + 1), dtype=np.uint8)
    shifted = box.copy()
    shifted[:, 0] -= xmin
    shifted[:, 1] -= ymin
    cv2.fillPoly(mask, [np.round(shifted).astype(np.int32)], 1)
    return float(cv2.mean(prob_map[ymin:ymax + 1, xmin:xmax + 1].astype(np.float32), mask)[0])


def _unclip_polygon(points, unclip_ratio=1.5):
    pts = np.asarray(points, dtype=np.float32)
    area = float(cv2.contourArea(pts))
    length = float(cv2.arcLength(pts, True))
    if area <= 0 or length <= 0:
        return None
    distance = area * unclip_ratio / length
    offset = pyclipper.PyclipperOffset()
    offset.AddPath([(float(p[0]), float(p[1])) for p in points], pyclipper.JT_ROUND, pyclipper.ET_CLOSEDPOLYGON)
    expanded = offset.Execute(distance)
    if not expanded:
        return None
    return np.asarray(expanded[0], dtype=np.float32)


def boxes_from_prob_map(prob_map, dest_w, dest_h, thresh=0.3, box_thresh=0.6, unclip_ratio=1.5, max_candidates=1000):
    """Decode CTD DBNet probability map into rotated [4, 2] text boxes in original coordinates."""
    h, w = prob_map.shape[:2]
    if h < 2 or w < 2:
        return np.zeros((0, 4, 2), dtype=np.float32), np.zeros((0,), dtype=np.float32)
    bitmap = (prob_map > thresh).astype(np.uint8) * 255
    contours, _ = cv2.findContours(bitmap, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)

    boxes, scores = [], []
    for contour in contours[:max_candidates]:
        if contour.shape[0] < 3:
            continue
        pts_flat = contour.squeeze(1)
        if pts_flat.ndim != 2 or pts_flat.shape[0] < 3:
            continue
        points, sside = _get_mini_boxes(contour)
        if sside < 2.0:
            continue
        score = _box_score_fast(prob_map, pts_flat)
        if score < box_thresh:
            continue
        unclipped = _unclip_polygon(points, unclip_ratio=unclip_ratio)
        if unclipped is None or len(unclipped) < 3:
            continue
        box, sside2 = _get_mini_boxes(unclipped.reshape(-1, 1, 2))
        if sside2 < 2.0:
            continue
        box[:, 0] = np.clip(np.round(box[:, 0] / w * dest_w), 0.0, float(dest_w))
        box[:, 1] = np.clip(np.round(box[:, 1] / h * dest_h), 0.0, float(dest_h))
        boxes.append(box)
        scores.append(score)

    if not boxes:
        return np.zeros((0, 4, 2), dtype=np.float32), np.zeros((0,), dtype=np.float32)
    return np.asarray(boxes, dtype=np.float32), np.asarray(scores, dtype=np.float32)


def detect_ctd(rgb, session=None, input_size=1024, thresh=0.3, box_thresh=0.6, unclip_ratio=1.5):
    """Run Comic Text Detector ONNX on RGB image and return (boxes, scores, raw_mask)."""
    session = session or get_ctd_session()
    orig_h, orig_w = rgb.shape[:2]
    if session is None or orig_h < 2 or orig_w < 2:
        return np.zeros((0, 4, 2), dtype=np.float32), np.zeros((0,), dtype=np.float32), np.zeros((orig_h, orig_w), dtype=np.uint8)

    blob, dw, dh = letterbox_rgb(rgb, input_size=input_size)
    input_name = session.get_inputs()[0].name
    outputs = session.run(None, {input_name: blob})

    mask_tensor = None
    lines_tensor = None
    for out in outputs:
        if getattr(out, "ndim", 0) == 4 and out.shape[1] == 1:
            mask_tensor = out
        elif getattr(out, "ndim", 0) == 4 and out.shape[1] == 2:
            lines_tensor = out
    if mask_tensor is None or lines_tensor is None:
        raise ValueError("Unexpected CTD ONNX output shapes")

    mh, mw = mask_tensor.shape[2], mask_tensor.shape[3]
    end_mh = max(1, mh - int(round(dh * mh / max(1, input_size))))
    end_mw = max(1, mw - int(round(dw * mw / max(1, input_size))))
    mask_crop = np.squeeze(mask_tensor)[:end_mh, :end_mw]
    raw_mask_small = np.clip(np.round(np.clip(mask_crop, 0.0, 1.0) * 255.0), 0, 255).astype(np.uint8)
    raw_mask = cv2.resize(raw_mask_small, (orig_w, orig_h), interpolation=cv2.INTER_LINEAR)

    lh, lw = lines_tensor.shape[2], lines_tensor.shape[3]
    end_lh = max(1, lh - int(round(dh * lh / max(1, input_size))))
    end_lw = max(1, lw - int(round(dw * lw / max(1, input_size))))
    lines_crop = lines_tensor[:, :, :end_lh, :end_lw]
    boxes, scores = boxes_from_prob_map(
        lines_crop[0, 0], orig_w, orig_h,
        thresh=thresh, box_thresh=box_thresh, unclip_ratio=unclip_ratio,
    )
    return boxes, scores, raw_mask


def recognize_with_ctd(engine, rgb, session=None):
    """Detect text lines with CTD ONNX, then classify/recognize crops using RapidOCR's Rec stage."""
    boxes, _, raw_mask = detect_ctd(rgb, session=session)
    if not len(boxes):
        return SimpleNamespace(boxes=None, txts=[], scores=[]), raw_mask

    bgr = np.ascontiguousarray(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    candidate_boxes = []
    for box in boxes:
        bw = float(np.max(box[:, 0]) - np.min(box[:, 0]))
        bh = float(np.max(box[:, 1]) - np.min(box[:, 1]))
        if bw >= 2.0 and bh >= 2.0:
            candidate_boxes.append(box)
    if not candidate_boxes:
        return SimpleNamespace(boxes=None, txts=[], scores=[]), raw_mask

    valid_arr = np.asarray(candidate_boxes, dtype=np.float32)
    raw_crops = engine.crop_text_regions(bgr, valid_arr)
    crops, paired_boxes = [], []
    for crop, box in zip(raw_crops, candidate_boxes):
        if crop is not None and crop.size > 0 and min(crop.shape[:2]) >= 2:
            crops.append(crop)
            paired_boxes.append(box)
    if not crops:
        return SimpleNamespace(boxes=None, txts=[], scores=[]), raw_mask

    if getattr(engine, "use_cls", False) and getattr(engine, "text_cls", None) is not None:
        crops, _ = engine.cls_and_rotate(crops)
    rec_res = engine.recognize_txt(crops)

    txts = getattr(rec_res, "txts", None) or ()
    scores = getattr(rec_res, "scores", None) or ()
    text_score = float(getattr(engine, "text_score", 0.45))

    kept_boxes, kept_txts, kept_scores = [], [], []
    for box, txt, score in zip(paired_boxes, txts, scores):
        text = str(txt).strip()
        sc = float(score)
        if text and sc >= text_score:
            kept_boxes.append(box)
            kept_txts.append(text)
            kept_scores.append(sc)

    if not kept_boxes:
        return SimpleNamespace(boxes=None, txts=[], scores=[]), raw_mask
    return SimpleNamespace(
        boxes=np.asarray(kept_boxes, dtype=np.float32),
        txts=kept_txts,
        scores=kept_scores,
    ), raw_mask


def _get_topk_color(color_list, bins, k=3, color_var=10, bin_tol=0.001):
    idx = np.argsort(-bins)
    color_list, bins = color_list[idx], bins[idx]
    top_colors = [color_list[0]]
    tol = float(np.sum(bins)) * bin_tol
    for color, count in zip(color_list[1:], bins[1:]):
        if np.abs(np.asarray(top_colors) - color).min() > color_var:
            top_colors.append(color)
        if len(top_colors) >= k or count < tol:
            break
    return top_colors


def _minxor_thresh(threshed, mask, dilate=False):
    neg = 255 - threshed
    if dilate:
        kernel = np.ones((3, 3), dtype=np.uint8)
        neg = cv2.dilate(neg, kernel, iterations=1)
        threshed = cv2.dilate(threshed, kernel, iterations=1)
    neg_xor = int(cv2.bitwise_xor(neg, mask).sum())
    pos_xor = int(cv2.bitwise_xor(threshed, mask).sum())
    return (neg, neg_xor) if neg_xor < pos_xor else (threshed, pos_xor)


def _refine_ctd_roi(rgb_roi, pred_raw_roi, polys_roi, clip_roi=None):
    roi_h, roi_w = rgb_roi.shape[:2]
    poly_mask = np.zeros((roi_h, roi_w), dtype=np.uint8)
    for points in polys_roi:
        cv2.fillPoly(poly_mask, [np.asarray(points, dtype=np.int32)], 1)
    if clip_roi is not None:
        poly_mask = (poly_mask & (clip_roi > 0)).astype(np.uint8)
    if not np.any(poly_mask):
        return None

    poly_support = cv2.dilate(poly_mask, np.ones((9, 9), dtype=np.uint8))
    if clip_roi is not None:
        poly_support = (poly_support & (clip_roi > 0)).astype(np.uint8)
    pred_roi = pred_raw_roi * poly_support
    if not np.any(pred_roi > 30):
        return None

    gray = cv2.cvtColor(rgb_roi, cv2.COLOR_RGB2GRAY)
    eroded = cv2.erode(pred_roi, np.ones((3, 3), dtype=np.uint8), iterations=1)
    fg_samples = gray[eroded > 127]
    if not len(fg_samples):
        fg_samples = gray[pred_roi > 60]
    if not len(fg_samples):
        return None

    mask_list = []
    bins, edges = np.histogram(fg_samples, bins=64, range=(0, 256))
    if np.sum(bins) > 0:
        centers = (edges[:-1] + edges[1:]) * 0.5
        for color in _get_topk_color(centers, bins, k=3):
            c_top = int(min(255, round(color + 30)))
            c_bottom = int(max(0, c_top - 60))
            threshed = cv2.inRange(gray, c_bottom, c_top)
            threshed, xor_sum = _minxor_thresh(threshed, pred_roi, dilate=True)
            mask_list.append((threshed, xor_sum))

    best_otsu = None
    for ch in range(3):
        _, threshed = cv2.threshold(rgb_roi[..., ch], 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        threshed, xor_sum = _minxor_thresh(threshed, pred_roi, dilate=False)
        if best_otsu is None or xor_sum < best_otsu[1]:
            best_otsu = (threshed, xor_sum)
    if best_otsu is not None:
        mask_list.append(best_otsu)

    mask_list.sort(key=lambda item: item[1])
    pred_eroded = cv2.erode(pred_roi, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)), iterations=1)
    _, pred_bin = cv2.threshold(pred_eroded, 60, 255, cv2.THRESH_BINARY)

    mask_merged = np.zeros_like(pred_bin)
    pred_fg = pred_bin > 0
    for cand, _ in mask_list:
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(cand, 8)
        if num_labels <= 1:
            continue
        flat_labels = labels.ravel()
        unset = (mask_merged == 0).ravel()
        valid = unset & (flat_labels > 0)
        if not np.any(valid):
            continue
        v_labels = flat_labels[valid]
        v_pred = pred_fg.ravel()[valid]
        fg_hits = np.bincount(v_labels, weights=v_pred, minlength=num_labels)
        total_unset = np.bincount(v_labels, minlength=num_labels)
        areas = stats[:, cv2.CC_STAT_AREA]
        keep_ids = np.flatnonzero((areas >= 3) & (2.0 * fg_hits > total_unset))
        keep_ids = keep_ids[keep_ids > 0]
        if len(keep_ids):
            mask_merged[np.isin(labels, keep_ids)] = 255

    inv_num, inv_labels, inv_stats, _ = cv2.connectedComponentsWithStats(255 - mask_merged, 8)
    if inv_num > 1:
        sorted_areas = np.sort(inv_stats[:, cv2.CC_STAT_AREA])
        area_thresh = sorted_areas[-2] if len(sorted_areas) > 1 else sorted_areas[-1]
        flat_inv = inv_labels.ravel()
        unset = (mask_merged == 0).ravel()
        v_labels = flat_inv[unset]
        v_pred = pred_fg.ravel()[unset]
        fg_hits = np.bincount(v_labels, weights=v_pred, minlength=inv_num)
        total_unset = np.bincount(v_labels, minlength=inv_num)
        areas = inv_stats[:, cv2.CC_STAT_AREA]
        keep_ids = np.flatnonzero((areas < area_thresh) & (2.0 * fg_hits > total_unset))
        if len(keep_ids):
            mask_merged[np.isin(inv_labels, keep_ids)] = 255

    return ((mask_merged > 127) & (poly_support > 0)).astype(np.uint8)


def refine_ctd_mask(rgb, raw_mask, polygons, clip_mask=None):
    """Refine CTD segmentation raw_mask on tight clustered ROIs around polygons."""
    page_h, page_w = rgb.shape[:2]
    if raw_mask is None or raw_mask.shape[:2] != (page_h, page_w) or not polygons:
        return np.zeros((page_h, page_w), dtype=np.uint8)

    # Cluster nearby polygon bounding boxes so scattered boxes never force full-page ROI processing.
    clusters = []
    for points in polygons:
        pts = np.asarray(points, dtype=np.float32)
        if pts.ndim != 2 or pts.shape[0] < 3:
            continue
        x1 = max(0, int(np.floor(pts[:, 0].min())) - 24)
        y1 = max(0, int(np.floor(pts[:, 1].min())) - 24)
        x2 = min(page_w, int(np.ceil(pts[:, 0].max())) + 25)
        y2 = min(page_h, int(np.ceil(pts[:, 1].max())) + 25)
        if x2 <= x1 or y2 <= y1:
            continue
        merged = False
        for cluster in clusters:
            cx1, cy1, cx2, cy2, c_polys = cluster
            if x1 <= cx2 and x2 >= cx1 and y1 <= cy2 and y2 >= cy1:
                cluster[0] = min(cx1, x1)
                cluster[1] = min(cy1, y1)
                cluster[2] = max(cx2, x2)
                cluster[3] = max(cy2, y2)
                c_polys.append(pts)
                merged = True
                break
        if not merged:
            clusters.append([x1, y1, x2, y2, [pts]])

    full_mask = np.zeros((page_h, page_w), dtype=np.uint8)
    for rx1, ry1, rx2, ry2, c_polys in clusters:
        local_polys = [pts - np.array([rx1, ry1], dtype=np.float32) for pts in c_polys]
        clip_roi = clip_mask[ry1:ry2, rx1:rx2] if clip_mask is not None else None
        refined = _refine_ctd_roi(
            np.ascontiguousarray(rgb[ry1:ry2, rx1:rx2]),
            np.ascontiguousarray(raw_mask[ry1:ry2, rx1:rx2]),
            local_polys,
            clip_roi=clip_roi,
        )
        if refined is not None:
            full_mask[ry1:ry2, rx1:rx2] |= refined
    return full_mask
