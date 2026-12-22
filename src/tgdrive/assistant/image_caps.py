"""绘图模型的能力：能否生成、能否编辑、可用尺寸与质量参数（docs/assistant-design.md §44.1）。

管理员手动填写的值优先，其次按型号识别，都没有时按「未识别」处理：两种操作都允许尝试，使用最常见的三种尺寸。"""

from __future__ import annotations

import json
import math
import re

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


def fit(size: str, sizes: list[str]) -> str:
    """请求的尺寸不在可用列表里时，先选比例最接近的，再选面积最接近的。没有可用尺寸时返回 auto。"""
    wanted = dimensions(size)
    if size in sizes or not sizes or not wanted:
        return size if size in sizes else "auto"

    def distance(item: str) -> tuple[float, float]:
        width, height = dimensions(item)
        return (round(abs(math.log(width / height) - math.log(wanted[0] / wanted[1])), 3),
                abs(math.log(width * height) - math.log(wanted[0] * wanted[1])))
    return min(sizes, key=distance)
