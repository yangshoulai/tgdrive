"""绘图模型的能力：能否生成、能否编辑、可用尺寸与质量参数（docs/assistant-design.md §44.1）。

管理员手动填写的值优先，其次按型号识别，都没有时按「未识别」处理：两种操作都允许尝试，使用最常见的三种尺寸。"""

from __future__ import annotations

import json
import math
import re
import struct

QUALITIES = ("auto", "low", "medium", "high")
MAX_SIZES = 24
COMMON = ("1024x1024", "1536x1024", "1024x1536")
# 可用尺寸为空表示请求里不带 size，由模型决定。
UNKNOWN = {"generate": True, "edit": True, "sizes": list(COMMON), "quality": True, "source": "unknown"}


def _preset(generate: bool, edit: bool, sizes: str = "", quality: bool = False) -> dict:
    return {"generate": generate, "edit": edit, "sizes": sizes.split(), "quality": quality, "source": "preset"}


# 只收录查到资料的型号，前面的先匹配。edit 指能否用 /images/edits 的表单请求编辑：
# Seedream 经生成接口传参考图、Grok 只接受 JSON，原生接口都用不了，按不支持处理；中转服务做了转换时由管理员手动打开。
_PRESETS = tuple((re.compile(r"(?:^|[/:_-])(?:" + pattern + ")"), value) for pattern, value in (
    (r"gpt-image-2(?!\d)", _preset(True, True, "1024x1024 1536x1024 1024x1536 2048x2048 2048x1536 1536x2048 2048x1152 1152x2048", True)),
    (r"(?:chat)?gpt-image-", _preset(True, True, " ".join(COMMON), True)),
    (r"dall-e-3", _preset(True, False, "1024x1024 1792x1024 1024x1792")),
    (r"dall-e-2", _preset(True, True, "1024x1024 512x512 256x256")),
    (r"seedream-(?:4[-.][05]|5[-.]0)(?!.*pro)", _preset(True, False, "2048x2048 2304x1728 1728x2304 2848x1600 1600x2848 2496x1664 1664x2496 3136x1344")),
    (r"qwen-image-edit", _preset(False, True)),
    (r"qwen-image(?:-2512)?$", _preset(True, False, "1328x1328 1664x928 928x1664 1584x1056 1056x1584")),
    (r"glm-image", _preset(True, False, "1280x1280 1568x1056 1056x1568 1472x1088 1088x1472 1728x960 960x1728")),
    (r"cogview-4", _preset(True, False, "1024x1024 1152x864 864x1152 1344x768 768x1344 1440x720 720x1440")),
    (r"kolors", _preset(True, False, "1024x1024 960x1280 768x1024 720x1440 720x1280")),
    (r"grok-(?:imagine-image|2-image)", _preset(True, False)),
))


def detect(model: str) -> dict | None:
    name = model.strip().lower()
    return next(({**value, "sizes": list(value["sizes"])} for pattern, value in _PRESETS if pattern.search(name)), None)


def resolve(model: str, stored: str | None) -> dict:
    """实际使用的能力。source 为 manual、preset 或 unknown。"""
    if stored:
        try:
            return {**validate(json.loads(stored)), "source": "manual"}
        except ValueError:
            pass
    return detect(model) or {**UNKNOWN, "sizes": list(UNKNOWN["sizes"])}


def dimensions(size: object) -> tuple[int, int] | None:
    match = re.fullmatch(r"(\d{2,5})x(\d{2,5})", size) if isinstance(size, str) else None
    value = (int(match[1]), int(match[2])) if match else None
    return value if value and all(64 <= side <= 8192 for side in value) else None


def validate(value: object) -> dict:
    if not isinstance(value, dict) or set(value) != {"generate", "edit", "sizes", "quality"} \
            or any(not isinstance(value[name], bool) for name in ("generate", "edit", "quality")) or not isinstance(value["sizes"], list):
        raise ValueError("绘图能力格式不正确")
    sizes = list(dict.fromkeys(item.strip().lower().replace("×", "x").replace("*", "x") if isinstance(item, str) else "" for item in value["sizes"]))
    if len(sizes) > MAX_SIZES:
        raise ValueError(f"可用尺寸最多 {MAX_SIZES} 种")
    if not all(dimensions(size) for size in sizes):
        raise ValueError("可用尺寸请写成「宽x高」，例如 1024x1024，每边 64–8192")
    return {"generate": value["generate"], "edit": value["edit"], "sizes": sizes, "quality": value["quality"]}


def nearest(wanted: tuple[int, int], sizes: list[str]) -> str:
    """先选比例最接近的，再选面积最接近的。"""
    def distance(item: str) -> tuple[float, float]:
        width, height = dimensions(item)
        return (round(abs(math.log(width / height) - math.log(wanted[0] / wanted[1])), 3),
                abs(math.log(width * height) - math.log(wanted[0] * wanted[1])))
    return min(sizes, key=distance)


def fit(size: str, caps: dict, source: bytes | None = None) -> str:
    """实际请求的尺寸，返回 auto 表示不发送 size。

    没有指定尺寸时：编辑按原图比例选，生成用列表里的第一个；未识别的模型不确定支持哪些尺寸，交给渠道决定。"""
    sizes, wanted = caps["sizes"], dimensions(size)
    if not sizes or size in sizes:
        return size if size in sizes else "auto"
    if wanted:
        return nearest(wanted, sizes)
    if caps.get("source", "unknown") == "unknown":
        return "auto"
    if source is None:
        return sizes[0]
    original = pixels(source)
    return nearest(original, sizes) if original else "auto"


def pixels(data: bytes) -> tuple[int, int] | None:
    """从文件头读取 PNG、JPEG、WebP 的显示宽高（计入 JPEG 的拍摄方向），读不出时为 None。"""
    try:
        size = _jpeg(data) if data[:2] == b"\xff\xd8" else _webp(data) if data[8:12] == b"WEBP" else struct.unpack(">II", data[16:24]) if data[:4] == b"\x89PNG" else None
    except (struct.error, IndexError):
        return None
    return size if size and size[0] > 0 and size[1] > 0 else None


def _webp(data: bytes) -> tuple[int, int] | None:
    kind = data[12:16]
    if kind == b"VP8X":
        return int.from_bytes(data[24:27], "little") + 1, int.from_bytes(data[27:30], "little") + 1
    if kind == b"VP8L":
        bits, = struct.unpack("<I", data[21:25])
        return (bits & 0x3FFF) + 1, (bits >> 14 & 0x3FFF) + 1
    if kind == b"VP8 ":
        width, height = struct.unpack("<HH", data[26:30])
        return width & 0x3FFF, height & 0x3FFF
    return None


def _jpeg(data: bytes) -> tuple[int, int] | None:
    at, turned = 2, False
    while at + 4 <= len(data) and data[at] == 0xFF:
        marker = data[at + 1]
        if marker == 0xFF:  # 填充字节
            at += 1
            continue
        length, = struct.unpack(">H", data[at + 2:at + 4])
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            height, width = struct.unpack(">HH", data[at + 5:at + 9])
            return (height, width) if turned else (width, height)
        if marker == 0xE1 and data[at + 4:at + 10] == b"Exif\0\0":
            turned = _turned(data[at + 10:at + 2 + length])
        at += 2 + length
    return None


def _turned(tiff: bytes) -> bool:
    """EXIF 方向为 5–8 时，显示的宽高与存储的相反。"""
    try:
        order = "<" if tiff[:2] == b"II" else ">"
        start, = struct.unpack(order + "I", tiff[4:8])
        count, = struct.unpack(order + "H", tiff[start:start + 2])
        for at in range(start + 2, start + 2 + min(count, 200) * 12, 12):
            if struct.unpack(order + "H", tiff[at:at + 2])[0] == 0x0112:
                return struct.unpack(order + "H", tiff[at + 8:at + 10])[0] in (5, 6, 7, 8)
    except struct.error:
        pass
    return False
