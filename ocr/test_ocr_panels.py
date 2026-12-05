import unittest
import numpy as np
from PIL import Image, ImageDraw
from ocr_panels import detect_panels, sort_blocks_by_panels, sort_panels


class PanelReadingOrder(unittest.TestCase):
    def test_2x2_grid_panels_sort_in_rtl_and_ltr_order(self):
        img = Image.new("RGB", (600, 800), "white")
        draw = ImageDraw.Draw(img)
        boxes = [(320, 30, 570, 370), (30, 30, 280, 370), (320, 420, 570, 760), (30, 420, 280, 760)]
        for box in boxes:
            draw.rectangle(box, fill=(245, 245, 245), outline="black", width=5)
        rgb = np.asarray(img)
        panels = detect_panels(rgb)
        self.assertEqual(len(panels), 4)

        rtl = sort_panels(panels, "rtl")
        self.assertGreater(rtl[0][0], rtl[1][0])  # top-right before top-left
        self.assertLess(rtl[1][1], rtl[2][1])     # top row before bottom row
        self.assertGreater(rtl[2][0], rtl[3][0])  # bottom-right before bottom-left

        ltr = sort_panels(panels, "ltr")
        self.assertLess(ltr[0][0], ltr[1][0])     # top-left before top-right
        self.assertLess(ltr[1][1], ltr[2][1])     # top row before bottom row
        self.assertLess(ltr[2][0], ltr[3][0])     # bottom-left before bottom-right

    def test_tall_right_panel_precedes_both_stacked_left_panels_in_rtl(self):
        img = Image.new("RGB", (600, 800), "white")
        draw = ImageDraw.Draw(img)
        draw.rectangle((320, 30, 570, 760), fill=(245, 245, 245), outline="black", width=5)   # tall right
        draw.rectangle((30, 30, 280, 370), fill=(245, 245, 245), outline="black", width=5)    # top left
        draw.rectangle((30, 420, 280, 760), fill=(245, 245, 245), outline="black", width=5)   # bottom left
        rgb = np.asarray(img)

        blocks = [
            {"id": "left_top", "box": [100, 100, 250, 200]},
            {"id": "right_low", "box": [650, 550, 850, 700]},   # lower y than left_top, but inside right tall panel!
            {"id": "left_bottom", "box": [100, 600, 250, 700]},
            {"id": "right_high", "box": [700, 80, 880, 200]},
        ]
        ordered = sort_blocks_by_panels(blocks, rgb, "rtl")
        self.assertEqual([b["id"] for b in ordered], ["right_high", "right_low", "left_top", "left_bottom"])

    def test_blank_page_falls_back_to_single_full_panel(self):
        rgb = np.full((600, 400, 3), 255, dtype=np.uint8)
        panels = detect_panels(rgb)
        self.assertEqual(panels, [(0, 0, 400, 600)])


if __name__ == "__main__":
    unittest.main()
