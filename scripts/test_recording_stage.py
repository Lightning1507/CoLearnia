"""Visual contract checks; real encoded RTP/MP4 coverage is in the native grid test."""
import unittest
from pathlib import Path
import cairo
from recording_stage import CANVAS, TILES, AVATARS, AVATAR_INK, BORDER, INK, boxes, color, draw_stage, text


class StageTests(unittest.TestCase):
    def test_palette_matches_current_app_css(self):
        css = (Path(__file__).resolve().parents[1] / 'apps/web/src/features/live/meeting-v3.css').read_text()
        for value in (CANVAS, BORDER, INK, *TILES, *AVATARS, *AVATAR_INK):
            self.assertIn(value, css)

    def test_all_roster_sizes_fit_without_overlapping_or_escaping_stage(self):
        for count in range(1, 65):
            for sharing in (False, True):
                rects = boxes(count, sharing)
                self.assertEqual(len(rects), count)
                for index, (x, y, width, height) in enumerate(rects):
                    self.assertGreater(width, 0)
                    self.assertGreater(height, 0)
                    self.assertGreaterEqual(x, 0)
                    self.assertGreaterEqual(y, 0)
                    self.assertLessEqual(x + width, 1280)
                    self.assertLessEqual(y + height, 720)
                    for xx, yy, ww, hh in rects[index + 1:]:
                        self.assertTrue(x + width <= xx + .01 or xx + ww <= x + .01 or
                                        y + height <= yy + .01 or yy + hh <= y + .01)
        self.assertEqual(boxes(0), [])
        self.assertAlmostEqual(boxes(3)[2][0], (1280 - boxes(3)[2][2]) / 2)
        self.assertEqual([box[1] for box in boxes(5)], [25, 25, 366, 366, 366])

    @staticmethod
    def frame(source):
        surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, 1280, 720)
        context = cairo.Context(surface)
        color(context, CANVAS)
        context.paint()
        box = boxes(1)[0]
        context.rectangle(*box)
        color(context, '#cc2211' if source else TILES[0])
        context.fill()
        draw_stage(context, ((0, box, 'Đinh Văn Phạm Việt <b>', source),))
        surface.flush()
        return surface

    @staticmethod
    def pixel(surface, x, y):
        data = surface.get_data()
        offset = y * surface.get_stride() + x * 4
        blue, green, red = bytes(data[offset:offset + 3])
        return '#%02x%02x%02x' % (red, green, blue)

    def test_camera_off_has_small_circle_and_live_video_is_not_painted_over(self):
        off = self.frame(None)
        self.assertEqual(self.pixel(off, 100, 100), TILES[0])
        self.assertEqual(self.pixel(off, 605, 330), AVATARS[0])
        self.assertEqual(self.pixel(off, 15, 25), CANVAS)
        live = self.frame({'buffers': 1})
        self.assertEqual(self.pixel(live, 620, 348), '#cc2211')
        self.assertEqual(self.pixel(live, 15, 25), CANVAS)

    def test_names_are_plain_unicode_and_ellipsized(self):
        surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, 200, 100)
        label = text(cairo.Context(surface), 'Đinh <b> & Việt ' * 10, 12, 120, True)
        self.assertEqual(label.get_text(), 'Đinh <b> & Việt ' * 10)
        self.assertLessEqual(label.get_pixel_size()[0], 120)


if __name__ == '__main__':
    unittest.main()
