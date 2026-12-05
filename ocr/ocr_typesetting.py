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

    full_mask = np.zeros((page_h, page_w), dtype=np.uint8)
    full_mask[ry1:ry2, rx1:rx2] = filled_roi
    return full_mask


def extract_stroke_mask(rgb, polygons, interior, bg_rgb):
    """Extract stroke pixels inside text polygons using local distance-to-background Otsu thresholding."""
    page_h, page_w = interior.shape[:2]
    poly_mask = np.zeros((page_h, page_w), dtype=np.uint8)
    for points in polygons:
        cv2.fillPoly(poly_mask, [np.asarray(points, dtype=np.int32)], 1)
    poly_mask = (poly_mask & (interior > 0)).astype(np.uint8)
    ys, xs = np.where(poly_mask > 0)
    if not len(xs):
        return np.zeros((page_h, page_w), dtype=np.uint8), np.array([0.0, 0.0, 0.0]), poly_mask

    x1, x2 = int(xs.min()), int(xs.max()) + 1
    y1, y2 = int(ys.min()), int(ys.max()) + 1
    roi = rgb[y1:y2, x1:x2].astype(np.float32)
    dist = np.linalg.norm(roi - bg_rgb.astype(np.float32), axis=2)
    max_dist = float(np.max(dist))
    stroke_mask = np.zeros((page_h, page_w), dtype=np.uint8)

    if max_dist >= 32.0:
        dist_u8 = np.clip(np.round(dist * (255.0 / max(max_dist, 1.0))), 0, 255).astype(np.uint8)
        otsu_thr, _ = cv2.threshold(dist_u8, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        floor_thr = max(32.0, otsu_thr * max_dist / 255.0)
        local_fg = ((dist >= floor_thr) & (poly_mask[y1:y2, x1:x2] > 0)).astype(np.uint8)
        num_cc, cc_labels, cc_stats, _ = cv2.connectedComponentsWithStats(local_fg, connectivity=8)
        cleaned = np.zeros_like(local_fg)
        for cid in range(1, num_cc):
            if cc_stats[cid, cv2.CC_STAT_AREA] >= 2:
                cleaned[cc_labels == cid] = 1
        stroke_mask[y1:y2, x1:x2] = cleaned

    fg_pixels = rgb[stroke_mask > 0]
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


def _compute_layout_box(interior, contour, page_w, page_h):
    distance = cv2.distanceTransform(interior, cv2.DIST_L2, 5)
    cy, cx = np.unravel_index(np.argmax(distance), distance.shape)
    _, _, width, height = cv2.boundingRect(contour)
    half_w = max(1, int(width * .45))
    half_h = max(1, int(height * .45))

    def fits(hw, hh):
        patch = interior[max(0, cy - hh):cy + hh + 1, max(0, cx - hw):cx + hw + 1]
        return bool(patch.size and patch.min() == 1)

    while (half_w > 3 or half_h > 3) and not fits(half_w, half_h):
        if half_w > 3:
            half_w = max(3, int(half_w * .9))
        if half_h > 3:
            half_h = max(3, int(half_h * .9))

    while cx - half_w > 0 and cx + half_w + 1 < page_w and half_w < width // 2:
        if fits(half_w + 2, half_h):
            half_w += 2
        else:
            break
    while cy - half_h > 0 and cy + half_h + 1 < page_h and half_h < height // 2:
        if fits(half_w, half_h + 2):
            half_h += 2
        else:
            break

    return [
        round(float(max(0, cx - half_w) / page_w * 1000), 3),
        round(float(max(0, cy - half_h) / page_h * 1000), 3),
        round(float(min(page_w, cx + half_w) / page_w * 1000), 3),
        round(float(min(page_h, cy + half_h) / page_h * 1000), 3),
    ]


def _extract_stroke_and_fg(rgb, polygons, clip_mask, bg_rgb, raw_mask=None):
    if raw_mask is not None:
        refined = ocr_ctd.refine_ctd_mask(rgb, raw_mask, polygons, clip_mask=clip_mask)
        if np.any(refined):
            fg_rgb = np.median(rgb[refined > 0], axis=0)
            if float(np.linalg.norm(fg_rgb - bg_rgb)) < 90.0:
                bg_luma = 0.299 * bg_rgb[0] + 0.587 * bg_rgb[1] + 0.114 * bg_rgb[2]
                fg_rgb = np.array([0.0, 0.0, 0.0]) if bg_luma >= 128.0 else np.array([255.0, 255.0, 255.0])
            return refined, fg_rgb
    stroke_mask, fg_rgb, _ = extract_stroke_mask(rgb, polygons, clip_mask, bg_rgb)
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

    poly_full = np.zeros((page_h, page_w), dtype=np.uint8)
    for points in polygons:
        cv2.fillPoly(poly_full, [np.asarray(points, dtype=np.int32)], 1)

    pad_ring = max(6, int(min(gw, gh) * 0.25))
    sx1, sy1 = max(0, gx1 - pad_ring), max(0, gy1 - pad_ring)
    sx2, sy2 = min(page_w, gx2 + pad_ring), min(page_h, gy2 + pad_ring)
    ring_mask = np.zeros((page_h, page_w), dtype=np.uint8)
    ring_mask[sy1:sy2, sx1:sx2] = 1
    ring_mask[gy1:gy2, gx1:gx2] = 0
    ring_pixels = rgb[ring_mask > 0]
    if not len(ring_pixels):
        ring_mask[sy1:sy2, sx1:sx2] = 1
        dil_poly = cv2.dilate(poly_full, np.ones((5, 5), dtype=np.uint8))
        ring_pixels = rgb[(ring_mask > 0) & (dil_poly == 0)]
    if not len(ring_pixels):
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}
    bg_rgb = np.median(ring_pixels, axis=0)

    px1, py1 = max(0, gx1 - 12), max(0, gy1 - 12)
    px2, py2 = min(page_w, gx2 + 12), min(page_h, gy2 + 12)
    clip_mask = np.zeros((page_h, page_w), dtype=np.uint8)
    clip_mask[py1:py2, px1:px2] = 1

    stroke_mask, fg_rgb = _extract_stroke_and_fg(rgb, polygons, clip_mask, bg_rgb, raw_mask=raw_mask)
    inpaint_src = stroke_mask if np.any(stroke_mask) else poly_full
    inpaint_mask = (cv2.dilate(inpaint_src, np.ones((7, 7), dtype=np.uint8)) & (clip_mask > 0)).astype(np.uint8)

    mask_ratio = float(np.mean(inpaint_mask[gy1:gy2, gx1:gx2]))
    if mask_ratio < 0.02 or mask_ratio > 0.90:
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}

    ys, xs = np.where(inpaint_mask > 0)
    if not len(xs):
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}
    rx1 = max(0, int(xs.min()) - 8)
    ry1 = max(0, int(ys.min()) - 8)
    rx2 = min(page_w, int(xs.max()) + 9)
    ry2 = min(page_h, int(ys.max()) + 9)

    repaired_rgb = ocr_inpaint.inpaint_roi_lama(rgb, inpaint_mask, patch_bounds=(rx1, ry1, rx2, ry2), session=session)
    if repaired_rgb is None:
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}
    if patch_budget is not None and "lama_remaining" in patch_budget:
        patch_budget["lama_remaining"] -= 1

    local_mask = inpaint_mask[ry1:ry2, rx1:rx2] > 0
    clean_pixels = repaired_rgb[local_mask] if np.any(local_mask) else repaired_rgb.reshape(-1, 3)
    clean_bg_rgb = np.median(clean_pixels, axis=0)
    if float(np.linalg.norm(fg_rgb - clean_bg_rgb)) < 90.0:
        clean_luma = 0.299 * clean_bg_rgb[0] + 0.587 * clean_bg_rgb[1] + 0.114 * clean_bg_rgb[2]
        fg_rgb = np.array([0.0, 0.0, 0.0]) if clean_luma >= 128.0 else np.array([255.0, 255.0, 255.0])

    data_url = _encode_inpaint_patch(repaired_rgb, patch_budget, high_detail=True)
    if data_url is None:
        return {"safe": False, "reason": "背景修复区域过大，需要手动调整"}

    def point(value):
        return [round(float(value[0]) / page_w * 1000, 3), round(float(value[1]) / page_h * 1000, 3)]

    lx1, ly1 = max(0, gx1 - 4), max(0, gy1 - 4)
    lx2, ly2 = min(page_w, gx2 + 4), min(page_h, gy2 + 4)
    fg_luma = 0.299 * fg_rgb[0] + 0.587 * fg_rgb[1] + 0.114 * fg_rgb[2]
    return {
        "safe": True,
        "textPolygons": [[point(p) for p in points] for points in polygons],
        "bubblePolygon": [point((rx1, ry1)), point((rx2, ry1)), point((rx2, ry2)), point((rx1, ry2))],
        "padding": 2 / max(page_w, page_h) * 1000,
        "layoutBox": [
            round(float(lx1) / page_w * 1000, 3),
            round(float(ly1) / page_h * 1000, 3),
            round(float(lx2) / page_w * 1000, 3),
            round(float(ly2) / page_h * 1000, 3),
        ],
        "bgColor": _hex_color(clean_bg_rgb),
        "fgColor": _hex_color(fg_rgb),
        "strokeColor": "#ffffff" if fg_luma < 128.0 else "#000000",
        "direction": "v" if vertical else "h",
        "angle": round(float(angle), 2),
        "eraseMode": "inpaint",
        "inpaintPatch": data_url,
        "patchBox": [
            round(rx1 / page_w * 1000, 3),
            round(ry1 / page_h * 1000, 3),
            round(rx2 / page_w * 1000, 3),
            round(ry2 / page_h * 1000, 3),
        ],
    }


def bubble_geometry(group, rgb, labels, dark_labels=None, vertical=False, angle=0.0, patch_budget=None, raw_mask=None, inpainter="auto", execution_provider="auto"):
    ids = {line["bubble"] for line in group}
    had_label = len(ids) == 1 and 0 not in ids
    mask = None
    if had_label:
        component = ids.pop()
        if component > 0:
            mask = (labels == component).astype("uint8")
        elif dark_labels is not None:
            mask = (dark_labels == -component).astype("uint8")
    elif all(line["bubble"] == 0 for line in group):
        mask = extract_closed_bubble(group, rgb)

    lama_session = ocr_inpaint.get_lama_session(execution_provider=execution_provider) if (
        inpainter in ("auto", "lama") and (patch_budget is None or patch_budget.get("lama_remaining", 1) > 0)
    ) else None

    if mask is None or not np.any(mask):
        if lama_session is not None:
            return _borderless_lama_geometry(group, rgb, vertical, angle, raw_mask, patch_budget, lama_session)
        return {"safe": False, "reason": "没有明确的封闭气泡边界"}

    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return {"safe": False, "reason": "无法确定气泡内部"}
    contour = max(contours, key=cv2.contourArea)
    raw_interior = np.zeros_like(mask)
    cv2.drawContours(raw_interior, [contour], -1, 1, cv2.FILLED)
    interior = cv2.erode(raw_interior, np.ones((5, 5), dtype="uint8"))
    if not np.any(interior):
        return {"safe": False, "reason": "气泡内部空间过小"}

    polygons = [points for line in group for points in [line["points"], *line.get("rubyPoints", [])]]
    page_h, page_w = mask.shape

    poly_full = np.zeros_like(mask)
    for points in polygons:
        cv2.fillPoly(poly_full, [np.asarray(points, dtype=np.int32)], 1)
    poly_dilated = cv2.dilate(poly_full, np.ones((3, 3), dtype="uint8"))

    bg_pixels = rgb[(interior > 0) & (poly_dilated == 0)]
    if not len(bg_pixels):
        bg_pixels = rgb[interior > 0]
    if not len(bg_pixels):
        return {"safe": False, "reason": "无法采样气泡背景颜色"}

    bg_rgb = np.median(bg_pixels, axis=0)
    bg_std = float(np.max(np.std(bg_pixels.astype(np.float32), axis=0)))

    stroke_mask, fg_rgb = _extract_stroke_and_fg(rgb, polygons, raw_interior, bg_rgb, raw_mask=raw_mask)
    if np.any(stroke_mask):
        ink_check = cv2.dilate(stroke_mask, np.ones((3, 3), dtype="uint8"))
    else:
        ink_check = poly_dilated
    if np.any((ink_check > 0) & (interior == 0)):
        # A gradient bubble can be clipped by the >=210 white threshold; check if Canny finds the full enclosure.
        canny_mask = extract_closed_bubble(group, rgb) if had_label else None
        if canny_mask is not None and int(np.sum(canny_mask)) > int(np.sum(mask)) * 1.15:
            contours, _ = cv2.findContours(canny_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            if contours:
                contour = max(contours, key=cv2.contourArea)
                raw_interior = np.zeros_like(canny_mask)
                cv2.drawContours(raw_interior, [contour], -1, 1, cv2.FILLED)
                interior = cv2.erode(raw_interior, np.ones((5, 5), dtype="uint8"))
                bg_pixels = rgb[(interior > 0) & (poly_dilated == 0)]
                if len(bg_pixels):
                    bg_rgb = np.median(bg_pixels, axis=0)
                    bg_std = float(np.max(np.std(bg_pixels.astype(np.float32), axis=0)))
                    stroke_mask, fg_rgb = _extract_stroke_and_fg(rgb, polygons, raw_interior, bg_rgb, raw_mask=raw_mask)
                    ink_check = cv2.dilate(stroke_mask, np.ones((3, 3), dtype="uint8")) if np.any(stroke_mask) else poly_dilated
        if np.any((ink_check > 0) & (interior == 0)):
            return {"safe": False, "reason": "文字紧贴边框，需要手动调整擦除区域"}

    boundary, _ = cv2.findContours(interior, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not boundary:
        return {"safe": False, "reason": "无法确定气泡内部"}
    simple = cv2.approxPolyDP(max(boundary, key=cv2.contourArea), 1, True).reshape(-1, 2)
    if len(simple) > 256:
        return {"safe": False, "reason": "气泡边界过于复杂"}

    def point(value):
        return [round(float(value[0]) / page_w * 1000, 3), round(float(value[1]) / page_h * 1000, 3)]

    layout_box = _compute_layout_box(interior, contour, page_w, page_h)
    fg_hex = _hex_color(fg_rgb)
    bg_hex = _hex_color(bg_rgb)
    fg_luma = 0.299 * fg_rgb[0] + 0.587 * fg_rgb[1] + 0.114 * fg_rgb[2]

    result = {
        "safe": True,
        "textPolygons": [[point(p) for p in points] for points in polygons],
        "bubblePolygon": [point(p) for p in simple],
        "padding": 2 / max(page_w, page_h) * 1000,
        "layoutBox": layout_box,
        "bgColor": bg_hex,
        "fgColor": fg_hex,
        "direction": "v" if vertical else "h",
        "angle": round(float(angle), 2),
        "eraseMode": "fill",
    }

    if bg_std <= 18.0:
        return result

    inpaint_src_mask = stroke_mask if np.any(stroke_mask) else poly_full
    dil_kernel = np.ones((7, 7), dtype="uint8") if lama_session is not None else np.ones((5, 5), dtype="uint8")
    inpaint_mask = cv2.dilate(inpaint_src_mask, dil_kernel)
    inpaint_mask = (inpaint_mask & (interior > 0)).astype(np.uint8)
    ys, xs = np.where(inpaint_mask > 0)
    if not len(xs):
        return result

    rx1 = max(0, int(xs.min()) - 8)
    ry1 = max(0, int(ys.min()) - 8)
    rx2 = min(page_w, int(xs.max()) + 9)
    ry2 = min(page_h, int(ys.max()) + 9)

    repaired_rgb = None
    used_lama = False
    if lama_session is not None:
        repaired_rgb = ocr_inpaint.inpaint_roi_lama(rgb, inpaint_mask, patch_bounds=(rx1, ry1, rx2, ry2), session=lama_session)
        if repaired_rgb is not None:
            used_lama = True
            if patch_budget is not None and "lama_remaining" in patch_budget:
                patch_budget["lama_remaining"] -= 1

    if repaired_rgb is None:
        if bg_std > 45.0:
            return {"safe": False, "reason": "气泡背景纹理较复杂，需要手动调整"}
        roi_bgr = np.ascontiguousarray(cv2.cvtColor(rgb[ry1:ry2, rx1:rx2], cv2.COLOR_RGB2BGR))
        roi_mask = np.ascontiguousarray((inpaint_mask[ry1:ry2, rx1:rx2] * 255).astype(np.uint8))
        repaired_bgr = cv2.inpaint(roi_bgr, roi_mask, 3, cv2.INPAINT_TELEA)
        repaired_rgb = cv2.cvtColor(repaired_bgr, cv2.COLOR_BGR2RGB)

    data_url = _encode_inpaint_patch(repaired_rgb, patch_budget, high_detail=used_lama)
    if data_url is None:
        return {"safe": False, "reason": "气泡背景纹理较复杂，需要手动调整"}

    result["eraseMode"] = "inpaint"
    result["inpaintPatch"] = data_url
    result["patchBox"] = [
        round(rx1 / page_w * 1000, 3),
        round(ry1 / page_h * 1000, 3),
        round(rx2 / page_w * 1000, 3),
        round(ry2 / page_h * 1000, 3),
    ]
    result["strokeColor"] = "#ffffff" if fg_luma < 128.0 else "#000000"
    return result
