"""Bench B: real Python OCR / layout / typesetting / CTD postprocessing baseline (no mocks)."""
import base64
import io
import statistics
import time
import tracemalloc
from pathlib import Path
from types import SimpleNamespace
import numpy as np
from PIL import Image, ImageDraw
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "ocr"))

import ocr_ctd
import ocr_layout
import ocr_server


def percentile(values, p):
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * p))))
    return ordered[idx]


def make_synthetic_manga_page(w=1600, h=2400, bubbles=20):
    img = Image.new("RGB", (w, h), (225, 225, 225))
    draw = ImageDraw.Draw(img)
    boxes, txts, scores = [], [], []
    cols = 4
    rows = (bubbles + cols - 1) // cols
    cell_w = w // cols
    cell_h = h // rows
    for i in range(bubbles):
        r, c = divmod(i, cols)
        cx = c * cell_w + cell_w // 2
        cy = r * cell_h + cell_h // 2
        bw, bh = 260, 320
        x1, y1, x2, y2 = cx - bw // 2, cy - bh // 2, cx + bw // 2, cy + bh // 2
        if i % 3 == 0:
            # Gradient bubble to trigger inpaint/TELEA path
            for dy in range(bh):
                shade = 195 + int(45 * dy / max(1, bh - 1))
                draw.line([(x1, y1 + dy), (x2, y1 + dy)], fill=(shade, shade - 5, shade - 10))
            draw.ellipse((x1, y1, x2, y2), outline=(15, 15, 15), width=4)
        else:
            draw.ellipse((x1, y1, x2, y2), fill=(252, 252, 252), outline=(15, 15, 15), width=4)
        # Draw dark strokes inside bubble
        tx1, ty1, tx2, ty2 = cx - 40, cy - 80, cx + 40, cy + 80
        for k in range(4):
            yy = ty1 + 20 + k * 35
            draw.line([(tx1 + 10, yy), (tx2 - 10, yy)], fill=(20, 20, 20), width=5)
        boxes.append([[tx1, ty1], [tx2, ty1], [tx2, ty2], [tx1, ty2]])
        txts.append(f"テスト台詞{i}")
        scores.append(0.95)
    res = SimpleNamespace(boxes=np.asarray(boxes, dtype=np.float32), txts=txts, scores=scores)
    return img, res


def bench_b1_layout_typesetting():
    img, res = make_synthetic_manga_page(1600, 2400, 20)
    rgb = np.asarray(img)
    times = []
    tracemalloc.start()
    for _ in range(5):
        t0 = time.perf_counter()
        blocks = ocr_layout.result_blocks(res, img, "rtl", "ja", inpainter="telea")
        times.append((time.perf_counter() - t0) * 1000.0)
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    print(f"BENCH_B1 result_blocks+typesetting (1600x2400, 20 bubbles, N=5): mean={statistics.mean(times):.2f}ms p95={percentile(times, 0.95):.2f}ms blocks={len(blocks)} peak_py_mem={peak / (1024*1024):.2f}MB")


def bench_b2_ctd_postprocess():
    # 500x500 prob map with 50 blobs -> boxes_from_prob_map + refine_ctd_mask on 10 polys
    prob = np.zeros((512, 512), dtype=np.float32)
    polys = []
    for r in range(5):
        for c in range(10):
            x1, y1 = 15 + c * 48, 20 + r * 95
            x2, y2 = x1 + 28, y1 + 60
            prob[y1:y2, x1:x2] = 0.9
            if len(polys) < 10:
                polys.append([[x1 * 3, y1 * 4], [x2 * 3, y1 * 4], [x2 * 3, y2 * 4], [x1 * 3, y2 * 4]])
    rgb = np.full((2048, 1536, 3), 240, dtype=np.uint8)
    raw_mask = np.zeros((2048, 1536), dtype=np.uint8)
    for poly in polys:
        x1, y1 = poly[0]
        x2, y2 = poly[2]
        rgb[y1+5:y2-5, x1+5:x2-5] = 20
        raw_mask[y1:y2, x1:x2] = 220

    t_box, t_ref = [], []
    tracemalloc.start()
    for _ in range(10):
        t0 = time.perf_counter()
        boxes, _ = ocr_ctd.boxes_from_prob_map(prob, 1536, 2048)
        t_box.append((time.perf_counter() - t0) * 1000.0)
        t1 = time.perf_counter()
        refined = ocr_ctd.refine_ctd_mask(rgb, raw_mask, polys)
        t_ref.append((time.perf_counter() - t1) * 1000.0)
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    print(f"BENCH_B2a boxes_from_prob_map (50 blobs, N=10): mean={statistics.mean(t_box):.2f}ms p95={percentile(t_box, 0.95):.2f}ms count={len(boxes)}")
    print(f"BENCH_B2b refine_ctd_mask (1536x2048, 10 polys, N=10): mean={statistics.mean(t_ref):.2f}ms p95={percentile(t_ref, 0.95):.2f}ms nonzero={int(np.count_nonzero(refined))} peak_py_mem={peak / (1024*1024):.2f}MB")


def bench_b3_real_page_e2e():
    sample = ROOT / "testdata" / "蓝锁 第001话" / "1.jpg"
    if not sample.exists():
        print("BENCH_B3 skipped: testdata missing")
        return
    pil = Image.open(sample).convert("RGB")
    buf = io.BytesIO()
    pil.save(buf, format="JPEG", quality=92)
    data_url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    body = {"image": data_url, "language": "ja", "readingDirection": "rtl", "detector": "rapidocr", "inpainter": "telea", "executionProvider": "cpu"}
    # Warm up engine
    ocr_server.recognize(body)
    dec_t, e2e_t = [], []
    tracemalloc.start()
    for _ in range(3):
        td = time.perf_counter()
        _ = ocr_server.decode_image(data_url)
        dec_t.append((time.perf_counter() - td) * 1000.0)
        t0 = time.perf_counter()
        out = ocr_server.recognize(body)
        e2e_t.append((time.perf_counter() - t0) * 1000.0)
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    print(f"BENCH_B3 real recognize(1.jpg, {pil.width}x{pil.height}, N=3): decode_mean={statistics.mean(dec_t):.2f}ms e2e_mean={statistics.mean(e2e_t):.2f}ms e2e_p95={percentile(e2e_t, 0.95):.2f}ms blocks={len(out['blocks'])} peak_py_mem={peak / (1024*1024):.2f}MB")


if __name__ == "__main__":
    bench_b1_layout_typesetting()
    bench_b2_ctd_postprocess()
    bench_b3_real_page_e2e()
