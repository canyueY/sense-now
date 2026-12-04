import importlib.util
from pathlib import Path
import unittest

from PIL import Image

script = Path(__file__).resolve().parents[1] / "scripts" / "witnessed-frame.py"
spec = importlib.util.spec_from_file_location("witnessed_frame", script)
witness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(witness)


class WitnessedFrameTest(unittest.TestCase):
    def sample(self, windows):
        ids = iter(windows)
        clock = iter([17, 26])
        return witness.frame(
            lambda bbox: Image.new("RGB", (2, 2)),
            lambda: next(ids), (0, 0, 2, 2), lambda: next(clock),
        )

    def test_stable_foreground(self):
        self.assertEqual(self.sample([100, 100])["foregroundHwnd"], "100")

    def test_switch_during_capture_leaves_same_pixels_unbound(self):
        same = self.sample([100, 100])
        changed = self.sample([100, 200])
        self.assertIsNone(changed["foregroundHwnd"])
        self.assertEqual(same["rgb"], changed["rgb"])
        self.assertEqual((changed["captureStart"], changed["capturedAt"]), (17, 26))


if __name__ == "__main__":
    unittest.main()
