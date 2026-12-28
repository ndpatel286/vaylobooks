#!/usr/bin/env python3
"""VayloBooks logo: navy rounded tile + open book whose valley forms a V.
Left page white, right page orange (#F97316). Drawn at 4x, downscaled."""
from PIL import Image, ImageDraw, ImageFont

S = 4  # supersample
NAVY = (10, 27, 61)        # #0A1B3D
ORANGE = (249, 115, 22)    # #F97316
WHITE = (255, 255, 255)
TAG = (199, 210, 228)      # light steel for tagline

def u(v):  # unit in 1024-space -> px
    return v * S

def rounded(draw, box, r, fill):
    draw.rounded_rectangle(box, radius=r, fill=fill)

def book(draw, cx, top, w, h):
    """Draw the open book centred at cx. Pages dip in the middle (the V)."""
    hw = w / 2
    valley_top = top + h * 0.30
    left = [
        (cx - hw, top + h * 0.10),
        (cx - hw * 0.5, top + h * 0.20),
        (cx, valley_top),
        (cx, top + h),
        (cx - hw * 0.5, top + h * 0.94),
        (cx - hw, top + h * 0.82),
    ]
    right = [(2 * cx - x, y) for (x, y) in left]
    draw.polygon([(u(x), u(y)) for x, y in left], fill=WHITE)
    draw.polygon([(u(x), u(y)) for x, y in right], fill=ORANGE)
    # spine line in deep navy
    draw.line([(u(cx), u(valley_top)), (u(cx), u(top + h))], fill=(6, 16, 38), width=u(7))

def mark(size=1024):
    img = Image.new("RGBA", (u(1024), u(1024)), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    rounded(d, [0, 0, u(1024), u(1024)], u(210), NAVY)
    book(d, 512, 272, 680, 470)
    return img.resize((size, size), Image.LANCZOS)

m = mark(1024)
m.save("/home/hatch/workspace/vaylobooks/public/logo-mark.png")

# favicon set
m.save("/home/hatch/workspace/vaylobooks/public/favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])
m.resize((32, 32), Image.LANCZOS).save("/home/hatch/workspace/vaylobooks/public/favicon-32.png")
m.resize((180, 180), Image.LANCZOS).save("/home/hatch/workspace/vaylobooks/public/apple-touch-icon.png")
m.resize((192, 192), Image.LANCZOS).save("/home/hatch/workspace/vaylobooks/public/icon-192.png")

# og / lockup image 1200x630 (drawn at 2x)
W, H = 1200, 630
og = Image.new("RGB", (W * 2, H * 2), NAVY)
d = ImageDraw.Draw(og)
tile = mark(680)
og.paste(tile, (120, (H * 2 - 680) // 2), tile)
bold = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
f_title = ImageFont.truetype(bold, 168)
f_tag = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 62)
x = 900
d.text((x, 440), "Vaylo", font=f_title, fill=WHITE)
w_vaylo = d.textlength("Vaylo", font=f_title)
d.text((x + w_vaylo, 440), "Books", font=f_title, fill=ORANGE)
d.text((x + 4, 660), "Bookkeeping that speaks Canadian", font=f_tag, fill=TAG)
og = og.resize((W, H), Image.LANCZOS)
og.save("/home/hatch/workspace/vaylobooks/public/og-image.png")
print("assets written")
