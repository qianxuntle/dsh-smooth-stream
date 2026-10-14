#!/usr/bin/env python
"""Chart the capsule width over time for the 2400-character anatomy runs.

The pre-fix curve is the reported symptom: the capsule (and with it the flying
text, since its width is capped by the capsule's) collapses to zero and the
flight ends early; the fixed curve holds the bubble's own width all the way in.
"""
import json
import os
from PIL import Image, ImageDraw, ImageFont

BASE = r"C:\Users\scyh\.dsh\plugins\dsh-smooth-stream\repro\artifacts"
RUNS = [("long-send-timeline-anatomy-2400-prefix.json", (208, 60, 56), "修复前 before"),
        ("long-send-timeline-anatomy-2400-fastwrap.json", (16, 130, 60), "修复后 after")]
FONT = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 14)
FONT_SMALL = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 12)
FONT_BOLD = ImageFont.truetype(r"C:\Windows\Fonts\msyhbd.ttc", 15)

WIDTH, HEIGHT = 980, 478
LEFT, RIGHT, TOP, BOTTOM = 74, 30, 52, 60
plot_w = WIDTH - LEFT - RIGHT
plot_h = HEIGHT - TOP - BOTTOM
MAX_MS = 700.0
MIN_WIDTH, MAX_WIDTH = -20.0, 760.0

image = Image.new("RGB", (WIDTH, HEIGHT), (252, 252, 253))
draw = ImageDraw.Draw(image)
x_at = lambda ms: LEFT + plot_w * min(ms, MAX_MS) / MAX_MS
y_at = lambda width: TOP + plot_h * (1 - (width - MIN_WIDTH) / (MAX_WIDTH - MIN_WIDTH))

for width in range(0, 800, 100):
    y = y_at(width)
    draw.line([LEFT, y, LEFT + plot_w, y], fill=(232, 234, 238))
    draw.text((LEFT - 50, y - 8), f"{width}px", font=FONT_SMALL, fill=(120, 124, 132))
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
    flight = [s for s in data["samples"] if s["t"] >= data["sentAt"] and s["ghost"] is not None]
    last = data["samples"][-1]
    settled = min((b for b in last["bubbles"] if b is not None),
                  key=lambda b: abs(b["width"] - 477.4))
    bubble_width = settled["width"]
    points = [(x_at(s["t"] - data["sentAt"]), y_at(s["ghost"]["width"])) for s in flight]
    if len(points) > 1:
        draw.line(points, fill=colour, width=3, joint="curve")
    narrowest = min(flight, key=lambda s: s["ghost"]["width"])
    width = narrowest["ghost"]["width"]
    annotations.append(f"{label}: 最窄 {width:.1f}px，出现在发送后 " +
                       f"{narrowest['t'] - data['sentAt']:.0f}ms" +
                       (f"（气泡 {bubble_width:.0f}px，窄 {bubble_width - width:.0f}px）"
                        if bubble_width - width > 0.5 else "（与气泡等宽，未再收窄）"))

y_bubble = y_at(bubble_width)
for x in range(LEFT, LEFT + plot_w, 12):
    draw.line([x, y_bubble, x + 6, y_bubble], fill=(32, 90, 200), width=2)
draw.text((LEFT + plot_w - 300, y_bubble - 20),
          f"气泡真实宽度 {bubble_width:.1f}px（border-box）", font=FONT, fill=(32, 90, 200))

draw.text((LEFT, 12), "真实 DSH（1280x900，空白会话，2400 字消息）：飞行中胶囊宽度 / ms",
          font=FONT_BOLD, fill=(28, 30, 36))
for index, text in enumerate(annotations):
    draw.text((LEFT, TOP + plot_h + 28 + index * 18), text, font=FONT, fill=(60, 64, 72))

out = os.path.join(BASE, "send-width-chart-2400.png")
image.save(out)
print(out, image.size)
