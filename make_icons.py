#!/usr/bin/env python3
"""用 Pillow 生成与页头折线箭头一致的普通图标和 maskable 图标。"""
import pathlib

from PIL import Image, ImageDraw

BG = '#0d1014'
ACC = '#52e1b5'
# 对应 icon.svg 的 M3 18 10 11 14 15 22 5 M15 5h7v7
LINES = [[(3, 18), (10, 11), (14, 15), (22, 5)], [(15, 5), (22, 5), (22, 12)]]
CENTER = (12.5, 11.5)
SS = 4


def draw(size, maskable=False):
    s = size * SS
    # 最远笔画距中心约 13.01 个单位，maskable 安全半径为 34 × 40% = 13.6。
    unit = s / (34 if maskable else 30)
    width = round(3 * unit)
    radius = width / 2
    mask = Image.new('L', (s, s))
    d = ImageDraw.Draw(mask)
    for line in LINES:
        points = [(round(s / 2 + (x - CENTER[0]) * unit),
                   round(s / 2 + (y - CENTER[1]) * unit)) for x, y in line]
        d.line(points, fill=255, width=width)
        # 每个节点都补一个半径为 1.5 的圆，对应圆形端点和连接。
        for x, y in points:
            d.ellipse((x - radius, y - radius, x + radius, y + radius), fill=255)
    mask = mask.resize((size, size), Image.Resampling.LANCZOS)
    img = Image.new('RGB', (size, size), BG)
    img.paste(ACC, (0, 0, size, size), mask)
    return img.convert('P', palette=Image.Palette.ADAPTIVE, colors=96)


if __name__ == '__main__':
    out = pathlib.Path(__file__).resolve().parent
    for name, size, maskable in [
        ('icon-192.png', 192, False),
        ('icon-512.png', 512, False),
        ('icon-512-maskable.png', 512, True),
    ]:
        draw(size, maskable).save(out / name, optimize=True)
        print('wrote', name, size)
