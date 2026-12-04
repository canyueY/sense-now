"""Windows pixel capture with a foreground witness from the same sampling interval."""
import argparse
import base64
import ctypes
from ctypes import wintypes
import json
import sys
import time

from PIL import ImageGrab


def frame(grab, foreground, region, now):
    before = foreground()
    start = now()
    rgb = grab(bbox=region).convert("RGB")
    end = now()
    after = foreground()
    return {
        "capturedAt": end,
        "captureStart": start,
        "foregroundHwnd": str(before) if before and before == after else None,
        "width": rgb.width, "height": rgb.height,
        "rgb": base64.b64encode(rgb.tobytes()).decode("ascii"),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("bounds", nargs=4, type=int)
    parser.add_argument("--fps", type=float, default=2)
    args = parser.parse_args()
    x,y,right,bottom = args.bounds
    if not (0 <= x < right <= x + 1280 and 0 <= y < bottom <= y + 720 and 0.1 <= args.fps <= 5):
        parser.error("invalid screen bounds or sample rate")
    user32 = ctypes.windll.user32
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    foreground = user32.GetForegroundWindow
    foreground.restype = wintypes.HWND
    interval = 1 / args.fps
    while True:
        scheduled = time.monotonic() + interval
        sample = frame(ImageGrab.grab, foreground, args.bounds, lambda: time.time_ns() // 1_000_000)
        print(json.dumps(sample, separators=(",", ":")), flush=True)
        time.sleep(max(0, scheduled - time.monotonic()))


if __name__ == "__main__":
    main()
