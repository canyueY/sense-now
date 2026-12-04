#!/usr/bin/env python3
"""Read bounded, visible control text from the Windows foreground window."""

import ctypes
from ctypes import wintypes
import json
import sys
import time

from comtypes import COMError
from comtypes.client import CreateObject, GetModule


def now_ms():
    return time.time_ns() // 1_000_000


def bounds(rect):
    return rect.left, rect.top, rect.right, rect.bottom


def contains(outer, inner):
    x, y, right, bottom = inner
    return outer[0] <= x < right <= outer[2] and outer[1] <= y < bottom <= outer[3]


def overlaps(outer, inner):
    return max(outer[0], inner[0]) < min(outer[2], inner[2]) and max(outer[1], inner[1]) < min(outer[3], inner[3])


def visible_editor_text(element, api, crop, expiry):
    pattern = element.GetCurrentPattern(api.UIA_TextPatternId)
    if not pattern:
        return None
    try:
        ranges = pattern.QueryInterface(api.IUIAutomationTextPattern).GetVisibleRanges()
        text = []
        for i in range(min(ranges.Length, 8)):
            if now_ms() >= expiry:
                break
            span = ranges.GetElement(i)
            coordinates = span.GetBoundingRectangles()
            if not coordinates or len(coordinates) % 4:
                continue
            boxes = zip(coordinates[0::4], coordinates[1::4], coordinates[2::4], coordinates[3::4])
            if all(contains(crop, (x, y, x + width, y + height)) for x, y, width, height in boxes):
                value = (span.GetText(256) or "").strip()
                if value:
                    text.append(value)
        return "\n".join(text)[:256]
    except COMError:
        # Some Electron providers expose an entire document through ValuePattern
        # on a text-input proxy but do not implement bounded visible ranges.
        return ""


def snapshot(automation, api, foreground, request):
    expiry = request["expiresAt"]
    if now_ms() >= expiry:
        return "stale_frame", []
    hwnd = foreground()
    if not hwnd:
        return "no_foreground_window", []
    if str(hwnd) != request.get("foregroundHwnd"):
        return "foreground_changed", []
    root = automation.ElementFromHandle(hwnd)
    region = request["region"]
    crop = (region["x"], region["y"], region["x"] + region["width"], region["y"] + region["height"])
    if not contains(bounds(root.CurrentBoundingRectangle), crop):
        return "region_outside_foreground", []

    walker = automation.ControlViewWalker
    readable = {
        api.UIA_TextControlTypeId, api.UIA_ButtonControlTypeId, api.UIA_EditControlTypeId,
        api.UIA_HyperlinkControlTypeId, api.UIA_ListItemControlTypeId, api.UIA_MenuItemControlTypeId,
        api.UIA_TabItemControlTypeId, api.UIA_CheckBoxControlTypeId, api.UIA_RadioButtonControlTypeId,
        api.UIA_ComboBoxControlTypeId, api.UIA_TreeItemControlTypeId, api.UIA_HeaderItemControlTypeId,
    }
    rows, document_rows = [], []
    document_in_crop = False
    editor_requires_ocr = False
    pending = [(root, "", 0, 0, False)]
    visited = 0
    while pending and visited < 320 and len(document_rows) < 32 and not editor_requires_ocr:
        if now_ms() >= expiry:
            return "stale_frame", []
        element, parent_path, depth, ordinal, in_document = pending.pop()
        visited += 1
        if depth:
            sibling = walker.GetNextSiblingElement(element)
            if sibling:
                pending.append((sibling, parent_path, depth, ordinal + 1, in_document))
        if element.CurrentIsOffscreen or element.CurrentIsPassword:
            continue
        kind = element.CurrentControlType
        path = f"{parent_path}/{kind}[{ordinal}]"
        if kind == api.UIA_DocumentControlTypeId:
            in_document = overlaps(crop, bounds(element.CurrentBoundingRectangle))
            document_in_crop = document_in_crop or in_document
        target = document_rows if in_document else rows
        rect = bounds(element.CurrentBoundingRectangle) if kind in readable else None
        if len(target) < 32 and rect and contains(crop, rect):
            text = (element.CurrentName or "").strip()
            if kind == api.UIA_EditControlTypeId:
                visible = visible_editor_text(element, api, crop, expiry)
                if visible is not None:
                    text = visible
                    editor_requires_ocr = editor_requires_ocr or not visible
                elif rect[2] - rect[0] > 4:
                    pattern = element.GetCurrentPattern(api.UIA_ValuePatternId)
                    if pattern:
                        text = (pattern.QueryInterface(api.IUIAutomationValuePattern).CurrentValue or "").strip() or text
                else:
                    text = ""
                    editor_requires_ocr = True
            if text:
                target.append({"text": text[:256], "controlPath": path})
        if depth < 20:
            child = walker.GetFirstChildElement(element)
            if child:
                pending.append((child, path, depth + 1, 0, in_document))
    if foreground() != hwnd:
        return "foreground_changed", []
    if now_ms() >= expiry:
        return "stale_frame", []
    # Browser chrome can expose labels even while the document region is image-only.
    # A chrome label alone must not prevent OCR of that region.
    if editor_requires_ocr:
        # OCR the selected pixels when an editor cannot give its on-screen text.
        return "editor_region_unavailable", []
    selected = document_rows if document_in_crop else rows
    return ("ready" if selected else "no_text"), selected


def main():
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    user32 = ctypes.windll.user32
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    foreground = user32.GetForegroundWindow
    foreground.restype = wintypes.HWND
    api = GetModule("UIAutomationCore.dll")
    automation = CreateObject(api.CUIAutomation, interface=api.IUIAutomation)
    for line in sys.stdin:
        request = json.loads(line)
        try:
            status, rows = snapshot(automation, api, foreground, request)
        except COMError:
            status, rows = "provider_unavailable", []
        print(json.dumps({"id": request["id"], "status": status, "controls": rows,
                          "foregroundHwnd": request.get("foregroundHwnd") if status == "ready" else None},
                         ensure_ascii=True), flush=True)


if __name__ == "__main__":
    main()
