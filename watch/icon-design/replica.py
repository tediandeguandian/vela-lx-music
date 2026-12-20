#!/usr/bin/env python3
"""复刻洛雪音乐（LX Music）图标 —— 手表快应用用。

来源不是"照着画"，而是仓库里的矢量源文件：
  android/app/src/main/res/drawable/ic_launcher_foreground.xml
  路径 1  #5ed698  音符
  路径 2  #4daf7c  下载箭头（本次删除）

音符路径里有一段是"给箭头让位"的缺口（箭头外面还套了一圈白描边），
删掉箭头后必须把缺口按原几何补回去，否则音符会缺一块。
补法：缺口原本穿过的是「符头圆弧」和「符干右缘」，按这两段的几何还原：
  符头圆心 (130.77, 339.49) r=108.47，底部 -> 右侧补完整四分之一圆弧
  符干右缘 x=239.24，从符头最右点一路向上到 y=123.84（与原路径可见段一致）

原图标比例（从 mipmap-xxxhdpi/ic_launcher_round.png 实测）：
  圆盘 r = 0.4557 × 边长，音符高 = 0.7257 × 圆盘直径，音符与圆盘同心

输出（216x216，与 rpk 现用 icon.png 同尺寸）：
  replica-white.png        白圆底 + 绿色音符（与 App 图标一致，推荐）
  replica-white@432.png    放大预览
  replica-transparent.png  透明底 + 绿色音符（系统自带圆形遮罩时用）
  replica-original.png     原版（带箭头），仅作对照
  replica.svg              矢量源，便于改色/改尺寸
"""
import math
import os
import re

from PIL import Image, ImageDraw

# ---------- 原始路径数据（照抄自 ic_launcher_foreground.xml，坐标系 447.94） ----------
NOTE = """M203.81,0.48c-19.67,-3.35 -35.76,11.14 -35.76,31.09v206.17
c-11.64,-4.27 -24.17,-6.72 -37.28,-6.72c-59.9,0 -108.47,48.57 -108.47,108.47
c0,59.9 48.56,108.46 108.47,108.46
c59.9,0 108.47,-48.56 108.47,-108.46v-215.65
c140.15,0 131.72,83.97 115.32,132.2c-6.42,18.88 -2.6,22.05 10.89,7.35
C536.47,77.11 298.38,16.57 203.81,0.48z"""

ARROW = """M301.06,223.88h-50.99c-3.91,0 -7.57,0.95 -10.89,2.52
c-8.62,4.09 -14.61,12.8 -14.61,22.97v76.51h-37.71c-14.08,0 -17.43,8.07 -7.47,18.03
l46.89,46.9l31.25,31.25c4.98,4.99 11.51,7.47 18.03,7.47c6.52,0 13.05,-2.48 18.03,-7.47
l78.15,-78.14c9.95,-9.96 6.61,-18.03 -7.47,-18.03h-37.71v-76.51
C326.57,235.29 315.15,223.88 301.06,223.88z"""

NOTE_COLOR = (94, 214, 152)    # #5ed698
ARROW_COLOR = (77, 175, 124)   # #4daf7c
WHITE = (255, 255, 255)

CAN = 216          # 输出边长
SS = 8             # 超采样倍数
DISC_R = 104       # 圆盘半径（留 4px 安全边距，避免被系统遮罩切边）
NOTE_H_RATIO = 0.7257   # 音符高 / 圆盘直径（实测原图标）


# ---------- 路径解析与光栅化 ----------
def parse_path(d):
    """把 SVG path 解析成折线点列（每段三次贝塞尔细分 48 段）。"""
    tokens = re.findall(r'[MmLlHhVvCcZz]|-?\d*\.?\d+', d)
    pts, i = [], 0
    cx = cy = 0.0
    cmd = None
    while i < len(tokens):
        t = tokens[i]
        if re.match(r'[MmLlHhVvCcZz]', t):
            cmd, i = t, i + 1
            if cmd in 'Zz':
                continue
        if cmd == 'M' or cmd == 'm':
            x, y = float(tokens[i]), float(tokens[i + 1]); i += 2
            if cmd == 'm':
                x, y = cx + x, cy + y
            cx, cy = x, y
            pts.append((cx, cy))
            cmd = 'L' if cmd == 'M' else 'l'
        elif cmd in 'Ll':
            x, y = float(tokens[i]), float(tokens[i + 1]); i += 2
            if cmd == 'l':
                x, y = cx + x, cy + y
            cx, cy = x, y
            pts.append((cx, cy))
        elif cmd in 'Hh':
            x = float(tokens[i]); i += 1
            cx = cx + x if cmd == 'h' else x
            pts.append((cx, cy))
        elif cmd in 'Vv':
            y = float(tokens[i]); i += 1
            cy = cy + y if cmd == 'v' else y
            pts.append((cx, cy))
        elif cmd in 'Cc':
            v = [float(tokens[i + k]) for k in range(6)]; i += 6
            if cmd == 'c':
                v = [cx + v[0], cy + v[1], cx + v[2], cy + v[3], cx + v[4], cy + v[5]]
            p0, p1, p2, p3 = (cx, cy), (v[0], v[1]), (v[2], v[3]), (v[4], v[5])
            for s in range(1, 49):
                u = s / 48
                a, b, c, e = (1 - u) ** 3, 3 * (1 - u) ** 2 * u, 3 * (1 - u) * u * u, u ** 3
                pts.append((a * p0[0] + b * p1[0] + c * p2[0] + e * p3[0],
                            a * p0[1] + b * p1[1] + c * p2[1] + e * p3[1]))
            cx, cy = p3
        else:
            raise ValueError('unsupported path cmd: %r' % cmd)
    return pts


def path_bbox(pts):
    xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
    return min(xs), min(ys), max(xs), max(ys)


def raster(pts, color, size):
    """把折线按 8x 超采样填充，再缩回目标尺寸（抗锯齿）。"""
    big = Image.new('RGBA', (size * SS, size * SS), (0, 0, 0, 0))
    ImageDraw.Draw(big).polygon([(x * SS, y * SS) for x, y in pts], fill=color + (255,))
    return big.resize((size, size), Image.LANCZOS)


def make_tf(ref_pts, size, disc_r, h_ratio):
    """以音符为基准算一次变换：音符高度 = h_ratio × 圆盘直径，且与圆盘同心。
    箭头必须用同一个变换，否则会被独立缩放成畸形大小。"""
    x0, y0, x1, y1 = path_bbox(ref_pts)
    scale = (2 * disc_r * h_ratio) / (y1 - y0)
    c = size / 2
    return scale, (x0 + x1) / 2, (y0 + y1) / 2, c


def apply_tf(pts, tf):
    scale, cx, cy, c = tf
    return [((x - cx) * scale + c, (y - cy) * scale + c) for x, y in pts]


def disc(size, r, color):
    big = Image.new('RGBA', (size * SS, size * SS), (0, 0, 0, 0))
    c = size * SS / 2
    ImageDraw.Draw(big).ellipse((c - r * SS, c - r * SS, c + r * SS, c + r * SS), fill=color + (255,))
    return big.resize((size, size), Image.LANCZOS)


def build(path_d, bg, size=CAN, r=DISC_R, note_h=NOTE_H_RATIO, extra=None):
    note_pts = parse_path(path_d)
    tf = make_tf(note_pts, size, r, note_h)
    canvas = Image.new('RGBA', (size * SS, size * SS), (0, 0, 0, 0))
    if bg is not None:
        canvas.alpha_composite(disc(size, r, bg).resize((size * SS, size * SS), Image.LANCZOS))
    canvas.alpha_composite(raster(apply_tf(note_pts, tf), NOTE_COLOR, size).resize((size * SS, size * SS), Image.LANCZOS))
    if extra:
        e = apply_tf(parse_path(extra), tf)
        canvas.alpha_composite(raster(e, ARROW_COLOR, size).resize((size * SS, size * SS), Image.LANCZOS))
    return canvas.resize((size, size), Image.LANCZOS)


def svg(path_d, bg):
    """矢量源：保留原始 path 数据，只套一个与 PNG 完全一致的 transform。"""
    pts = parse_path(path_d)
    scale, cx, cy, c = make_tf(pts, CAN, DISC_R, NOTE_H_RATIO)
    tx, ty = c - cx * scale, c - cy * scale
    disc_el = ('  <circle cx="%g" cy="%g" r="%g" fill="#ffffff"/>\n' % (c, c, DISC_R)) if bg else ''
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d">\n'
        '%s'
        '  <g transform="translate(%.4f %.4f) scale(%.6f)">\n'
        '    <path fill="#5ed698" d="%s"/>\n'
        '  </g>\n'
        '</svg>\n'
    ) % (CAN, CAN, CAN, CAN, disc_el, tx, ty, scale, path_d.replace('\n', ''))


def main():
    out = os.path.dirname(os.path.abspath(__file__))
    a = build(NOTE, WHITE)
    a.save(os.path.join(out, 'replica-white.png'))
    a.resize((CAN * 2, CAN * 2), Image.LANCZOS).save(os.path.join(out, 'replica-white@432.png'))

    b = build(NOTE, None)
    b.save(os.path.join(out, 'replica-transparent.png'))

    c = build(NOTE, WHITE, extra=ARROW)
    c.save(os.path.join(out, 'replica-original.png'))

    with open(os.path.join(out, 'replica.svg'), 'w', encoding='utf-8') as f:
        f.write(svg(NOTE, True))

    # 与原图标并排对照
    sheet = Image.new('RGB', (CAN * 3 + 40, CAN + 20), (16, 16, 16))
    for i, im in enumerate([c, a, b]):
        sheet.paste(im, (10 + i * (CAN + 10), 10), im)
    sheet.save(os.path.join(out, 'replica-compare.png'))

    x0, y0, x1, y1 = path_bbox(parse_path(NOTE))
    print('note bbox in source coords: %.1f,%.1f -> %.1f,%.1f  (w=%.1f h=%.1f)'
          % (x0, y0, x1, y1, x1 - x0, y1 - y0))
    print('done:', sorted(f for f in os.listdir(out) if f.startswith('replica')))


if __name__ == '__main__':
    main()
