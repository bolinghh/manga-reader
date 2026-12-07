"""Pure-OpenCV manga panel detection and reading-order sorting (RTL / LTR)."""
import statistics
import cv2
import numpy as np


def _intersection_area(a, b):
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    return max(0, ix2 - ix1) * max(0, iy2 - iy1)


def _area(box):
    return max(0, box[2] - box[0]) * max(0, box[3] - box[1])


def _valid_panel(box, img_w, img_h):
    x1, y1, x2, y2 = box
    w, h = x2 - x1, y2 - y1
    return w >= img_w * 0.10 and h >= img_h * 0.10 and (w * h) >= img_w * img_h * 0.015


def _find_gutter_splits(gray, box, axis):
    """Find uniform light or dark gutter bands along axis ('y' = horizontal cut, 'x' = vertical cut)."""
    x1, y1, x2, y2 = box
    patch = gray[y1:y2, x1:x2]
    if patch.size == 0:
        return []
    dim = patch.shape[0] if axis == "y" else patch.shape[1]
    min_thick = max(4, int(dim * 0.008))
    margin = max(2, int(dim * 0.03))
    reduce_axis = 1 if axis == "y" else 0
    means = np.mean(patch, axis=reduce_axis)
    stds = np.std(patch, axis=reduce_axis)
    is_gutter = (stds < 14.0) & ((means >= 235.0) | (means <= 25.0))

    cuts = []
    idx = margin
    limit = dim - margin
    while idx < limit:
        if is_gutter[idx]:
            end = idx
            while end < limit and is_gutter[end]:
                end += 1
            if end - idx >= min_thick:
                cuts.append((idx, end))
            idx = end
        else:
            idx += 1
    return cuts


def _split_by_gutters(gray, box, img_w, img_h, depth=0):
    if depth >= 4 or not _valid_panel(box, img_w, img_h):
        return [box] if _valid_panel(box, img_w, img_h) else []
    x1, y1, x2, y2 = box
    for axis in ("y", "x"):
        cuts = _find_gutter_splits(gray, box, axis)
        if not cuts:
            continue
        subboxes = []
        cursor = y1 if axis == "y" else x1
        end_bound = y2 if axis == "y" else x2
        for c_start, c_end in cuts:
            abs_start = (y1 if axis == "y" else x1) + c_start
            abs_end = (y1 if axis == "y" else x1) + c_end
            sub = (x1, cursor, x2, abs_start) if axis == "y" else (cursor, y1, abs_start, y2)
            if _valid_panel(sub, img_w, img_h):
                subboxes.append(sub)
            cursor = abs_end
        tail = (x1, cursor, x2, end_bound) if axis == "y" else (cursor, y1, end_bound, y2)
        if _valid_panel(tail, img_w, img_h):
            subboxes.append(tail)
        if len(subboxes) >= 2:
            result = []
            for sub in subboxes:
                result.extend(_split_by_gutters(gray, sub, img_w, img_h, depth + 1))
            return result
    return [box]


def _dedupe_and_deoverlap(panels, img_w, img_h):
    ordered = sorted(panels, key=_area, reverse=True)
    kept = []
    for cand in ordered:
        c_area = max(1, _area(cand))
        if any(_intersection_area(cand, other) / min(c_area, max(1, _area(other))) > 0.70 for other in kept):
            continue
        kept.append(list(cand))

    for i in range(len(kept)):
        for j in range(i + 1, len(kept)):
            a, b = kept[i], kept[j]
            ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
            ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
            ow, oh = ix2 - ix1, iy2 - iy1
            if ow <= 0 or oh <= 0:
                continue
            if ow < oh:
                mid = (ix1 + ix2) // 2
                if a[0] < b[0]:
                    a[2], b[0] = min(a[2], mid), max(b[0], mid)
                else:
                    b[2], a[0] = min(b[2], mid), max(a[0], mid)
            else:
                mid = (iy1 + iy2) // 2
                if a[1] < b[1]:
                    a[3], b[1] = min(a[3], mid), max(b[1], mid)
                else:
                    b[3], a[1] = min(b[3], mid), max(a[1], mid)
    return [tuple(p) for p in kept if _valid_panel(tuple(p), img_w, img_h)]


def detect_panels(rgb):
    """Detect manga panel bounding boxes [(x1, y1, x2, y2)] using Sobel contours and gutter splits."""
    orig_h, orig_w = rgb.shape[:2]
    if orig_w < 20 or orig_h < 20:
        return [(0, 0, orig_w, orig_h)]

    scale = min(1.0, 1000.0 / max(orig_w, orig_h))
    if scale < 1.0:
        sw, sh = max(1, int(round(orig_w * scale))), max(1, int(round(orig_h * scale)))
        work = cv2.resize(rgb, (sw, sh), interpolation=cv2.INTER_AREA)
    else:
        work = rgb
        sw, sh = orig_w, orig_h

    gray = cv2.cvtColor(work, cv2.COLOR_RGB2GRAY)
    grad_x = cv2.Sobel(gray, cv2.CV_16S, 1, 0, ksize=3)
    grad_y = cv2.Sobel(gray, cv2.CV_16S, 0, 1, ksize=3)
    sobel = cv2.addWeighted(cv2.convertScaleAbs(grad_x), 0.5, cv2.convertScaleAbs(grad_y), 0.5, 0)
    _, thresh = cv2.threshold(sobel, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    thresh = cv2.morphologyEx(thresh, cv2.MORPH_CLOSE, np.ones((3, 3), dtype=np.uint8), iterations=1)
    contours, _ = cv2.findContours(thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    candidates = []
    for cnt in contours:
        x, y, w, h = cv2.boundingRect(cnt)
        box = (x, y, x + w, y + h)
        if _valid_panel(box, sw, sh):
            candidates.append(box)

    if not candidates:
        candidates = [(0, 0, sw, sh)]

    expanded = []
    page_area = float(sw * sh)
    for box in candidates:
        if len(candidates) == 1 or _area(box) > page_area * 0.70:
            expanded.extend(_split_by_gutters(gray, box, sw, sh))
        else:
            expanded.append(box)

    panels = _dedupe_and_deoverlap(expanded, sw, sh)
    if len(panels) < 2:
        return [(0, 0, orig_w, orig_h)]

    if scale < 1.0:
        inv = 1.0 / scale
        normalized = []
        for x1, y1, x2, y2 in panels:
            nx1 = max(0, min(orig_w - 1, int(round(x1 * inv))))
            ny1 = max(0, min(orig_h - 1, int(round(y1 * inv))))
            nx2 = max(nx1 + 1, min(orig_w, int(round(x2 * inv))))
            ny2 = max(ny1 + 1, min(orig_h, int(round(y2 * inv))))
            normalized.append((nx1, ny1, nx2, ny2))
        panels = normalized
    return panels


def _find_xy_cut(panels, axis):
    """Find a clean guillotine split coordinate separating panels along 'y' or 'x' with 10% tolerance."""
    lo_idx, hi_idx = (1, 3) if axis == "y" else (0, 2)
    coords = sorted({p[hi_idx] for p in panels} | {p[lo_idx] for p in panels})
    for cut in coords:
        first, second = [], []
        crossed = False
        for p in panels:
            span = max(1.0, float(p[hi_idx] - p[lo_idx]))
            tol = span * 0.10
            if p[hi_idx] <= cut + tol:
                first.append(p)
            elif p[lo_idx] >= cut - tol:
                second.append(p)
            else:
                crossed = True
                break
        if not crossed and first and second:
            return first, second
    return None


def _band_fallback_sort(panels, direction):
    remaining = sorted(panels, key=lambda p: p[1])
    avg_h = max(10.0, float(np.mean([p[3] - p[1] for p in remaining])))
    y_thr = max(10.0, avg_h * 0.30)
    ordered = []
    while remaining:
        base_y = remaining[0][1]
        row, next_rem = [], []
        for p in remaining:
            if abs(p[1] - base_y) <= y_thr:
                row.append(p)
            else:
                next_rem.append(p)
        row.sort(key=lambda p: -p[0] if direction == "rtl" else p[0])
        ordered.extend(row)
        remaining = next_rem
    return ordered


def sort_panels(panels, direction):
    """Sort panels into reading order via recursive XY-cut decomposition (supports stacked columns)."""
    if len(panels) <= 1:
        return list(panels)
    h_split = _find_xy_cut(panels, "y")
    if h_split is not None:
        top, bottom = h_split
        return sort_panels(top, direction) + sort_panels(bottom, direction)
    v_split = _find_xy_cut(panels, "x")
    if v_split is not None:
        left, right = v_split
        if direction == "rtl":
            return sort_panels(right, direction) + sort_panels(left, direction)
        return sort_panels(left, direction) + sort_panels(right, direction)
    return _band_fallback_sort(panels, direction)


def _sort_group(blocks, direction, width, height):
    if len(blocks) <= 1:
        return list(blocks)

    def center(blk):
        l, t, r, b = blk["box"]
        return ((l + r) * 0.5 * width / 1000.0, (t + b) * 0.5 * height / 1000.0)

    def dims(blk):
        l, t, r, b = blk["box"]
        return (max(1.0, (r - l) * width / 1000.0), max(1.0, (b - t) * height / 1000.0))

    centers = [center(blk) for blk in blocks]
    xs = [c[0] for c in centers]
    ys = [c[1] for c in centers]
    x_std = float(np.std(xs))
    y_std = float(np.std(ys))
    widths_px = [dims(blk)[0] for blk in blocks]
    heights_px = [dims(blk)[1] for blk in blocks]

    if direction == "rtl":
        column_first = not (y_std > x_std * 1.25)
    else:
        column_first = x_std > y_std * 1.25

    items = list(zip(blocks, centers))
    ordered = []
    if column_first:
        gap_thr = max(15.0, float(statistics.median(widths_px)) * 0.45)
        items.sort(key=lambda item: -item[1][0] if direction == "rtl" else item[1][0])
        band, prev_x = [], None
        for item in items:
            cx = item[1][0]
            if prev_x is not None and abs(cx - prev_x) > gap_thr:
                band.sort(key=lambda entry: entry[1][1])
                ordered.extend(entry[0] for entry in band)
                band = []
            band.append(item)
            prev_x = cx
        if band:
            band.sort(key=lambda entry: entry[1][1])
            ordered.extend(entry[0] for entry in band)
    else:
        gap_thr = max(15.0, float(statistics.median(heights_px)) * 0.45)
        items.sort(key=lambda item: item[1][1])
        band, prev_y = [], None
        for item in items:
            cy = item[1][1]
            if prev_y is not None and abs(cy - prev_y) > gap_thr:
                band.sort(key=lambda entry: -entry[1][0] if direction == "rtl" else entry[1][0])
                ordered.extend(entry[0] for entry in band)
                band = []
            band.append(item)
            prev_y = cy
        if band:
            band.sort(key=lambda entry: -entry[1][0] if direction == "rtl" else entry[1][0])
            ordered.extend(entry[0] for entry in band)
    return ordered


def sort_blocks_by_panels(blocks, rgb, direction):
    """Order dialogue blocks by panel reading order first, then within each panel."""
    if len(blocks) <= 1:
        return list(blocks)
    h, w = rgb.shape[:2]
    try:
        panels = sort_panels(detect_panels(rgb), direction)
        if len(panels) <= 1:
            return _sort_group(blocks, direction, w, h)
        grouped = {idx: [] for idx in range(len(panels))}
        for blk in blocks:
            l, t, r, b = blk["box"]
            cx = (l + r) * 0.5 * w / 1000.0
            cy = (t + b) * 0.5 * h / 1000.0
            containing = [
                ( _area(p), idx )
                for idx, p in enumerate(panels)
                if p[0] <= cx <= p[2] and p[1] <= cy <= p[3]
            ]
            if containing:
                panel_idx = min(containing)[1]
            else:
                panel_idx = min(
                    range(len(panels)),
                    key=lambda idx: max(panels[idx][0] - cx, 0.0, cx - panels[idx][2]) ** 2
                    + max(panels[idx][1] - cy, 0.0, cy - panels[idx][3]) ** 2,
                )
            grouped[panel_idx].append(blk)
        result = []
        for idx in range(len(panels)):
            if grouped[idx]:
                result.extend(_sort_group(grouped[idx], direction, w, h))
        return result
    except Exception:
        return _sort_group(blocks, direction, w, h)
