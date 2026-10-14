#!/usr/bin/env python
"""Compose a before/after filmstrip of the send flight's capsule width.

Reads the phase stills written by scratch/probe-send-stills.mjs and draws the
bubble's real left edge on each frame, so the width the capsule loses (or no
longer loses) is visible without measuring anything by hand.
"""
import json
import os
from PIL import Image, ImageDraw, ImageFont

BASE = r"C:\Users\scyh\.dsh\plugins\dsh-smooth-stream\repro\artifacts"
ROWS = [("send-width-before", "修复前 before"), ("send-width-after", "修复后 after")]
CROP = (44, 292, 1080, 596)
SCALE = 0.36
PAD = 6
LABEL_H = 22
HEADER_H = 30
FONT = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 15)
FONT_BOLD = ImageFont.truetype(r"C:\Windows\Fonts\msyhbd.ttc", 16)


def build_row(directory):
    with open(os.path.join(BASE, directory, "stills.json"), encoding="utf-8") as handle:
        data = json.load(handle)
    bubble_width = data["stills"][0]["bubbleWidth"]
    right = max(item["ghost"]["left"] + item["ghost"]["width"] for item in data["stills"])
    bubble_left = right - bubble_width
    cells = []
    for item in data["stills"]:
        phase = item["phase"]
        source = Image.open(os.path.join(BASE, directory, f"phase-{int(round(phase * 100)):03d}.png")).convert("RGB")
        crop = source.crop(CROP)
        width = int(crop.width * SCALE)
        height = int(crop.height * SCALE)
        cell = crop.resize((width, height), Image.LANCZOS)
        draw = ImageDraw.Draw(cell, "RGBA")
        capsule_left = item["ghost"]["left"]
        x_bubble = (bubble_left - CROP[0]) * SCALE
        x_capsule = (capsule_left - CROP[0]) * SCALE
        # The band between the capsule's left edge and the bubble's own left edge
        # is exactly the width the message loses while it is in the air.
        if x_capsule - x_bubble > 1:
            draw.rectangle([x_bubble, 0, x_capsule, height], fill=(220, 40, 40, 46))
        for x, colour in ((x_bubble, (200, 30, 30, 235)), (x_capsule, (16, 130, 60, 235))):
            for y in range(0, height, 8):
                draw.line([x, y, x, min(y + 4, height)], fill=colour, width=2)
        deficit = bubble_width - item["ghost"]["width"]
        caption = f"phase {phase:.1f}  胶囊 {item['ghost']['width']:.0f}px"
        if deficit > 0.5:
            caption += f"  (−{deficit:.0f})"
        cells.append((cell, caption, phase))
    return cells, bubble_width


rows = []
for directory, title in ROWS:
    cells, bubble_width = build_row(directory)
    rows.append((title, cells, bubble_width))

cell_w = max(cell.width for _, cells, _ in rows for cell, _, _ in cells)
cell_h = max(cell.height for _, cells, _ in rows for cell, _, _ in cells)
columns = max(len(cells) for _, cells, _ in rows)
width = PAD + columns * (cell_w + PAD)
height = HEADER_H + len(rows) * (LABEL_H + cell_h + PAD * 2) + PAD
image = Image.new("RGB", (width, height), (247, 248, 250))
draw = ImageDraw.Draw(image)
draw.text((PAD + 2, 7), "发送飞行：胶囊宽度 vs 气泡真实宽度（红线 = 气泡左沿）", font=FONT_BOLD, fill=(28, 30, 36))

y = HEADER_H
for title, cells, bubble_width in rows:
    draw.text((PAD + 2, y + 3), f"{title}  气泡宽度 {bubble_width:.0f}px", font=FONT_BOLD, fill=(28, 30, 36))
    y += LABEL_H
    for index, (cell, caption, phase) in enumerate(cells):
        x = PAD + index * (cell_w + PAD)
        strip = Image.new("RGB", (cell_w, cell_h), (255, 255, 255))
        strip.paste(cell, (0, 0))
        image.paste(strip, (x, y))
        draw.rectangle([x, y, x + cell_w - 1, y + cell_h - 1], outline=(214, 218, 226))
        draw.text((x + 3, y + cell_h + 5), caption, font=FONT, fill=(60, 64, 72))
    y += cell_h + LABEL_H + PAD * 2

out = os.path.join(BASE, "send-width-montage.png")
image.save(out)
print(out, image.size)
