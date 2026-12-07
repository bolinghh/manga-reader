"""Bubble contour extraction, stroke masking, color sampling, and local TELEA / LaMa inpaint geometry."""
import base64
import io
import math
import cv2
import numpy as np
from PIL import Image
import ocr_ctd
import ocr_inpaint


def _hex_color(rgb_arr):
    r, g, b = [int(np.clip(round(float(v)), 0, 255)) for v in rgb_arr[:3]]
    return f"#{r:02x}{g:02x}{b:02x}"


def _enlarge_bounds(x1, y1, x2, y2, img_w, img_h):
    w = max(1, x2 - x1)
    h = max(1, y2 - y1)
    pad_x = max(int(img_w * 0.35), int(w * 2.0), 120)
    pad_y = max(int(img_h * 0.35), int(h * 2.0), 120)
    return max(0, x1 - pad_x), max(0, y1 - pad_y), min(img_w, x2 + pad_x), min(img_h, y2 + pad_y)


def extract_closed_bubble(group, rgb):
    res = _extract_closed_bubble_roi(group, rgb)
    if res is None:
        return None
    (rx1, ry1, rx2, ry2), filled_roi = res
    page_h, page_w = rgb.shape[:2]
    full_mask = np.zeros((page_h, page_w), dtype=np.uint8)
    full_mask[ry1:ry2, rx1:rx2] = filled_roi
    return full_mask


def _extract_closed_bubble_roi(group, rgb):
    """Extract an enclosed bubble of arbitrary solid/light color using Canny edges and flood/component fill."""
    page_h, page_w = rgb.shape[:2]
    gx1 = max(0, int(math.floor(min(line["left"] for line in group))))
    gy1 = max(0, int(math.floor(min(line["top"] for line in group))))
    gx2 = min(page_w, int(math.ceil(max(line["right"] for line in group))))
    gy2 = min(page_h, int(math.ceil(max(line["bottom"] for line in group))))
    if gx2 <= gx1 or gy2 <= gy1:
        return None

    rx1, ry1, rx2, ry2 = _enlarge_bounds(gx1, gy1, gx2, gy2, page_w, page_h)
    roi = np.ascontiguousarray(rgb[ry1:ry2, rx1:rx2])
    roi_h, roi_w = roi.shape[:2]
    if roi_h < 12 or roi_w < 12:
        return None

    scale = min(1.0, 600.0 / max(roi_h, roi_w))
    if scale < 1.0:
        sw, sh = max(1, int(round(roi_w * scale))), max(1, int(round(roi_h * scale)))
        work = cv2.resize(roi, (sw, sh), interpolation=cv2.INTER_AREA)
    else:
        work = roi
        sw, sh = roi_w, roi_h

    gray = cv2.cvtColor(work, cv2.COLOR_RGB2GRAY)
    blur = cv2.GaussianBlur(gray, (3, 3), 0)
    edges = cv2.Canny(blur, 60, 140, L2gradient=True)
    edges = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, np.ones((3, 3), dtype=np.uint8))
    non_edge = (edges == 0).astype(np.uint8)
    _, comp_labels, comp_stats, _ = cv2.connectedComponentsWithStats(non_edge, connectivity=4)

    seed_mask = np.zeros((sh, sw), dtype=np.uint8)
    poly_mask = np.zeros((sh, sw), dtype=np.uint8)
    for line in group:
        pts = np.asarray(line["points"], dtype=np.float32).copy()
        pts[:, 0] = (pts[:, 0] - rx1) * scale
        pts[:, 1] = (pts[:, 1] - ry1) * scale
        cv2.fillPoly(poly_mask, [np.round(pts).astype(np.int32)], 1)

    outer_ring = cv2.dilate(poly_mask, np.ones((11, 11), dtype=np.uint8))
    inner_excl = cv2.dilate(poly_mask, np.ones((3, 3), dtype=np.uint8))
    halo = (outer_ring > 0) & (inner_excl == 0) & (edges == 0)
    seed_mask[halo] = 1
    if not np.any(seed_mask):
        tx1, ty1 = max(0, int(round((gx1 - rx1) * scale))), max(0, int(round((gy1 - ry1) * scale)))
        tx2, ty2 = min(sw, int(round((gx2 - rx1) * scale))), min(sh, int(round((gy2 - ry1) * scale)))
        seed_mask[ty1:ty2, tx1:tx2] = (edges[ty1:ty2, tx1:tx2] == 0).astype(np.uint8)

    ids, counts = np.unique(comp_labels[seed_mask > 0], return_counts=True)
    valid = [(int(cid), int(cnt)) for cid, cnt in zip(ids, counts) if cid > 0]
    if not valid:
        return None
    best_cid = max(valid, key=lambda item: item[1])[0]
    cx, cy, cw, ch, comp_area = comp_stats[best_cid]
    if cx <= 0 or cy <= 0 or cx + cw >= sw or cy + ch >= sh:
        return None
    if cw * ch > (page_w * page_h * scale * scale) * 0.25:
        return None
    if comp_area <= cw * ch * 0.35:
        return None

    comp_bin = (comp_labels == best_cid).astype(np.uint8)
    contours, _ = cv2.findContours(comp_bin, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return None
    contour = max(contours, key=cv2.contourArea)
    filled_work = np.zeros_like(comp_bin)
    cv2.drawContours(filled_work, [contour], -1, 1, cv2.FILLED)

    tx1, ty1 = max(0, int(round((gx1 - rx1) * scale))), max(0, int(round((gy1 - ry1) * scale)))
    tx2, ty2 = min(sw, int(round((gx2 - rx1) * scale))), min(sh, int(round((gy2 - ry1) * scale)))
    text_patch = filled_work[ty1:ty2, tx1:tx2]
    if not text_patch.size or float(text_patch.mean()) < 0.80:
        return None

    if scale < 1.0:
        filled_roi = cv2.resize(filled_work, (roi_w, roi_h), interpolation=cv2.INTER_NEAREST)
    else:
        filled_roi = filled_work
    return (rx1, ry1, rx2, ry2), filled_roi


def extract_stroke_mask(rgb_roi, polygons_roi, interior_roi, bg_rgb):
    """Extract stroke pixels inside text polygons using local distance-to-background Otsu thresholding (ROI coordinates)."""
    roi_h, roi_w = interior_roi.shape[:2]
    poly_mask = np.zeros((roi_h, roi_w), dtype=np.uint8)
    for points in polygons_roi:
        cv2.fillPoly(poly_mask, [np.asarray(points, dtype=np.int32)], 1)
    poly_mask = (poly_mask & (interior_roi > 0)).astype(np.uint8)
    ys, xs = np.where(poly_mask > 0)
    if not len(xs):
        return np.zeros((roi_h, roi_w), dtype=np.uint8), np.array([0.0, 0.0, 0.0]), poly_mask

    x1, x2 = int(xs.min()), int(xs.max()) + 1
    y1, y2 = int(ys.min()), int(ys.max()) + 1
    roi = rgb_roi[y1:y2, x1:x2].astype(np.float32)
    dist = np.linalg.norm(roi - bg_rgb.astype(np.float32), axis=2)
    max_dist = float(np.max(dist))
    stroke_mask = np.zeros((roi_h, roi_w), dtype=np.uint8)

    if max_dist >= 32.0:
        dist_u8 = np.clip(np.round(dist * (255.0 / max(max_dist, 1.0))), 0, 255).astype(np.uint8)
        otsu_thr, _ = cv2.threshold(dist_u8, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        floor_thr = max(32.0, otsu_thr * max_dist / 255.0)
        local_fg = ((dist >= floor_thr) & (poly_mask[y1:y2, x1:x2] > 0)).astype(np.uint8)
        num_cc, cc_labels, cc_stats, _ = cv2.connectedComponentsWithStats(local_fg, connectivity=8)
        if num_cc > 1:
            valid_ids = np.flatnonzero(cc_stats[1:, cv2.CC_STAT_AREA] >= 2) + 1
            if len(valid_ids):
                keep = np.isin(cc_labels, valid_ids).astype(np.uint8)
                stroke_mask[y1:y2, x1:x2] = keep

    fg_pixels = rgb_roi[stroke_mask > 0]
    if not len(fg_pixels):
        poly_dists = dist[poly_mask[y1:y2, x1:x2] > 0]
        if len(poly_dists):
            cutoff = float(np.percentile(poly_dists, 75))
            fg_pixels = roi[(poly_mask[y1:y2, x1:x2] > 0) & (dist >= max(32.0, cutoff))]
    if len(fg_pixels):
        fg_rgb = np.median(fg_pixels, axis=0)
    else:
        bg_luma = 0.299 * bg_rgb[0] + 0.587 * bg_rgb[1] + 0.114 * bg_rgb[2]
        fg_rgb = np.array([0.0, 0.0, 0.0]) if bg_luma >= 128.0 else np.array([255.0, 255.0, 255.0])

    if float(np.linalg.norm(fg_rgb - bg_rgb)) < 90.0:
        bg_luma = 0.299 * bg_rgb[0] + 0.587 * bg_rgb[1] + 0.114 * bg_rgb[2]
        fg_rgb = np.array([0.0, 0.0, 0.0]) if bg_luma >= 128.0 else np.array([255.0, 255.0, 255.0])

    return stroke_mask, fg_rgb, poly_mask


def _norm_point(value, page_w, page_h):
    x = max(0.0, min(1000.0, round(float(value[0]) / max(1, page_w) * 1000.0, 3)))
    y = max(0.0, min(1000.0, round(float(value[1]) / max(1, page_h) * 1000.0, 3)))
    return [x, y]


def _norm_box(x1, y1, x2, y2, page_w, page_h):
    lx = max(0.0, min(999.999, round(float(x1) / max(1, page_w) * 1000.0, 3)))
    ty = max(0.0, min(999.999, round(float(y1) / max(1, page_h) * 1000.0, 3)))
    rx = max(round(lx + 0.001, 3), min(1000.0, round(float(x2) / max(1, page_w) * 1000.0, 3)))
    by = max(round(ty + 0.001, 3), min(1000.0, round(float(y2) / max(1, page_h) * 1000.0, 3)))
    return [lx, ty, rx, by]


def _compute_layout_box(interior, contour, page_w, page_h, offset_x=0, offset_y=0):
    distance = cv2.distanceTransform(interior, cv2.DIST_L2, 5)
    cy, cx = np.unravel_index(np.argmax(distance), distance.shape)
    _, _, width, height = cv2.boundingRect(contour)
    half_w = max(1, int(width * .45))
    half_h = max(1, int(height * .45))
    ih, iw = interior.shape[:2]
    # 2D integral sum reduces O(W*H) min-check inside fits() to O(1) constant time.
    sat = cv2.integral((interior == 1).astype(np.uint8))

    def fits(hw, hh):
        y0, y1 = cy - hh, cy + hh + 1
        x0, x1 = cx - hw, cx + hw + 1
        if x0 < 0 or y0 < 0 or x1 > iw or y1 > ih:
            return False
        area = (y1 - y0) * (x1 - x0)
        return int(sat[y1, x1] - sat[y0, x1] - sat[y1, x0] + sat[y0, x0]) == area

    while (half_w > 0 or half_h > 0) and not fits(half_w, half_h):
        if half_w > 0:
            half_w = max(0, int(half_w * .85) if half_w > 3 else half_w - 1)
        if half_h > 0:
            half_h = max(0, int(half_h * .85) if half_h > 3 else half_h - 1)

    while cx - half_w > 0 and cx + half_w + 1 < iw and half_w < width // 2:
        if fits(half_w + 2, half_h):
            half_w += 2
        else:
            break
    while cy - half_h > 0 and cy + half_h + 1 < ih and half_h < height // 2:
        if fits(half_w, half_h + 2):
            half_h += 2
        else:
            break

    return _norm_box(
        max(0, offset_x + cx - half_w),
        max(0, offset_y + cy - half_h),
        min(page_w, offset_x + cx + half_w + 1),
        min(page_h, offset_y + cy + half_h + 1),
        page_w,
        page_h,
    )


def _extract_stroke_and_fg(rgb_roi, polygons_roi, clip_mask_roi, bg_rgb, raw_mask_roi=None):
    if raw_mask_roi is not None:
        refined = ocr_ctd.refine_ctd_mask(rgb_roi, raw_mask_roi, polygons_roi, clip_mask=clip_mask_roi)
        if np.any(refined):
            fg_rgb = np.median(rgb_roi[refined > 0], axis=0)
            if float(np.linalg.norm(fg_rgb - bg_rgb)) < 90.0:
                bg_luma = 0.299 * bg_rgb[0] + 0.587 * bg_rgb[1] + 0.114 * bg_rgb[2]
                fg_rgb = np.array([0.0, 0.0, 0.0]) if bg_luma >= 128.0 else np.array([255.0, 255.0, 255.0])
            return refined, fg_rgb
    stroke_mask, fg_rgb, _ = extract_stroke_mask(rgb_roi, polygons_roi, clip_mask_roi, bg_rgb)
    return stroke_mask, fg_rgb


def _encode_inpaint_patch(repaired_rgb, patch_budget=None, high_detail=False):
    candidates = [(512, 90), (384, 84), (320, 76)] if high_detail else [(384, 90), (320, 80)]
    rh, rw = repaired_rgb.shape[:2]
    for max_side, quality in candidates:
        img = repaired_rgb
        if max(rw, rh) > max_side:
            patch_scale = max_side / max(rw, rh)
            img = cv2.resize(
                repaired_rgb,
                (max(1, int(round(rw * patch_scale))), max(1, int(round(rh * patch_scale)))),
                interpolation=cv2.INTER_AREA,
            )
        buf = io.BytesIO()
        Image.fromarray(img).save(buf, format="JPEG", quality=quality)
        data_url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
        if len(data_url) <= 28_000 and (patch_budget is None or patch_budget["remaining"] >= len(data_url)):
            if patch_budget is not None:
                patch_budget["remaining"] -= len(data_url)
            return data_url
    return None


def _build_typeset_result(polygons, bubble_pts, page_w, page_h, layout_box, bg_rgb, fg_rgb, vertical, angle, erase_mode="fill", patch_url=None, patch_box=None):
    res = {
        "safe": True,
        "textPolygons": [[_norm_point(p, page_w, page_h) for p in points] for points in polygons],
        "bubblePolygon": [_norm_point(p, page_w, page_h) for p in bubble_pts],
        "padding": 2 / max(page_w, page_h) * 1000,
        "layoutBox": layout_box,
        "bgColor": _hex_color(bg_rgb),
        "fgColor": _hex_color(fg_rgb),
        "direction": "v" if vertical else "h",
        "angle": round(float(angle), 2),
        "eraseMode": erase_mode,
    }
    if patch_url is not None and patch_box is not None:
        fg_luma = 0.299 * fg_rgb[0] + 0.587 * fg_rgb[1] + 0.114 * fg_rgb[2]
        res["inpaintPatch"] = patch_url
        res["patchBox"] = patch_box
        res["strokeColor"] = "#ffffff" if fg_luma < 128.0 else "#000000"
    return res


def _borderless_lama_geometry(group, rgb, vertical, angle, raw_mask, patch_budget, session):
    page_h, page_w = rgb.shape[:2]
    polygons = [points for line in group for points in [line["points"], *line.get("rubyPoints", [])]]
    xs_all = [pt[0] for poly in polygons for pt in poly]
    ys_all = [pt[1] for poly in polygons for pt in poly]
    gx1 = max(0, int(math.floor(min(xs_all))))
    gy1 = max(0, int(math.floor(min(ys_all))))
    gx2 = min(page_w, int(math.ceil(max(xs_all))))
    gy2 = min(page_h, int(math.ceil(max(ys_all))))
    gw, gh = gx2 - gx1, gy2 - gy1
    if gw < 12 or gh < 12 or gw * gh > page_w * page_h * 0.20:
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}

    pad_ring = max(6, int(min(gw, gh) * 0.25))
    ox1 = max(0, gx1 - max(pad_ring, 12))
    oy1 = max(0, gy1 - max(pad_ring, 12))
    ox2 = min(page_w, gx2 + max(pad_ring, 12))
    oy2 = min(page_h, gy2 + max(pad_ring, 12))
    roi_h, roi_w = oy2 - oy1, ox2 - ox1
    rgb_roi = rgb[oy1:oy2, ox1:ox2]
    raw_mask_roi = raw_mask[oy1:oy2, ox1:ox2] if (raw_mask is not None and raw_mask.shape[:2] == (page_h, page_w)) else None
    polys_roi = [[[pt[0] - ox1, pt[1] - oy1] for pt in points] for points in polygons]

    poly_roi = np.zeros((roi_h, roi_w), dtype=np.uint8)
    for points in polys_roi:
        cv2.fillPoly(poly_roi, [np.asarray(points, dtype=np.int32)], 1)

    sx1, sy1 = max(0, gx1 - pad_ring) - ox1, max(0, gy1 - pad_ring) - oy1
    sx2, sy2 = min(page_w, gx2 + pad_ring) - ox1, min(page_h, gy2 + pad_ring) - oy1
    ring_mask = np.zeros((roi_h, roi_w), dtype=np.uint8)
    ring_mask[sy1:sy2, sx1:sx2] = 1
    ring_mask[gy1 - oy1:gy2 - oy1, gx1 - ox1:gx2 - ox1] = 0
    ring_pixels = rgb_roi[ring_mask > 0]
    if not len(ring_pixels):
        ring_mask[sy1:sy2, sx1:sx2] = 1
        dil_poly = cv2.dilate(poly_roi, np.ones((5, 5), dtype=np.uint8))
        ring_pixels = rgb_roi[(ring_mask > 0) & (dil_poly == 0)]
    if not len(ring_pixels):
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}
    bg_rgb = np.median(ring_pixels, axis=0)

    px1, py1 = max(0, gx1 - 12) - ox1, max(0, gy1 - 12) - oy1
    px2, py2 = min(page_w, gx2 + 12) - ox1, min(page_h, gy2 + 12) - oy1
    clip_roi = np.zeros((roi_h, roi_w), dtype=np.uint8)
    clip_roi[py1:py2, px1:px2] = 1

    stroke_roi, fg_rgb = _extract_stroke_and_fg(rgb_roi, polys_roi, clip_roi, bg_rgb, raw_mask_roi=raw_mask_roi)
    inpaint_src = stroke_roi if np.any(stroke_roi) else poly_roi
    inpaint_roi = (cv2.dilate(inpaint_src, np.ones((7, 7), dtype=np.uint8)) & (clip_roi > 0)).astype(np.uint8)

    mask_ratio = float(np.mean(inpaint_roi[gy1 - oy1:gy2 - oy1, gx1 - ox1:gx2 - ox1]))
    if mask_ratio < 0.02 or mask_ratio > 0.90:
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}

    ys, xs = np.where(inpaint_roi > 0)
    if not len(xs):
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}
    rx1 = max(0, ox1 + int(xs.min()) - 8)
    ry1 = max(0, oy1 + int(ys.min()) - 8)
    rx2 = min(page_w, ox1 + int(xs.max()) + 9)
    ry2 = min(page_h, oy1 + int(ys.max()) + 9)

    inpaint_mask = np.zeros((page_h, page_w), dtype=np.uint8)
    inpaint_mask[oy1:oy2, ox1:ox2] = inpaint_roi
    repaired_rgb = ocr_inpaint.inpaint_roi_lama(rgb, inpaint_mask, patch_bounds=(rx1, ry1, rx2, ry2), session=session)
    if repaired_rgb is None:
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}
    if patch_budget is not None and "lama_remaining" in patch_budget:
        patch_budget["lama_remaining"] -= 1

    local_mask = inpaint_roi[ry1 - oy1:ry2 - oy1, rx1 - ox1:rx2 - ox1] > 0
    clean_pixels = repaired_rgb[local_mask] if np.any(local_mask) else repaired_rgb.reshape(-1, 3)
    clean_bg_rgb = np.median(clean_pixels, axis=0)
    if float(np.linalg.norm(fg_rgb - clean_bg_rgb)) < 90.0:
        clean_luma = 0.299 * clean_bg_rgb[0] + 0.587 * clean_bg_rgb[1] + 0.114 * clean_bg_rgb[2]
        fg_rgb = np.array([0.0, 0.0, 0.0]) if clean_luma >= 128.0 else np.array([255.0, 255.0, 255.0])

    data_url = _encode_inpaint_patch(repaired_rgb, patch_budget, high_detail=True)
    if data_url is None:
        return {"safe": False, "reason": "背景修复区域过大，需要手动调整"}

    lx1, ly1 = max(0, gx1 - 4), max(0, gy1 - 4)
    lx2, ly2 = min(page_w, gx2 + 4), min(page_h, gy2 + 4)
    return _build_typeset_result(
        polygons,
        [(rx1, ry1), (rx2, ry1), (rx2, ry2), (rx1, ry2)],
        page_w,
        page_h,
        _norm_box(lx1, ly1, lx2, ly2, page_w, page_h),
        clean_bg_rgb,
        fg_rgb,
        vertical,
        angle,
        erase_mode="inpaint",
        patch_url=data_url,
        patch_box=_norm_box(rx1, ry1, rx2, ry2, page_w, page_h),
    )


def bubble_geometry(group, rgb, labels, dark_labels=None, vertical=False, angle=0.0, patch_budget=None, raw_mask=None, inpainter="auto", execution_provider="auto", white_stats=None, dark_stats=None):
    page_h, page_w = rgb.shape[:2]
    ids = {line["bubble"] for line in group}
    had_label = len(ids) == 1 and 0 not in ids
    bx1 = by1 = 0
    bx2, by2 = page_w, page_h
    mask_roi = None

    if had_label:
        component = ids.pop()
        if component > 0:
            if white_stats is not None:
                sx, sy, sw, sh, _ = white_stats[component]
                bx1, by1 = max(0, int(sx) - 4), max(0, int(sy) - 4)
                bx2, by2 = min(page_w, int(sx + sw) + 4), min(page_h, int(sy + sh) + 4)
            mask_roi = (labels[by1:by2, bx1:bx2] == component).astype("uint8")
        elif dark_labels is not None:
            if dark_stats is not None:
                sx, sy, sw, sh, _ = dark_stats[-component]
                bx1, by1 = max(0, int(sx) - 4), max(0, int(sy) - 4)
                bx2, by2 = min(page_w, int(sx + sw) + 4), min(page_h, int(sy + sh) + 4)
            mask_roi = (dark_labels[by1:by2, bx1:bx2] == -component).astype("uint8")
    elif all(line["bubble"] == 0 for line in group):
        canny_res = _extract_closed_bubble_roi(group, rgb)
        if canny_res is not None:
            (bx1, by1, bx2, by2), mask_roi = canny_res

    lama_session = ocr_inpaint.get_lama_session(execution_provider=execution_provider) if (
        inpainter in ("auto", "lama") and (patch_budget is None or patch_budget.get("lama_remaining", 1) > 0)
    ) else None

    if mask_roi is None or not np.any(mask_roi):
        if lama_session is not None:
            return _borderless_lama_geometry(group, rgb, vertical, angle, raw_mask, patch_budget, lama_session)
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}

    contours, _ = cv2.findContours(mask_roi, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return {"safe": False, "reason": "无法确定气泡内部"}
    contour = max(contours, key=cv2.contourArea)
    raw_interior = np.zeros_like(mask_roi)
    cv2.drawContours(raw_interior, [contour], -1, 1, cv2.FILLED)
    interior = cv2.erode(raw_interior, np.ones((5, 5), dtype="uint8"))
    if not np.any(interior):
        return {"safe": False, "reason": "气泡内部空间过小"}

    polygons = [points for line in group for points in [line["points"], *line.get("rubyPoints", [])]]

    def clip_polys(ox, oy, rw, rh):
        return [[[max(0.0, min(float(rw), pt[0] - ox)), max(0.0, min(float(rh), pt[1] - oy))] for pt in points] for points in polygons]

    def build_roi_data(ox, oy, x2, y2, m_roi, raw_int, int_mask):
        rgb_sub = rgb[oy:y2, ox:x2]
        polys_sub = clip_polys(ox, oy, x2 - ox, y2 - oy)
        poly_full = np.zeros_like(m_roi)
        for points in polys_sub:
            cv2.fillPoly(poly_full, [np.asarray(points, dtype=np.int32)], 1)
        poly_dilated = cv2.dilate(poly_full, np.ones((3, 3), dtype="uint8"))
        bg_mask = ((int_mask > 0) & (poly_dilated == 0)).astype(np.uint8)
        if not np.any(bg_mask):
            bg_mask = (int_mask > 0).astype(np.uint8)
        bg_px = rgb_sub[bg_mask > 0]
        return rgb_sub, polys_sub, poly_full, poly_dilated, bg_mask, bg_px

    rgb_roi, polys_roi, poly_full, poly_dilated, bg_mask, bg_pixels = build_roi_data(bx1, by1, bx2, by2, mask_roi, raw_interior, interior)
    if not len(bg_pixels):
        return {"safe": False, "reason": "无法采样气泡背景颜色"}

    bg_rgb = np.median(bg_pixels, axis=0)
    _, std_vec = cv2.meanStdDev(rgb_roi, mask=bg_mask)
    bg_std = float(np.max(std_vec))
    raw_mask_roi = raw_mask[by1:by2, bx1:bx2] if (raw_mask is not None and raw_mask.shape[:2] == (page_h, page_w)) else None

    stroke_mask, fg_rgb = _extract_stroke_and_fg(rgb_roi, polys_roi, raw_interior, bg_rgb, raw_mask_roi=raw_mask_roi)
    ink_check = cv2.dilate(stroke_mask, np.ones((3, 3), dtype="uint8")) if np.any(stroke_mask) else poly_dilated
    if np.any((ink_check > 0) & (interior == 0)):
        # A gradient bubble can be clipped by the >=210 white threshold; check if Canny finds the full enclosure.
        canny_res = _extract_closed_bubble_roi(group, rgb) if had_label else None
        if canny_res is not None and int(np.sum(canny_res[1])) > int(np.sum(mask_roi)) * 1.15:
            (cx1, cy1, cx2, cy2), canny_roi = canny_res
            c_contours, _ = cv2.findContours(canny_roi, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            if c_contours:
                c_contour = max(c_contours, key=cv2.contourArea)
                c_raw_int = np.zeros_like(canny_roi)
                cv2.drawContours(c_raw_int, [c_contour], -1, 1, cv2.FILLED)
                c_int = cv2.erode(c_raw_int, np.ones((5, 5), dtype="uint8"))
                c_rgb, c_polys, c_poly_full, c_poly_dil, c_bg_mask, c_bg_px = build_roi_data(cx1, cy1, cx2, cy2, canny_roi, c_raw_int, c_int)
                if len(c_bg_px):
                    bx1, by1, bx2, by2 = cx1, cy1, cx2, cy2
                    mask_roi, contour, raw_interior, interior = canny_roi, c_contour, c_raw_int, c_int
                    rgb_roi, polys_roi, poly_full, poly_dilated, bg_mask, bg_pixels = c_rgb, c_polys, c_poly_full, c_poly_dil, c_bg_mask, c_bg_px
                    bg_rgb = np.median(bg_pixels, axis=0)
                    _, std_vec = cv2.meanStdDev(rgb_roi, mask=bg_mask)
                    bg_std = float(np.max(std_vec))
                    raw_mask_roi = raw_mask[by1:by2, bx1:bx2] if (raw_mask is not None and raw_mask.shape[:2] == (page_h, page_w)) else None
                    stroke_mask, fg_rgb = _extract_stroke_and_fg(rgb_roi, polys_roi, raw_interior, bg_rgb, raw_mask_roi=raw_mask_roi)
                    ink_check = cv2.dilate(stroke_mask, np.ones((3, 3), dtype="uint8")) if np.any(stroke_mask) else poly_dilated
        if np.any((ink_check > 0) & (interior == 0)):
            return {"safe": False, "reason": "文字紧贴边框，需要手动调整擦除区域"}

    boundary, _ = cv2.findContours(interior, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not boundary:
        return {"safe": False, "reason": "无法确定气泡内部"}
    simple = cv2.approxPolyDP(max(boundary, key=cv2.contourArea), 1, True).reshape(-1, 2)
    if len(simple) > 256:
        return {"safe": False, "reason": "气泡边界过于复杂"}

    layout_box = _compute_layout_box(interior, contour, page_w, page_h, offset_x=bx1, offset_y=by1)
    result = _build_typeset_result(
        polygons,
        [(p[0] + bx1, p[1] + by1) for p in simple],
        page_w,
        page_h,
        layout_box,
        bg_rgb,
        fg_rgb,
        vertical,
        angle,
    )

    if bg_std <= 18.0:
        return result

    inpaint_src_mask = stroke_mask if np.any(stroke_mask) else poly_full
    dil_kernel = np.ones((7, 7), dtype="uint8") if lama_session is not None else np.ones((5, 5), dtype="uint8")
    inpaint_roi = (cv2.dilate(inpaint_src_mask, dil_kernel) & (interior > 0)).astype(np.uint8)
    ys, xs = np.where(inpaint_roi > 0)
    if not len(xs):
        return result

    lx1 = max(0, int(xs.min()) - 8)
    ly1 = max(0, int(ys.min()) - 8)
    lx2 = min(bx2 - bx1, int(xs.max()) + 9)
    ly2 = min(by2 - by1, int(ys.max()) + 9)
    rx1, ry1, rx2, ry2 = bx1 + lx1, by1 + ly1, bx1 + lx2, by1 + ly2

    repaired_rgb = None
    used_lama = False
    if lama_session is not None:
        inpaint_full = np.zeros((page_h, page_w), dtype=np.uint8)
        inpaint_full[by1:by2, bx1:bx2] = inpaint_roi
        repaired_rgb = ocr_inpaint.inpaint_roi_lama(rgb, inpaint_full, patch_bounds=(rx1, ry1, rx2, ry2), session=lama_session)
        if repaired_rgb is not None:
            used_lama = True
            if patch_budget is not None and "lama_remaining" in patch_budget:
                patch_budget["lama_remaining"] -= 1

    if repaired_rgb is None:
        if bg_std > 45.0:
            return {"safe": False, "reason": "气泡背景纹理较复杂，需要手动调整"}
        roi_bgr = np.ascontiguousarray(cv2.cvtColor(rgb_roi[ly1:ly2, lx1:lx2], cv2.COLOR_RGB2BGR))
        roi_mask = np.ascontiguousarray((inpaint_roi[ly1:ly2, lx1:lx2] * 255).astype(np.uint8))
        repaired_bgr = cv2.inpaint(roi_bgr, roi_mask, 3, cv2.INPAINT_TELEA)
        repaired_rgb = cv2.cvtColor(repaired_bgr, cv2.COLOR_BGR2RGB)

    data_url = _encode_inpaint_patch(repaired_rgb, patch_budget, high_detail=used_lama)
    if data_url is None:
        return {"safe": False, "reason": "气泡背景纹理较复杂，需要手动调整"}

    return _build_typeset_result(
        polygons,
        [(p[0] + bx1, p[1] + by1) for p in simple],
        page_w,
        page_h,
        layout_box,
        bg_rgb,
        fg_rgb,
        vertical,
        angle,
        erase_mode="inpaint",
        patch_url=data_url,
        patch_box=_norm_box(rx1, ry1, rx2, ry2, page_w, page_h),
    )
