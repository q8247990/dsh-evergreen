#!/usr/bin/env python3
"""Render icon.png (512×512) from the same geometry as icon.svg.

The SVG is the source of truth for the marketplace; this script produces a PNG
raster with the same layout for hosts that do not render SVG.
Run: python3 scripts/make-icon.py
"""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw

S = 4  # supersampling factor
W = 256 * S


def mix(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))  # type: ignore[return-value]


def gradient(size: int, start: tuple[int, int, int], end: tuple[int, int, int], angle: float = 45.0) -> Image.Image:
    image = Image.new("RGB", (size, size))
    pixels = image.load()
    dx, dy = math.cos(math.radians(angle)), math.sin(math.radians(angle))
    length = abs(dx) * size + abs(dy) * size
    for y in range(size):
        for x in range(size):
            t = max(0.0, min(1.0, (x * dx + y * dy) / length))
            pixels[x, y] = mix(start, end, t)
    return image


def bezier(p0, p1, p2, steps: int = 80):
    points = []
    for i in range(steps + 1):
        t = i / steps
        x = (1 - t) ** 2 * p0[0] + 2 * (1 - t) * t * p1[0] + t * t * p2[0]
        y = (1 - t) ** 2 * p0[1] + 2 * (1 - t) * t * p1[1] + t * t * p2[1]
        points.append((x * S, y * S))
    return points


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    canvas = gradient(W, (27, 74, 54), (8, 31, 23), angle=45)

    mask = Image.new("L", (W, W), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, W - 1, W - 1], radius=56 * S, fill=255)

    page = gradient(W, (255, 255, 255), (228, 248, 237), angle=90)
    page_mask = Image.new("L", (W, W), 0)
    ImageDraw.Draw(page_mask).rounded_rectangle(
        [84 * S, 66 * S, (84 + 88) * S, (66 + 124) * S], radius=14 * S, fill=255
    )
    canvas.paste(page, (0, 0), page_mask)

    draw = ImageDraw.Draw(canvas, "RGBA")
    for top, width, alpha in ((104, 56, 82), (122, 44, 66), (140, 50, 51)):
        draw.rounded_rectangle(
            [100 * S, top * S, (100 + width) * S, (top + 7) * S], radius=3.5 * S, fill=(46, 125, 91, alpha)
        )

    leaf = bezier((150, 68), (176, 38), (208, 26)) + bezier((208, 26), (196, 70), (152, 74))[1:]
    draw.polygon(leaf, fill=(111, 230, 176, 255))

    canvas.putalpha(mask)
    canvas.resize((512, 512), Image.LANCZOS).save(root / "icon.png")


if __name__ == "__main__":
    main()
