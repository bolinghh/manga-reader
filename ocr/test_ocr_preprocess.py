import unittest
from types import SimpleNamespace
import numpy as np
from PIL import Image
from ocr_preprocess import run_ocr_with_preprocessing


class PreprocessingTests(unittest.TestCase):
    def test_tall_webtoon_strip_slices_and_deduplicates_seam_boxes(self):
        img = Image.new("RGB", (600, 3600), "white")
        calls = []

        def mock_engine(tile):
            calls.append(tile.shape[:2])
            h, w = tile.shape[:2]
            # Place a real box inside the shared seam region around full-image y=1160..1240
            # First tile covers [0, 1280], second tile covers [1050, 2330]
            offset_est = len(calls)
            if offset_est == 1:
                boxes = np.array([
                    [[100, 200], [300, 200], [300, 260], [100, 260]],
                    [[120, 1160], [280, 1160], [280, 1240], [120, 1240]],
                ], dtype=np.float32)
                return SimpleNamespace(boxes=boxes, txts=["top", "seam"], scores=[0.95, 0.90])
            if offset_est == 2:
                # Same seam box appears inside tile 2 around local y=110..190 (well away from boundary!)
                boxes = np.array([[[120, 110], [280, 110], [280, 190], [120, 190]]], dtype=np.float32)
                return SimpleNamespace(boxes=boxes, txts=["seam-full"], scores=[0.96])
            return SimpleNamespace(boxes=None, txts=[], scores=[])

        res = run_ocr_with_preprocessing(mock_engine, img)
        self.assertGreaterEqual(len(calls), 3)
        self.assertEqual(len(res.txts), 2)
        self.assertIn("top", res.txts)
        self.assertIn("seam-full", res.txts)

    def test_small_crop_is_padded_and_coordinates_unmapped(self):
        img = Image.new("RGB", (120, 80), (240, 240, 240))
        seen_shapes = []

        def mock_engine(arr):
            seen_shapes.append(arr.shape[:2])
            # Pad on 120x80 -> 400x400, pad_x=140, pad_y=160
            boxes = np.array([[[150, 170], [210, 170], [210, 210], [150, 210]]], dtype=np.float32)
            return SimpleNamespace(boxes=boxes, txts=["hello"], scores=[0.98])

        res = run_ocr_with_preprocessing(mock_engine, img)
        self.assertEqual(seen_shapes[0], (400, 400))
        self.assertEqual(res.txts, ["hello"])
        np.testing.assert_allclose(res.boxes[0][0], [10, 10])
        np.testing.assert_allclose(res.boxes[0][2], [70, 50])

    def test_dark_background_retries_with_inversion(self):
        img = Image.new("RGB", (500, 500), (20, 20, 20))
        seen_means = []

        def mock_engine(arr):
            mean = float(np.mean(arr))
            seen_means.append(mean)
            if mean < 100:
                return SimpleNamespace(boxes=None, txts=[], scores=[])
            boxes = np.array([[[100, 100], [200, 100], [200, 140], [100, 140]]], dtype=np.float32)
            return SimpleNamespace(boxes=boxes, txts=["white-text"], scores=[0.95])

        res = run_ocr_with_preprocessing(mock_engine, img)
        self.assertEqual(len(seen_means), 2)
        self.assertLess(seen_means[0], 50)
        self.assertGreater(seen_means[1], 200)
        self.assertEqual(res.txts, ["white-text"])

    def test_pale_low_contrast_image_retries_with_gamma_correction(self):
        arr = np.full((500, 500, 3), 230, dtype=np.uint8)
        arr[100:150, 100:250] = 195  # faint gray text on pale background
        img = Image.fromarray(arr)
        calls = []

        def mock_engine(inp):
            calls.append(float(np.min(inp)))
            if len(calls) == 1:
                return SimpleNamespace(boxes=None, txts=[], scores=[])
            boxes = np.array([[[100, 100], [250, 100], [250, 150], [100, 150]]], dtype=np.float32)
            return SimpleNamespace(boxes=boxes, txts=["faint"], scores=[0.91])

        res = run_ocr_with_preprocessing(mock_engine, img)
        self.assertEqual(len(calls), 2)
        self.assertLess(calls[1], calls[0])  # gamma darkened faint strokes
        self.assertEqual(res.txts, ["faint"])


if __name__ == "__main__":
    unittest.main()
