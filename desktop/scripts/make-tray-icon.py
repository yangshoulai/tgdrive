"""生成 Windows 托盘用的彩色图标 assets/tray-win.ico（与 build/icon.svg 同构的瓦片标志，铺满画布、不留系统图标的边距）。
Windows 托盘按缩放比例取 16／20／24／32 像素，任务栏更大时取 48。用法：python3 desktop/scripts/make-tray-icon.py（需要 Pillow）。"""
from pathlib import Path
from PIL import Image, ImageDraw

SIZE = 1024
unit = SIZE / 32  # build/icon.svg 里瓦片标志的坐标系是 32×32
BASE = (11, 12, 19)
image = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
draw = ImageDraw.Draw(image)
draw.rounded_rectangle((0, 0, SIZE - 1, SIZE - 1), radius=round(SIZE * 185 / 824), fill=BASE + (255,))



def tile(x, y, opacity):
    # ImageDraw 不做混合：半透明的白色先和底色混好，再画成不透明的颜色，浅色任务栏上才不会透出背景。
    color = tuple(round(255 * opacity + channel * (1 - opacity)) for channel in BASE) + (255,)
    draw.rounded_rectangle((x * unit, y * unit, (x + 10) * unit, (y + 10) * unit), radius=2.4 * unit, fill=color)


tile(5, 5, 1)
tile(5, 17, .6)
tile(17, 17, .32)
# 右上角的纸飞机：圆角三角形用加粗的描边模拟（与 icon.svg 的 stroke-linejoin=round 一致）。
corner = [(18.2 * unit, 6.2 * unit), (25.8 * unit, 6.2 * unit), (25.8 * unit, 13.8 * unit)]
draw.polygon(corner, fill=(240, 162, 46, 255))
for a, b in zip(corner, corner[1:] + corner[:1]):
    draw.line((a, b), fill=(240, 162, 46, 255), width=round(2.4 * unit))
for point in corner:
    r = 1.2 * unit
    draw.ellipse((point[0] - r, point[1] - r, point[0] + r, point[1] + r), fill=(240, 162, 46, 255))
draw.line(((25.1 * unit, 6.9 * unit), (22.2 * unit, 9.8 * unit)), fill=(194, 122, 16, 255), width=round(1.1 * unit))

out = Path(__file__).resolve().parent.parent / "assets" / "tray-win.ico"
image.save(out, sizes=[(16, 16), (20, 20), (24, 24), (32, 32), (48, 48)])
image.resize((64, 64), Image.LANCZOS).save(Path("/tmp/tray-win-preview.png"))
print(out)
