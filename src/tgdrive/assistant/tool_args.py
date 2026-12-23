"""工具参数的统一整理（docs/assistant-design.md §47.2）：在交给工具之前按参数结构修正常见的类型写法，并指出不认识的参数。

只做没有歧义的转换（"5" → 5、"true" → true、写成字符串的 JSON 数组或对象、单个字符串 → 一项的数组）；
取值范围、枚举与必填仍由各工具自己校验，它们的提示更具体。
"""

from __future__ import annotations

import difflib
import json
import re

_INTEGER = re.compile(r"[+-]?\d{1,15}")


def _types(schema: dict) -> tuple[str, ...]:
    kind = schema.get("type")
    return tuple(kind) if isinstance(kind, list) else (kind,) if isinstance(kind, str) else ()


def _coerce(schema: dict, value):
    kinds = _types(schema)
    if not kinds or "string" in kinds and isinstance(value, str):
        return value
    if isinstance(value, str):
        text = value.strip()
        if "integer" in kinds and _INTEGER.fullmatch(text):
            return int(text)
        if "boolean" in kinds and text.lower() in ("true", "false"):
            return text.lower() == "true"
        if "array" in kinds or "object" in kinds:
            if text[:1] in ("[", "{"):
                try:
                    parsed = json.loads(text)
                except ValueError:
                    parsed = None
                if isinstance(parsed, list) and "array" in kinds or isinstance(parsed, dict) and "object" in kinds:
                    return _coerce(schema, parsed)
            if "array" in kinds and text and _types(schema.get("items") or {}) == ("string",):
                return [value]
        return value
    if isinstance(value, float) and "integer" in kinds and value.is_integer():
        return int(value)
    if isinstance(value, list) and "array" in kinds and isinstance(schema.get("items"), dict):
        return [_coerce(schema["items"], item) for item in value]
    if isinstance(value, dict) and "object" in kinds and isinstance(schema.get("properties"), dict):
        return {key: _coerce(schema["properties"].get(key) or {}, item) for key, item in value.items()}
    return value


def normalize(schema: dict, arguments: dict) -> tuple[dict, list[str]]:
    """返回 (整理后的参数, 不认识的参数名)。可选参数写成 null 等同于没有传。"""
    properties = schema.get("properties") or {}
    required = set(schema.get("required") or ())
    result, unknown = {}, []
    for name, value in arguments.items():
        definition = properties.get(name)
        if definition is None:
            unknown.append(name)
            result[name] = value
        elif value is None and name not in required and "null" not in _types(definition):
            continue
        else:
            result[name] = _coerce(definition, value)
    return result, unknown


def explain(schema: dict, unknown: list[str]) -> str:
    """不认识的参数的说明，附上最接近的参数名。"""
    known = list(schema.get("properties") or {})
    parts = []
    for name in unknown[:5]:
        close = difflib.get_close_matches(name, known, 1, 0.6)
        parts.append(f"{name[:40]}（是否想用 {close[0]}？）" if close else name[:40])
    return f"不支持的参数：{'、'.join(parts)}。可用参数：{'、'.join(known) or '（无）'}"


def target(arguments: dict) -> str:
    """执行中显示的操作对象：路径、关键词或地址，最多 80 字。"""
    match = arguments.get("match") if isinstance(arguments.get("match"), dict) else {}
    for value in (arguments.get("path"), arguments.get("query"), arguments.get("question"), arguments.get("url"), arguments.get("target"),
                  match.get("path"), match.get("glob")):
        if isinstance(value, str) and value.strip():
            return " ".join(value.split())[:80]
    for name in ("paths", "sources", "terms", "urls"):
        value = arguments.get(name)
        if isinstance(value, list) and value and isinstance(value[0], str):
            return value[0][:80] + (f" 等 {len(value)} 项" if len(value) > 1 else "")
    return ""
