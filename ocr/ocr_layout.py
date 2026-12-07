"""Group OCR fragments into dialogue, independently of physical line breaks."""
import math
import re
import statistics
import cv2
import numpy as np
from ocr_panels import sort_blocks_by_panels

CJK = r"\u3040-\u30ff\u3400-\u9fff"


def width(line):
    return line["right"] - line["left"]


def height(line):
    return line["bottom"] - line["top"]


def overlap(a, b, axis):
    start, end = ("left", "right") if axis == "x" else ("top", "bottom")
    denom = max(1e-6, min(a[end] - a[start], b[end] - b[start]))
    return max(0.0, min(a[end], b[end]) - max(a[start], b[start])) / denom


def clusters(lines, axis):
    start, end = ("left", "right") if axis == "x" else ("top", "bottom")
    groups = []
    for line in sorted(lines, key=lambda item: (item[start] + item[end]) / 2):
        center = (line[start] + line[end]) / 2
        match = next((group for group in groups if abs(center - statistics.median((item[start] + item[end]) / 2 for item in group)) <= min(line[end] - line[start], statistics.median(item[end] - item[start] for item in group)) * .55), None)
        if match is None:
            groups.append([line])
        else:
            match.append(line)
    return groups


def vertical_layout(lines):
    tall = sum(width(line) * height(line) for line in lines if height(line) > width(line) * 1.3)
    wide = sum(width(line) * height(line) for line in lines if width(line) > height(line) * 1.3)
    if tall or wide:
        return tall > wide
    span = max(line["bottom"] for line in lines) - min(line["top"] for line in lines)
    return len(lines) > 1 and span > statistics.median(width(line) for line in lines) * 1.6 and any(len(group) > 1 for group in clusters(lines, "x"))


def order_lines(lines, direction, vertical=False):
    if vertical:
        columns = clusters(lines, "x")
        columns.sort(key=lambda column: statistics.median((line["left"] + line["right"]) / 2 for line in column), reverse=direction == "rtl")
        return [line for column in columns for line in sorted(column, key=lambda item: item["top"])]
    rows = clusters(lines, "y")
    rows.sort(key=lambda row: statistics.median(line["top"] for line in row))
    return [line for row in rows for line in sorted(row, key=lambda item: item["left"])]


def without_furigana(lines):
    result = []
    for line in lines:
        kana = re.fullmatch(r"[\u3040-\u30ff\sー]+", line["source"])
        matches = [main for main in lines if main is not line and kana and (
            width(line) < width(main) * .55 and height(line) < height(main) * .9
            and re.search(r"[\u3400-\u9fff]", main["source"])
            and main["right"] - width(main) * .2 <= line["left"] <= main["right"] + width(main) * .8
            and overlap(line, main, "y") >= .75
        )]
        ruby = bool(matches)
        if ruby and line.get("points"):
            main = min(matches, key=lambda main: abs(main["right"] - line["left"]))
            main.setdefault("rubyPoints", []).append(line["points"])
        if not ruby:
            result.append(line)
    return result


def clear_corridor(mask, a, b, axis):
    if axis == "x":
        left, right = sorted((a, b), key=lambda line: line["left"])
        x1, x2 = left["right"], right["left"]
        if x2 - x1 < 2:
            middle = (x1 + x2) / 2
            x1, x2 = middle - 1, middle + 1
        y1, y2 = max(a["top"], b["top"]), min(a["bottom"], b["bottom"])
    else:
        top, bottom = sorted((a, b), key=lambda line: line["top"])
        y1, y2 = top["bottom"], bottom["top"]
        if y2 - y1 < 2:
            middle = (y1 + y2) / 2
            y1, y2 = middle - 1, middle + 1
        x1, x2 = max(a["left"], b["left"]), min(a["right"], b["right"])
    patch = mask[max(0, math.floor(y1)):math.ceil(y2), max(0, math.floor(x1)):math.ceil(x2)]
    if not patch.size or patch.mean() < .7:
        return False
    # A panel or bubble outline is a continuous dark separator, even when thin.
    darkness = 1 - patch.mean(axis=0 if axis == "x" else 1)
    return float(np.max(darkness)) < .65


def _line_on_mask(mask, line):
    h, w = mask.shape[:2]
    y1, y2 = max(0, math.floor(line["top"]) - 3), min(h, math.ceil(line["bottom"]) + 3)
    x1, x2 = max(0, math.floor(line["left"]) - 3), min(w, math.ceil(line["right"]) + 3)
    patch = mask[y1:y2, x1:x2]
    return bool(patch.size and patch.mean() >= 0.4)


def neighboring(a, b, white_mask, dark_mask=None):
    if a["bubble"] and b["bubble"]:
        return a["bubble"] == b["bubble"]
    if max(a["fontSize"], b["fontSize"]) / max(1.0, min(a["fontSize"], b["fontSize"])) > 2.2:
        return False
    angle_diff = abs(a["angle"] - b["angle"])
    if min(angle_diff, 90.0 - angle_diff) > 25.0:
        return False
    mask = white_mask
    if dark_mask is not None and (a["bubbleKind"] == "dark" or b["bubbleKind"] == "dark" or (
        a["bubble"] == 0 and b["bubble"] == 0 and _line_on_mask(dark_mask, a) and _line_on_mask(dark_mask, b)
    )):
        mask = dark_mask
    xgap = max(a["left"], b["left"]) - min(a["right"], b["right"])
    ygap = max(a["top"], b["top"]) - min(a["bottom"], b["bottom"])
    vertical = all(width(line) <= height(line) * 1.3 for line in (a, b))
    horizontal = all(height(line) <= width(line) * 1.3 for line in (a, b))
    if vertical and overlap(a, b, "x") >= .55 and 0 <= ygap <= min(width(a), width(b)) * 1.5:
        return clear_corridor(mask, a, b, "y")
    if vertical and any(height(line) > width(line) * 1.3 for line in (a, b)) and overlap(a, b, "y") >= .55 and xgap <= min(width(a), width(b)) * 1.1:
        return clear_corridor(mask, a, b, "x")
    if horizontal and overlap(a, b, "y") >= .6 and 0 <= xgap <= min(height(a), height(b)) * .9:
        return clear_corridor(mask, a, b, "x")
    if horizontal and overlap(a, b, "x") >= .55 and 0 <= ygap <= min(height(a), height(b)) * 1.3:
        return clear_corridor(mask, a, b, "y")
    return False


def _line_metrics(points):
    pts = np.asarray(points, dtype=float)
    if pts.shape[0] < 4:
        return 12.0, 0.0
    v_top = pts[1] - pts[0]
    v_left = pts[3] - pts[0]
    n_top = float(np.linalg.norm(v_top))
    n_left = float(np.linalg.norm(v_left))
    font_size = max(1.0, min(n_top, n_left))
    vec = v_top if n_top >= n_left else v_left
    raw_deg = math.degrees(math.atan2(vec[1], vec[0]))
    angle = ((raw_deg + 45.0) % 90.0) - 45.0
    return font_size, angle


def _rect_distance(a, b):
    xgap = max(0.0, max(a["left"], b["left"]) - min(a["right"], b["right"]))
    ygap = max(0.0, max(a["top"], b["top"]) - min(a["bottom"], b["bottom"]))
    return math.hypot(xgap, ygap)


def a_b_too_far(a, b):
    if a["bubble"] and b["bubble"]:
        return a["bubble"] != b["bubble"]
    limit = max(min(width(a), width(b)) * 1.6, min(height(a), height(b)) * 1.6) + 2.0
    if max(a["left"], b["left"]) - min(a["right"], b["right"]) > limit:
        return True
    if max(a["top"], b["top"]) - min(a["bottom"], b["bottom"]) > limit:
        return True
    return False


def split_unbounded_group(group):
    """Use Kruskal MST outlier cutting to split unrelated adjacent unbounded captions."""
    if len(group) < 3 or not all(line["bubble"] == 0 for line in group):
        return [group]
    n = len(group)
    edges = []
    for i in range(n):
        for j in range(i + 1, n):
            edges.append((_rect_distance(group[i], group[j]), i, j))
    edges.sort(key=lambda item: item[0])

    parents = list(range(n))

    def find(idx):
        while parents[idx] != idx:
            parents[idx] = parents[parents[idx]]
            idx = parents[idx]
        return idx

    mst = []
    for dist, u, v in edges:
        ru, rv = find(u), find(v)
        if ru != rv:
            parents[ru] = rv
            mst.append((dist, u, v))
            if len(mst) == n - 1:
                break

    if len(mst) < 2:
        return [group]
    mst.sort(key=lambda item: item[0], reverse=True)
    weights = [item[0] for item in mst]
    rest = weights[1:]
    mean_rest = statistics.mean(rest)
    std_rest = statistics.pstdev(rest)
    mean_fs = statistics.mean(line["fontSize"] for line in group)
    if not (weights[0] > mean_rest + 2.0 * max(std_rest, 2.0) and weights[0] > 1.8 * mean_fs and weights[0] > 2.2 * max(mean_rest, 1.0)):
        return [group]

    adj = [[] for _ in range(n)]
    for _, u, v in mst[1:]:
        adj[u].append(v)
        adj[v].append(u)
    visited = [False] * n
    parts = []
    for start in range(n):
        if visited[start]:
            continue
        stack, comp = [start], []
        visited[start] = True
        while stack:
            cur = stack.pop()
            comp.append(group[cur])
            for nxt in adj[cur]:
                if not visited[nxt]:
                    visited[nxt] = True
                    stack.append(nxt)
        parts.extend(split_unbounded_group(comp))
    return parts


def _find_enclosed_component(labels, stats, left, top, right, bottom, page_width, page_height, is_dark=False):
    patch = labels[int(top):math.ceil(bottom), int(left):math.ceil(right)]
    ids, counts = np.unique(patch[patch > 0], return_counts=True)
    if not len(ids):
        # Tight OCR boxes may contain only ink. Look just outside the ink before rejecting a closed bubble.
        patch = labels[max(0, int(top) - 3):min(page_height, math.ceil(bottom) + 3), max(0, int(left) - 3):min(page_width, math.ceil(right) + 3)]
        ids, counts = np.unique(patch[patch > 0], return_counts=True)
    component = int(ids[np.argmax(counts)]) if len(ids) else 0
    if not component:
        return 0
    x, y, w, h, area = stats[component]
    line_w, line_h = max(1.0, right - left), max(1.0, bottom - top)
    enclosed = x > 0 and y > 0 and x + w < page_width and y + h < page_height
    if not (enclosed and w * h < page_width * page_height * .25 and area > w * h * .35):
        return 0
    if is_dark:
        # A dark bubble must surround the text box rather than matching a solid dark ink blob.
        return component if (area > line_w * line_h * 1.35 and w >= line_w + 6 and h >= line_h + 6) else 0
    # A white bubble must extend beyond the text box itself (not just a white text glyph on a dark bubble).
    if not (w >= line_w + 4 or h >= line_h + 4):
        return 0
    return component if area > line_w * line_h * .35 else 0


def join_dialogue(lines, language):
    if language not in ("ja", "zh-Hans", "zh-Hant"):
        return "\n".join(line["source"] for line in lines)
    text = ""
    for line in lines:
        part = re.sub(rf"(?<=[{CJK}])\s+(?=[{CJK}])", "", line["source"])
        separator = " " if text and re.search(r"[A-Za-z0-9]$", text) and re.match(r"[A-Za-z0-9]", part) else ""
        text += separator + part
    return text


def result_blocks(result, image, direction, language=None, raw_mask=None, inpainter="auto", execution_provider="auto"):
    import ocr_inpaint
    from ocr_typesetting import bubble_geometry
    if result.boxes is None or not result.txts:
        return []
    if raw_mask is None:
        raw_mask = getattr(result, "raw_mask", None)
    if isinstance(image, np.ndarray):
        rgb = image
        page_height, page_width = rgb.shape[:2]
    else:
        page_width, page_height = image.size
        rgb = np.asarray(image)
    if page_width < 1 or page_height < 1:
        return []
    ch_r, ch_g, ch_b = cv2.split(rgb)
    min_ch = cv2.min(cv2.min(ch_r, ch_g), ch_b)
    max_ch = cv2.max(cv2.max(ch_r, ch_g), ch_b)
    _, raw_white = cv2.threshold(min_ch, 209, 1, cv2.THRESH_BINARY)
    # Seal tiny white gaps in outlines caused by JPEG noise and anti-aliasing.
    kernel3 = np.ones((3, 3), dtype=np.uint8)
    white_mask = cv2.morphologyEx(raw_white, cv2.MORPH_OPEN, kernel3)
    _, white_labels, white_stats, _ = cv2.connectedComponentsWithStats(white_mask, connectivity=8)

    _, raw_dark = cv2.threshold(max_ch, 50, 1, cv2.THRESH_BINARY_INV)
    dark_mask = cv2.morphologyEx(raw_dark, cv2.MORPH_OPEN, kernel3)
    _, dark_labels, dark_stats, _ = cv2.connectedComponentsWithStats(dark_mask, connectivity=8)

    lines = []
    for points, text, score in zip(result.boxes, result.txts, result.scores):
        if not text.strip() or len(text) > 4000 or not math.isfinite(float(score)):
            continue
        left = max(0, min(page_width - 1, float(np.min(points[:, 0]))))
        top = max(0, min(page_height - 1, float(np.min(points[:, 1]))))
        right = max(left + 1, min(page_width, float(np.max(points[:, 0]))))
        bottom = max(top + 1, min(page_height, float(np.max(points[:, 1]))))

        white_comp = _find_enclosed_component(white_labels, white_stats, left, top, right, bottom, page_width, page_height, is_dark=False)
        if white_comp:
            bubble_id, bubble_kind = white_comp, "white"
        else:
            dark_comp = _find_enclosed_component(dark_labels, dark_stats, left, top, right, bottom, page_width, page_height, is_dark=True)
            if dark_comp:
                bubble_id, bubble_kind = -dark_comp, "dark"
            else:
                bubble_id, bubble_kind = 0, None

        font_size, angle = _line_metrics(points)
        lines.append({
            "source": text.strip(),
            "left": left,
            "top": top,
            "right": right,
            "bottom": bottom,
            "score": float(score),
            "bubble": bubble_id,
            "bubbleKind": bubble_kind,
            "fontSize": font_size,
            "angle": angle,
            "points": points.tolist(),
        })
    if language == "ja":
        lines = without_furigana(lines)
    if len(lines) > 1500:
        raise ValueError("Too many OCR fragments; select a smaller area")
    parents = list(range(len(lines)))
    bubble_ids = [{line["bubble"]} if line["bubble"] else set() for line in lines]

    def find(index):
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    for index, line in enumerate(lines):
        for other in range(index):
            if find(index) == find(other):
                continue
            other_line = lines[other]
            if a_b_too_far(line, other_line):
                continue
            if neighboring(line, other_line, white_mask, dark_mask):
                left_idx, right_idx = find(index), find(other)
                if bubble_ids[left_idx] and bubble_ids[right_idx] and bubble_ids[left_idx] != bubble_ids[right_idx]:
                    continue
                parents[left_idx] = right_idx
                bubble_ids[right_idx].update(bubble_ids[left_idx])

    raw_groups = {}
    for index, line in enumerate(lines):
        raw_groups.setdefault(find(index), []).append(line)

    final_groups = []
    for group in raw_groups.values():
        final_groups.extend(split_unbounded_group(group))

    lama_active = inpainter in ("auto", "lama") and (ocr_inpaint.get_lama_session(execution_provider=execution_provider) is not None)
    patch_budget = {"remaining": 360_000 if lama_active else 180_000, "lama_remaining": 8 if lama_active else 0}
    blocks = []
    for group in final_groups:
        vertical = vertical_layout(group)
        text_direction = "rtl" if vertical and language in ("ja", "zh-Hans", "zh-Hant") else direction
        group = order_lines(group, text_direction, vertical)
        source = join_dialogue(group, language)
        if len(source) > 4000:
            raise ValueError("Too much text in a bubble; select a smaller region")
        rad_angles = [math.radians(line["angle"] * 4.0) for line in group]
        block_angle = math.degrees(math.atan2(sum(math.sin(r) for r in rad_angles), sum(math.cos(r) for r in rad_angles))) / 4.0
        if abs(block_angle) < 3.0:
            block_angle = 0.0
        bx1 = max(0, min(999, math.floor(min(line["left"] for line in group) / page_width * 1000)))
        by1 = max(0, min(999, math.floor(min(line["top"] for line in group) / page_height * 1000)))
        bx2 = max(bx1 + 1, min(1000, math.ceil(max(line["right"] for line in group) / page_width * 1000)))
        by2 = max(by1 + 1, min(1000, math.ceil(max(line["bottom"] for line in group) / page_height * 1000)))
        blocks.append({
            "source": source,
            "box": [bx1, by1, bx2, by2],
            "uncertain": any(line["score"] < .8 for line in group),
            "typesetting": bubble_geometry(
                group, rgb, white_labels, dark_labels=dark_labels,
                vertical=vertical, angle=block_angle, patch_budget=patch_budget,
                raw_mask=raw_mask, inpainter=inpainter, execution_provider=execution_provider,
                white_stats=white_stats, dark_stats=dark_stats,
            ),
        })
    blocks = sort_blocks_by_panels(blocks, rgb, direction)
    if len(blocks) > 200:
        raise ValueError("Too many text regions; select a smaller area")
    return blocks
