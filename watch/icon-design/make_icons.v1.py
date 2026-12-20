#!/usr/bin/env python3
"""洛雪音乐 · 手表快应用图标（圆形，绿色音符，无下载箭头）。

不依赖任何生图模型：音符是几何图形拼出来的（两个符头 + 两根符干 + 一条符杠），
4 倍超采样后缩小，得到干净的抗锯齿边缘。

输出：
  icon-a-dark-disc.png   216x216  深色圆盘 + 绿色渐变音符 + 细绿环（推荐，贴合手表黑底 UI）
  icon-b-green-disc.png  216x216  绿色渐变圆盘 + 白色音符（对比最强，远看最清楚）
  icon-c-note-alpha.png  216x216  透明底 + 绿色渐变音符（系统自带圆底/白底时用）
  preview-*.png          432x432  同上，仅供放大查看
"""
from PIL import Image, ImageDraw
import math, os

S = 4                      # 超采样倍数
CAN = 216                  # 最终边长
W = CAN * S

BRIGHT = (134, 239, 190)   # #86EFBE 取色自原版图标高光
DEEP = (46, 145, 99)       # #2E9163 取色自原版图标暗部
RING = (59, 208, 143)      # #3BD08F


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def vgrad(size, top, bottom):
    img = Image.new('RGB', (1, size))
    d = ImageDraw.Draw(img)
    for y in range(size):
        d.point((0, y), lerp(top, bottom, y / max(1, size - 1)))
    return img.resize((size, size), Image.NEAREST)


def radial(size, inner, outer):
    img = Image.new('RGB', (size, size))
    px = img.load()
    c = (size - 1) / 2
    maxd = math.hypot(c, c)
    for y in range(size):
        for x in range(size):
            t = min(1.0, math.hypot(x - c, y - c) / maxd)
            px[x, y] = lerp(inner, outer, t)
    return img


def note_mask():
    """音符的 alpha 蒙版：两个斜椭圆符头 + 两根符干 + 一条斜符杠。"""
    m = Image.new('L', (W, W), 0)
    d = ImageDraw.Draw(m)

    def head(cx, cy, rx, ry, ang=-18):
        e = Image.new('L', (int(rx * 2 * S) + 2, int(ry * 2 * S) + 2), 0)
        ImageDraw.Draw(e).ellipse((1, 1, e.width - 2, e.height - 2), fill=255)
        e = e.rotate(ang, expand=True, resample=Image.BICUBIC)
        m.paste(e, (int(cx * S - e.width / 2), int(cy * S - e.height / 2)), e)

    # 先画符干和符杠，再用符头盖住它们下端，接缝干净
    d.rectangle((92 * S, 84 * S, 104 * S, 150 * S), fill=255)
    d.rectangle((148 * S, 62 * S, 160 * S, 141 * S), fill=255)
    # 符杠：跟着两根符干顶端斜上去
    d.polygon([(92 * S, 84 * S), (160 * S, 61 * S), (160 * S, 79 * S), (92 * S, 102 * S)], fill=255)

    # 符头最后画，压住符干下端（符干落在符头右侧 1/3 处）
    head(80, 152, 23, 17)
    head(136, 143, 23, 17)
    return m


def fit_note(mask, frac=0.66):
    """把音符裁到实际包围盒，按目标直径缩放并居中，保证视觉重心在圆心上。"""
    bbox = mask.getbbox()
    if not bbox:
        return mask
    cropped = mask.crop(bbox)
    target = int(W * frac)
    scale = min(target / cropped.width, target / cropped.height)
    nw, nh = max(1, int(cropped.width * scale)), max(1, int(cropped.height * scale))
    cropped = cropped.resize((nw, nh), Image.LANCZOS)
    out = Image.new('L', (W, W), 0)
    out.paste(cropped, ((W - nw) // 2, (W - nh) // 2))
    return out


def circle_mask(size, r):
    m = Image.new('L', (size, size), 0)
    c = size / 2
    ImageDraw.Draw(m).ellipse((c - r, c - r, c + r, c + r), fill=255)
    return m


def compose(bg_img, bg_mask, fg_img, fg_mask, out_path):
    canvas = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    if bg_img is not None:
        canvas.paste(bg_img.convert('RGBA'), (0, 0), bg_mask)
    layer = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    layer.paste(fg_img.convert('RGBA'), (0, 0), fg_mask)
    canvas = Image.alpha_composite(canvas, layer)
    small = canvas.resize((CAN, CAN), Image.LANCZOS)
    small.save(out_path)
    canvas.resize((CAN * 2, CAN * 2), Image.LANCZOS).save(out_path.replace('.png', '@432.png'))
    return canvas


def main():
    out = os.path.dirname(os.path.abspath(__file__))
    nmask = fit_note(note_mask(), 0.70)
    green_note = vgrad(W, BRIGHT, DEEP)
    white = Image.new('RGB', (W, W), (255, 255, 255))
    disc = circle_mask(W, 105 * S)

    # A. 深色圆盘 + 绿音符 + 细绿环
    dark = radial(W, (24, 34, 28), (6, 10, 8))
    a = compose(dark, disc, green_note, nmask, os.path.join(out, 'icon-a-dark-disc.png'))
    ring_layer = Image.new('RGBA', (W, W), (0, 0, 0, 0))
    ImageDraw.Draw(ring_layer).ellipse(
        (5 * S, 5 * S, W - 5 * S, W - 5 * S), outline=RING + (140,), width=3 * S)
    a = Image.alpha_composite(a, ring_layer)
    a.resize((CAN, CAN), Image.LANCZOS).save(os.path.join(out, 'icon-a-dark-disc.png'))
    a.resize((CAN * 2, CAN * 2), Image.LANCZOS).save(os.path.join(out, 'icon-a-dark-disc@432.png'))

    # B. 绿色圆盘 + 白音符
    gdisc = vgrad(W, (128, 236, 186), (48, 152, 102))
    compose(gdisc, disc, white, nmask, os.path.join(out, 'icon-b-green-disc.png'))

    # C. 透明底 + 绿音符
    compose(None, None, green_note, nmask, os.path.join(out, 'icon-c-note-alpha.png'))

    # D. 白底圆形 + 绿音符（照洛雪 App 图标：白圆底 + 绿色渐变音符，去掉下载箭头）
    white_disc = Image.new('RGB', (W, W), (255, 255, 255))
    compose(white_disc, disc, green_note, nmask, os.path.join(out, 'icon-d-white-disc.png'))
    def on_watch():
        bg = Image.new('RGBA', (432, 216), (0, 0, 0, 255))
        for i, (name, size, x) in enumerate([
            ('icon-a-dark-disc.png', 72, 24),
            ('icon-b-green-disc.png', 72, 116),
            ('icon-c-note-alpha.png', 72, 208),
            ('icon-d-white-disc.png', 120, 296),
        ]):
            im = Image.open(os.path.join(out, name)).resize((size, size), Image.LANCZOS)
            bg.alpha_composite(im, (x, (216 - size) // 2))
        bg.convert('RGB').save(os.path.join(out, 'preview-on-watch.png'))

    on_watch()
    print('done', sorted(f for f in os.listdir(out) if f.endswith('.png')))


if __name__ == '__main__':
    main()
