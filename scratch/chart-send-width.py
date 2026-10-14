#!/usr/bin/env python
"""Draw the capsule width against time, measured from the real DSH probe runs.

Uses the rAF timelines captured by scratch/probe-long-send.mjs (800-character
message, four earlier sends, 1280x900), before and after the geometry fix.
"""
import json
import os
from PIL import Image, ImageDraw, ImageFont

BASE = r"C:\Users\scyh\.dsh\plugins\dsh-smooth-stream\repro\artifacts"
RUNS = [("long-send-timeline-before-800-h4.json", (208, 60, 56), "修复前 before"),
        ("long-send-timeline-800-h4.json", (16, 130, 60), "修复后 after")]
FONT = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 14)
FONT_SMALL = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 12)
FONT_BOLD = ImageFont.truetype(r"C:\Windows\Fonts\msyhbd.ttc", 15)

WIDTH, HEIGHT = 980, 478
LEFT, RIGHT, TOP, BOTTOM = 74, 30, 46, 56
plot_w = WIDTH - LEFT - RIGHT
plot_h = HEIGHT - TOP - BOTTOM
MAX_MS = 700.0
MIN_WIDTH, MAX_WIDTH = 250.0, 740.0

image = Image.new("RGB", (WIDTH, HEIGHT), (252, 252, 253))
draw = ImageDraw.Draw(image)
x_at = lambda ms: LEFT + plot_w * min(ms, MAX_MS) / MAX_MS
y_at = lambda width: TOP + plot_h * (1 - (width - MIN_WIDTH) / (MAX_WIDTH - MIN_WIDTH))

for width in range(300, 750, 100):
    y = y_at(width)
    draw.line([LEFT, y, LEFT + plot_w, y], fill=(232, 234, 238))
    draw.text((LEFT - 46, y - 8), f"{width}px", font=FONT_SMALL, fill=(120, 124, 132))
for ms in range(0, 701, 100):
    x = x_at(ms)
    draw.line([x, TOP, x, TOP + plot_h], fill=(240, 241, 244))
    draw.text((x - 14, TOP + plot_h + 8), f"{ms}ms", font=FONT_SMALL, fill=(120, 124, 132))
draw.line([LEFT, TOP, LEFT, TOP + plot_h], fill=(120, 124, 132))
draw.line([LEFT, TOP + plot_h, LEFT + plot_w, TOP + plot_h], fill=(120, 124, 132))

bubble_width = None
annotations = []
for name, colour, label in RUNS:
    with open(os.path.join(BASE, name), encoding="utf-8") as handle:
        data = json.load(handle)
    settle = [s for s in data["samples"] if s["t"] >= data["sentAt"] + 900][-1]
    bubble_width = settle["rows"][-1]["bubble"]["width"]
    points = [(x_at(s["t"] - data["sentAt"]), y_at(s["ghost"]["width"]))
              for s in data["samples"] if s["t"] >= data["sentAt"] and s["ghost"] is not None]
    if len(points) > 1:
        draw.line(points, fill=colour, width=3, joint="curve")
    narrowest = min(points, key=lambda point: point[1])
    full_width = min((s for s in data["samples"] if s["t"] >= data["sentAt"] and s["ghost"] is not None),
                     key=lambda s: s["ghost"]["width"])["ghost"]["width"]
    deficit = bubble_width - full_width
    annotations.append(f"{label}: 最窄 {full_width:.0f}px" + (f"（比气泡窄 {deficit:.0f}px）" if deficit > 0.5 else "（未低于气泡）"))

y_bubble = y_at(bubble_width)
for x in range(LEFT, LEFT + plot_w, 12):
    draw.line([x, y_bubble, x + 6, y_bubble], fill=(32, 90, 200), width=2)
draw.text((LEFT + plot_w - 250, y_bubble - 20), f"气泡真实宽度 {bubble_width:.1f}px（border-box）",
          font=FONT, fill=(32, 90, 200))

draw.text((LEFT, 12), "真实 DSH（1280x900，连续会话，800 字消息）：飞行中胶囊宽度 / ms", font=FONT_BOLD, fill=(28, 30, 36))
for index, text in enumerate(annotations):
    draw.text((LEFT, TOP + plot_h + 26 + index * 17), text, font=FONT, fill=(60, 64, 72))

out = os.path.join(BASE, "send-width-chart.png")
image.save(out)
print(out, image.size)
