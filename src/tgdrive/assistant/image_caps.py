"""绘图模型的能力：能否生成、能否编辑、可用尺寸、自动尺寸与质量参数（docs/assistant-design.md §44.1）。

管理员手动填写的值优先，其次按型号识别并用公开绘图目录（catalog.IMAGE_URL）的质量档位更新，型号识别不了时只用目录；
都没有时按「未识别」处理：两种操作都允许尝试，使用最常见的三种尺寸，不发送质量参数。"""

from __future__ import annotations

import json
import math
import re
import struct

# 质量档位，由低到高；auto 表示不指定。
LEVELS = ("low", "medium", "high", "xhigh", "max")
QUALITIES = ("auto", *LEVELS)
STANDARD = LEVELS[:3]
MAX_SIZES = 24
COMMON = ("1024x1024", "1536x1024", "1024x1536")
# 可用尺寸为空表示请求里不带 size，由模型决定。auto 指模型能按提示词自己决定尺寸（size=auto）；未识别的模型选 auto 时不发送 size。
UNKNOWN = {"generate": True, "edit": True, "sizes": list(COMMON), "quality": False, "qualities": [], "auto": True, "custom": False, "source": "unknown"}
# 尺寸没有可靠依据的来源：不确定是否接受 auto。
UNSURE = ("unknown", "catalog")


def _preset(generate: bool, edit: bool, sizes: str = "", quality: tuple[str, ...] = (), auto: bool = False, custom: bool = False) -> dict:
    return {"generate": generate, "edit": edit, "sizes": sizes.split(), "quality": bool(quality), "qualities": list(quality), "auto": auto, "custom": custom, "source": "preset"}


_GPT2 = "1024x1024 1536x1024 1024x1536 2048x2048 2048x1536 1536x2048 2048x1152 1152x2048"
# gpt-image-2 起（含 2.5、2.6）接受自定义尺寸，2.5 起多出 xhigh 与 max 两档质量。
# 只收录查到资料的型号，前面的先匹配。edit 指能否用 /images/edits 的表单请求编辑：
# Seedream 经生成接口传参考图、Grok 只接受 JSON，原生接口都用不了，按不支持处理；中转服务做了转换时由管理员手动打开。
_PRESETS = tuple((re.compile(r"(?:^|[/:_-])(?:" + pattern + ")"), value) for pattern, value in (
    (r"gpt-image-2[-.][56](?!\d)", _preset(True, True, _GPT2, LEVELS, True, True)),
    (r"gpt-image-2(?!\d)", _preset(True, True, _GPT2, STANDARD, True, True)),
    (r"(?:chat)?gpt-image-", _preset(True, True, " ".join(COMMON), STANDARD, True)),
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


def detect(model: str, listed: dict | None = None) -> dict | None:
    """自动识别的能力；listed 是公开绘图目录里的条目（parse_catalog）。

    目录描述的是聚合服务统一后的接口：质量档位与原生接口相同，可以直接采用；能传参考图不等于支持 /images/edits，
    尺寸写法也不同，所以型号预设的编辑与尺寸不受目录影响。"""
    name = model.strip().lower()
    preset = next(({**value, "sizes": list(value["sizes"]), "qualities": list(value["qualities"])} for pattern, value in _PRESETS if pattern.search(name)), None)
    if not listed:
        return preset
    levels = {"quality": True, "qualities": list(listed["qualities"])} if listed["qualities"] else {}
    if preset:
        return {**preset, **levels}
    return {**UNKNOWN, "sizes": list(COMMON), "qualities": [], "generate": listed["generate"], "edit": listed["edit"], **levels, "source": "catalog"}


def parse_catalog(data: object) -> dict[str, dict]:
    """公开绘图目录（OpenRouter /api/v1/images/models）→ {模型 ID: 能否生成、能否传参考图、质量档位}；格式不对时抛 ValueError。"""
    result: dict[str, dict] = {}
    items = data.get("data") if isinstance(data, dict) else None
    for item in items if isinstance(items, list) else []:
        params = item.get("supported_parameters") if isinstance(item, dict) else None
        if not isinstance(params, dict) or not isinstance(item.get("id"), str) or not 0 < len(item["id"]) <= 200 or len(result) >= 1000:
            continue
        quality, references = params.get("quality"), params.get("input_references")
        values = quality.get("values") if isinstance(quality, dict) else None
        low, high = (references.get(key) for key in ("min", "max")) if isinstance(references, dict) else (0, 0)
        result[item["id"].lower()] = {"generate": not (isinstance(low, int) and low > 0), "edit": isinstance(high, int) and high > 0,
                                      "qualities": [level for level in LEVELS if isinstance(values, list) and level in values]}
    if not result:
        raise ValueError("绘图模型目录为空或格式无法识别")
    return result


def resolve(model: str, stored: str | None, listed: dict | None = None) -> dict:
    """实际使用的能力。source 为 manual、preset、catalog 或 unknown。"""
    found = detect(model, listed)
    if stored:
        try:
            value = validate(json.loads(stored))
            # 加入自动尺寸之前保存的手动配置没有这一项，按型号识别。
            # 自定义尺寸不这样推断：手动列出尺寸往往正是因为中转服务只认这些。
            # 手动设置只有能否使用质量，具体档位仍按识别结果。
            levels = ((found or {}).get("qualities") or list(STANDARD)) if value["quality"] else []
            return {"auto": bool((found or {}).get("auto")), "custom": False, **value, "qualities": levels, "source": "manual"}
        except ValueError:
            pass
    return found or {**UNKNOWN, "sizes": list(COMMON), "qualities": []}


def dimensions(size: object) -> tuple[int, int] | None:
    match = re.fullmatch(r"(\d{2,5})x(\d{2,5})", size) if isinstance(size, str) else None
    value = (int(match[1]), int(match[2])) if match else None
    return value if value and all(64 <= side <= 8192 for side in value) else None


def validate(value: object) -> dict:
    if not isinstance(value, dict) or set(value) - {"auto", "custom"} != {"generate", "edit", "sizes", "quality"} \
            or any(not isinstance(value[name], bool) for name in value if name != "sizes") or not isinstance(value["sizes"], list):
        raise ValueError("绘图能力格式不正确")
    sizes = list(dict.fromkeys(item.strip().lower().replace("×", "x").replace("*", "x") if isinstance(item, str) else "" for item in value["sizes"]))
    if len(sizes) > MAX_SIZES:
        raise ValueError(f"可用尺寸最多 {MAX_SIZES} 种")
    if not all(dimensions(size) for size in sizes):
        raise ValueError("可用尺寸请写成「宽x高」，例如 1024x1024，每边 64–8192")
    return {"generate": value["generate"], "edit": value["edit"], "sizes": sizes, "quality": value["quality"],
            **{name: value[name] for name in ("auto", "custom") if name in value}}


def nearest(wanted: tuple[int, int], sizes: list[str]) -> str:
    """先选比例最接近的，再选面积最接近的。"""
    def distance(item: str) -> tuple[float, float]:
        width, height = dimensions(item)
        return (round(abs(math.log(width / height) - math.log(wanted[0] / wanted[1])), 3),
                abs(math.log(width * height) - math.log(wanted[0] * wanted[1])))
    return min(sizes, key=distance)


# 自定义尺寸的限制（OpenAI 图片接口文档，gpt-image-2 起）：两边为 16 的倍数、单边与总像素上下限、长短边比例。
STEP, MAX_EDGE, MIN_AREA, MAX_AREA, MAX_RATIO = 16, 3840, 655_360, 8_294_400, 3
# 编辑没有指定尺寸时按原图比例输出，面积与标准竖图、横图相当，不随原图分辨率放大费用。
EDIT_AREA = 1024 * 1536


def _allowed(width: int, height: int) -> bool:
    return (width % STEP == height % STEP == 0 and max(width, height) <= MAX_EDGE and MIN_AREA <= width * height <= MAX_AREA
            and max(width, height) <= MAX_RATIO * min(width, height))


def custom(wanted: tuple[int, int], area: int | None = None) -> str:
    """换算成符合限制的自定义尺寸：先保持比例，再接近要求的面积。"""
    width, height = wanted
    if area is None and _allowed(width, height):
        return f"{width}x{height}"
    ratio = min(MAX_RATIO, max(1 / MAX_RATIO, width / height))
    area = min(MAX_AREA, max(MIN_AREA, area or width * height), MAX_EDGE ** 2 / max(ratio, 1 / ratio))
    ideal = [math.sqrt(area * ratio), math.sqrt(area / ratio)]
    choices = [[(int(side // STEP) + shift) * STEP for shift in range(-2, 4)] for side in ideal]
    best = min(((w, h) for w in choices[0] for h in choices[1] if _allowed(w, h)),
               key=lambda item: (round(abs(math.log(item[0] / item[1] / ratio)), 3), abs(math.log(item[0] * item[1] / area))))
    return "%dx%d" % best


def selectable(caps: dict) -> bool:
    """请求里能否带 size。"""
    return bool(caps["sizes"] or caps.get("custom"))


def fit(size: str, caps: dict, source: bytes | None = None) -> str:
    """实际请求的尺寸，返回 auto 表示由模型决定。

    没有指定尺寸时：编辑按原图比例选，生成在模型支持时用 auto，否则用列表里的第一个；未识别的模型不确定支持哪些尺寸，交给渠道决定。"""
    sizes, wanted = caps["sizes"], dimensions(size)
    if size in sizes:
        return size
    if not selectable(caps):
        return "auto"
    if wanted and caps.get("custom"):
        return custom(wanted)
    if wanted:
        return nearest(wanted, sizes)
    if caps.get("source", "unknown") in UNSURE:
        return "auto"
    if source is None:
        return "auto" if caps.get("auto") else sizes[0] if sizes else COMMON[0]
    original = pixels(source)
    if original and caps.get("custom"):
        return custom(original, EDIT_AREA)
    return nearest(original, sizes) if original else "auto"


def level(quality: str, caps: dict) -> str | None:
    """实际请求的质量：不支持的档位换成最接近的（同样接近时取较低的，不多花钱）；不能指定时为 None。"""
    levels = caps.get("qualities") or []
    if quality == "auto" or not levels:
        return None
    return min(levels, key=lambda item: (abs(LEVELS.index(item) - LEVELS.index(quality)), LEVELS.index(item)))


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
