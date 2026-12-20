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


def quad(p0, p1, p2, n=48):
    """二次贝塞尔采样，用来把洛雪那条"甩尾"符杠画顺。"""
    pts = []
    for i in range(n + 1):
        t = i / n
        u = 1 - t
        pts.append((
            u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
            u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
        ))
    return pts


def note_mask():
    """音符：两枚大符头 + 两根粗符干 + 一条带甩尾的粗符杠（洛雪 App 图标的形状，去掉下载箭头）。"""
    m = Image.new('L', (W, W), 0)
    d = ImageDraw.Draw(m)

    def head(cx, cy, r, ang=0):
        e = Image.new('L', (int(r * 2 * S) + 2, int(r * 2 * S) + 2), 0)
        ImageDraw.Draw(e).ellipse((1, 1, e.width - 2, e.height - 2), fill=255)
        if ang:
            e = e.rotate(ang, expand=True, resample=Image.BICUBIC)
        m.paste(e, (int(cx * S - e.width / 2), int(cy * S - e.height / 2)), e)

    # 符干（粗，顶端接符杠）
    d.rectangle((82 * S, 52 * S, 104 * S, 156 * S), fill=255)
    d.rectangle((128 * S, 74 * S, 148 * S, 162 * S), fill=255)

    # 符杠：上沿从左符干顶扫到右符干顶，再向下甩出一个尖尾；下沿收回
    up = quad((82, 48), (110, 34), (146, 76)) + quad((146, 76), (162, 92), (158, 122))
    lo = quad((158, 122), (142, 92), (82, 66))
    poly = up + lo
    d.polygon([(x * S, y * S) for x, y in poly], fill=255)

    # 符头（压住符干下端）
    head(68, 152, 23)
    head(129, 158, 24)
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
    nmask = fit_note(note_mask(), 0.74)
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
