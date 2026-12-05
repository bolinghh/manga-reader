import unittest
import numpy as np
from PIL import Image, ImageDraw
from types import SimpleNamespace
from ocr_layout import result_blocks


class BubbleTypesetting(unittest.TestCase):
    def result(self, background="white", ink="black", near_border=False):
        image = Image.new("RGB", (400, 400), "gray")
        draw = ImageDraw.Draw(image)
        draw.ellipse((50, 30, 230, 240), fill=background, outline="black", width=4)
        x = 52 if near_border else 110
        draw.rectangle((x, 100, x + 35, 170), fill=ink)
        result = SimpleNamespace(boxes=np.array([[[x, 100], [x + 35, 100], [x + 35, 170], [x, 170]]]), txts=["テスト"], scores=[.99])
        return result_blocks(result, image, "rtl", "ja")[0]["typesetting"]

    def test_white_bubble_has_ink_polygon_and_interior_layout(self):
        value = self.result()
        self.assertTrue(value["safe"])
        self.assertEqual(value["eraseMode"], "fill")
        self.assertEqual(value["bgColor"], "#ffffff")
        self.assertEqual(value["fgColor"], "#000000")
        self.assertEqual(len(value["textPolygons"]), 1)
        self.assertGreater(len(value["bubblePolygon"]), 3)
        self.assertGreater(value["layoutBox"][2], value["layoutBox"][0])

    def test_uniform_colored_bubble_is_automatically_replaced_with_sampled_color(self):
        value = self.result("#ffedbc", "black")
        self.assertTrue(value["safe"])
        self.assertEqual(value["eraseMode"], "fill")
        self.assertEqual(value["bgColor"], "#ffedbc")
        self.assertEqual(value["fgColor"], "#000000")

    def test_dark_bubble_is_automatically_replaced_with_white_text(self):
        value = self.result("#181818", "white")
        self.assertTrue(value["safe"])
        self.assertEqual(value["eraseMode"], "fill")
        self.assertEqual(value["bgColor"], "#181818")
        self.assertEqual(value["fgColor"], "#ffffff")

    def test_moderate_gradient_bubble_uses_local_inpaint_and_contrast_stroke(self):
        arr = np.full((400, 400, 3), 128, dtype=np.uint8)
        yy, xx = np.ogrid[:400, :400]
        inside = ((xx - 140) / 88.0) ** 2 + ((yy - 135) / 103.0) ** 2 <= 1.0
        grad_full = np.broadcast_to(np.clip(170 + (yy - 35) * 0.42, 170, 255).astype(np.uint8)[:, :, None], (400, 400, 3))
        arr[inside] = grad_full[inside]
        pil = Image.fromarray(arr)
        ImageDraw.Draw(pil).ellipse((50, 30, 230, 240), outline="black", width=4)
        ImageDraw.Draw(pil).rectangle((110, 100, 145, 170), fill="black")
        result = SimpleNamespace(boxes=np.array([[[110, 100], [145, 100], [145, 170], [110, 170]]]), txts=["テスト"], scores=[.99])
        value = result_blocks(result, pil, "rtl", "ja")[0]["typesetting"]
        self.assertTrue(value["safe"])
        self.assertEqual(value["eraseMode"], "inpaint")
        self.assertTrue(value["inpaintPatch"].startswith("data:image/jpeg;base64,"))
        self.assertLessEqual(len(value["inpaintPatch"]), 28_000)
        self.assertEqual(len(value["patchBox"]), 4)
        self.assertEqual(value["strokeColor"], "#ffffff")

    def test_complex_striped_artwork_bubble_is_not_automatically_erased(self):
        image = Image.new("RGB", (400, 400), "gray")
        draw = ImageDraw.Draw(image)
        draw.ellipse((50, 30, 230, 240), fill="white", outline="black", width=4)
        for y in range(40, 230, 10):
            draw.line((55, y, 225, y), fill=(40, 40, 40), width=5)
        draw.rectangle((110, 100, 145, 170), fill="black")
        result = SimpleNamespace(boxes=np.array([[[110, 100], [145, 100], [145, 170], [110, 170]]]), txts=["テスト"], scores=[.99])
        self.assertFalse(result_blocks(result, image, "rtl", "ja")[0]["typesetting"]["safe"])

    def test_text_touching_border_is_not_automatically_erased(self):
        self.assertFalse(self.result(near_border=True)["safe"])

    def test_unbounded_white_background_has_no_safe_bubble(self):
        image = Image.new("RGB", (400, 400), "white")
        result = SimpleNamespace(boxes=np.array([[[110, 100], [145, 100], [145, 170], [110, 170]]]), txts=["test"], scores=[.99])
        self.assertFalse(result_blocks(result, image, "ltr", "en")[0]["typesetting"]["safe"])


if __name__ == "__main__":
    unittest.main()
