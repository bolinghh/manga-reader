"""Property-based tests (Hypothesis) for Python OCR geometry, layout, panels, and preprocessing invariants."""
import math
import unittest
from types import SimpleNamespace
import numpy as np
from PIL import Image, ImageDraw
from hypothesis import given, settings, strategies as st

import ocr_ctd
import ocr_layout
import ocr_panels
import ocr_preprocess
import ocr_typesetting


class OcrPropertyTests(unittest.TestCase):
    @settings(max_examples=80, deadline=None)
    @given(
        length=st.integers(min_value=0, max_value=8000),
        tile_size=st.integers(min_value=100, max_value=1600),
        overlap=st.integers(min_value=0, max_value=300),
    )
    def test_compute_tiles_covers_entire_span_and_bounds(self, length, tile_size, overlap):
        overlap = min(overlap, tile_size - 1)
        tiles = ocr_preprocess._compute_tiles(length, tile_size, overlap)
        if length == 0:
            self.assertEqual(tiles, [])
            return
        self.assertGreaterEqual(len(tiles), 1)
        self.assertEqual(tiles[0][0], 0)
        self.assertEqual(tiles[-1][1], length)
        for s, e in tiles:
            self.assertGreaterEqual(s, 0)
            self.assertLessEqual(e, length)
            self.assertGreater(e, s)
        for (s1, e1), (s2, e2) in zip(tiles, tiles[1:]):
            self.assertLessEqual(s2, e1)
            self.assertGreater(e2, e1)

    @settings(max_examples=60, deadline=None)
    @given(
        w=st.integers(min_value=8, max_value=320),
        h=st.integers(min_value=8, max_value=320),
        bx1=st.floats(min_value=-50, max_value=700, allow_nan=False, allow_infinity=False),
        by1=st.floats(min_value=-50, max_value=700, allow_nan=False, allow_infinity=False),
        bw=st.floats(min_value=0.0, max_value=400, allow_nan=False, allow_infinity=False),
        bh=st.floats(min_value=0.0, max_value=400, allow_nan=False, allow_infinity=False),
    )
    def test_pad_unpad_closes_within_original_bounds(self, w, h, bx1, by1, bw, bh):
        rgb = np.full((h, w, 3), 240, dtype=np.uint8)
        padded, px, py = ocr_preprocess.pad_small_image(rgb, min_side=400)
        self.assertGreaterEqual(padded.shape[0], max(h, 400))
        self.assertGreaterEqual(padded.shape[1], max(w, 400))
        box = np.array([[bx1, by1], [bx1 + bw, by1], [bx1 + bw, by1 + bh], [bx1, by1 + bh]], dtype=np.float32)
        res = SimpleNamespace(boxes=np.array([box]), txts=["テスト"], scores=[0.9])
        unpadded = ocr_preprocess.unpad_result(res, px, py, w, h)
        if unpadded.boxes is not None:
            for b in unpadded.boxes:
                self.assertTrue(np.all(b[:, 0] >= 0.0) and np.all(b[:, 0] <= float(w)))
                self.assertTrue(np.all(b[:, 1] >= 0.0) and np.all(b[:, 1] <= float(h)))
                self.assertGreaterEqual(float(np.max(b[:, 0]) - np.min(b[:, 0])), 1.0)
                self.assertGreaterEqual(float(np.max(b[:, 1]) - np.min(b[:, 1])), 1.0)

    @settings(max_examples=50, deadline=None)
    @given(
        w=st.integers(min_value=120, max_value=240),
        h=st.integers(min_value=1800, max_value=2600),
    )
    def test_slice_and_recognize_bounds_on_extreme_webtoon_strips(self, w, h):
        rgb = np.full((h, w, 3), 255, dtype=np.uint8)
        def fake_engine(arr):
            th, tw = arr.shape[:2]
            # Deliberately emit a box slightly outside tile bounds to test clipping
            box = np.array([[-5.0, -5.0], [tw + 5.0, -5.0], [tw + 5.0, 40.0], [-5.0, 40.0]], dtype=np.float32)
            return SimpleNamespace(boxes=np.array([box]), txts=["セリフ"], scores=[0.92])
        res = ocr_preprocess.slice_and_recognize(fake_engine, rgb)
        self.assertIsNotNone(res.boxes)
        for b in res.boxes:
            self.assertTrue(np.all(b[:, 0] >= 0.0) and np.all(b[:, 0] <= float(w)))
            self.assertTrue(np.all(b[:, 1] >= 0.0) and np.all(b[:, 1] <= float(h)))

    @settings(max_examples=80, deadline=None)
    @given(
        a_angle=st.floats(min_value=-45.0, max_value=45.0, allow_nan=False, allow_infinity=False),
        delta=st.floats(min_value=-8.0, max_value=8.0, allow_nan=False, allow_infinity=False),
        zero_width=st.booleans(),
    )
    def test_layout_overlap_and_circular_angle_invariants(self, a_angle, delta, zero_width):
        a = {"left": 10.0, "top": 10.0, "right": 10.0 if zero_width else 40.0, "bottom": 50.0, "bubble": 0, "bubbleKind": None, "fontSize": 20.0, "angle": a_angle}
        b = {"left": 12.0, "top": 55.0, "right": 38.0, "bottom": 95.0, "bubble": 0, "bubbleKind": None, "fontSize": 20.0, "angle": ((a_angle + delta + 45.0) % 90.0) - 45.0}
        # Must never raise ZeroDivisionError
        ov_x = ocr_layout.overlap(a, b, "x")
        self.assertGreaterEqual(ov_x, 0.0)
        # Wrapped angles across +-45 deg boundary stay close modulo 90
        mask = np.ones((120, 120), dtype=np.uint8)
        if not zero_width:
            self.assertTrue(ocr_layout.neighboring(a, b, mask))

    @settings(max_examples=50, deadline=None)
    @given(
        w=st.integers(min_value=64, max_value=500),
        h=st.integers(min_value=64, max_value=500),
        n_boxes=st.integers(min_value=0, max_value=12),
        direction=st.sampled_from(["rtl", "ltr"]),
        data=st.data(),
    )
    def test_result_blocks_coordinates_always_closed_and_ordered(self, w, h, n_boxes, direction, data):
        img = Image.new("RGB", (w, h), "gray")
        ImageDraw.Draw(img).ellipse((8, 8, w - 8, h - 8), fill="white", outline="black", width=2)
        boxes, txts, scores = [], [], []
        for i in range(n_boxes):
            x1 = data.draw(st.floats(min_value=-20, max_value=w + 20, allow_nan=False, allow_infinity=False))
            y1 = data.draw(st.floats(min_value=-20, max_value=h + 20, allow_nan=False, allow_infinity=False))
            bw = data.draw(st.floats(min_value=4, max_value=max(8, w // 2), allow_nan=False, allow_infinity=False))
            bh = data.draw(st.floats(min_value=4, max_value=max(8, h // 2), allow_nan=False, allow_infinity=False))
            boxes.append([[x1, y1], [x1 + bw, y1], [x1 + bw, y1 + bh], [x1, y1 + bh]])
            txts.append(f"T{i}")
            scores.append(0.9)
        res = SimpleNamespace(boxes=np.asarray(boxes, dtype=np.float32) if boxes else None, txts=txts, scores=scores)
        blocks = ocr_layout.result_blocks(res, img, direction, "ja", inpainter="telea")
        for blk in blocks:
            l, t, r, b = blk["box"]
            self.assertTrue(0 <= l < r <= 1000)
            self.assertTrue(0 <= t < b <= 1000)
            ts = blk["typesetting"]
            if ts.get("safe"):
                lx, ty, rx, by = ts["layoutBox"]
                self.assertTrue(0.0 <= lx < rx <= 1000.0)
                self.assertTrue(0.0 <= ty < by <= 1000.0)
                for poly in ts["textPolygons"]:
                    for px, py in poly:
                        self.assertTrue(0.0 <= px <= 1000.0 and 0.0 <= py <= 1000.0)
                for px, py in ts["bubblePolygon"]:
                    self.assertTrue(0.0 <= px <= 1000.0 and 0.0 <= py <= 1000.0)

    @settings(max_examples=60, deadline=None)
    @given(
        w=st.integers(min_value=12, max_value=160),
        h=st.integers(min_value=12, max_value=160),
        pad=st.integers(min_value=2, max_value=10),
    )
    def test_compute_layout_box_contained_inside_interior(self, w, h, pad):
        if pad * 2 + 2 >= min(w, h):
            pad = 2
        interior = np.zeros((h, w), dtype=np.uint8)
        interior[pad:h - pad, pad:w - pad] = 1
        contours, _ = cv2.findContours(interior, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE) if False else (__import__("cv2").findContours(interior, __import__("cv2").RETR_EXTERNAL, __import__("cv2").CHAIN_APPROX_SIMPLE))
        box = ocr_typesetting._compute_layout_box(interior, contours[0], w, h)
        l, t, r, b = box
        self.assertTrue(0.0 <= l < r <= 1000.0)
        self.assertTrue(0.0 <= t < b <= 1000.0)

    @settings(max_examples=60, deadline=None)
    @given(
        n=st.integers(min_value=0, max_value=16),
        direction=st.sampled_from(["rtl", "ltr"]),
        w=st.integers(min_value=400, max_value=1800),
        h=st.integers(min_value=400, max_value=2400),
        data=st.data(),
    )
    def test_panel_sorting_is_bijection_and_panels_non_degenerate(self, n, direction, w, h, data):
        rgb = np.full((h, w, 3), 255, dtype=np.uint8)
        # Draw 2x2 grid lines to exercise panel detection
        rgb[h // 2 - 4:h // 2 + 4, :] = 0
        rgb[:, w // 2 - 4:w // 2 + 4] = 0
        panels = ocr_panels.detect_panels(rgb)
        self.assertGreaterEqual(len(panels), 1)
        for x1, y1, x2, y2 in panels:
            self.assertTrue(0 <= x1 < x2 <= w)
            self.assertTrue(0 <= y1 < y2 <= h)

        blocks = []
        for i in range(n):
            x = data.draw(st.integers(min_value=0, max_value=950))
            y = data.draw(st.integers(min_value=0, max_value=950))
            blocks.append({"id": i, "box": [x, y, min(1000, x + 40), min(1000, y + 40)]})
        sorted_blocks = ocr_panels.sort_blocks_by_panels(blocks, rgb, direction)
        self.assertEqual(len(sorted_blocks), len(blocks))
        self.assertEqual(sorted(b["id"] for b in sorted_blocks), list(range(n)))

    @settings(max_examples=50, deadline=None)
    @given(
        dw=st.integers(min_value=64, max_value=2000),
        dh=st.integers(min_value=64, max_value=2000),
    )
    def test_ctd_boxes_from_prob_map_bounded(self, dw, dh):
        prob = np.zeros((128, 128), dtype=np.float32)
        prob[10:40, 20:50] = 0.95
        prob[70:120, 80:126] = 0.95
        boxes, scores = ocr_ctd.boxes_from_prob_map(prob, dw, dh)
        self.assertEqual(len(boxes), len(scores))
        for b in boxes:
            self.assertTrue(np.all(b[:, 0] >= 0.0) and np.all(b[:, 0] <= float(dw)))
            self.assertTrue(np.all(b[:, 1] >= 0.0) and np.all(b[:, 1] <= float(dh)))


if __name__ == "__main__":
    unittest.main()
