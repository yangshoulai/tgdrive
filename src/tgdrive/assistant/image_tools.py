"""网页与桌面共用的 AI 绘图工具。只调用管理员配置的 OpenAI Images API。"""

from __future__ import annotations

import asyncio
import base64
import json
import re
import secrets
from dataclasses import replace
from http.client import HTTPException

from ..offline.request import DownloadRequest, checked_url
from . import image_caps, providers, vision
from .tools import DESKTOP, WEB, ToolContext, ToolError, ToolOutput, _int, _str, tool

MAX_BYTES = 16 * 1024 * 1024
MAX_RESPONSE = 4 * ((MAX_BYTES + 2) // 3) + 1024 * 1024
EXTENSIONS = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}
QUALITIES = image_caps.QUALITIES
MAX_COUNT = 9
# 高质量与大尺寸一张可能要四五分钟，渠道默认的 120 秒会在计费后丢掉结果。
SLOW_SECONDS, SLOW_AREA = 480, 2048 * 2048
_SIZE_WORDS = re.compile(r"size|resolution|aspect|尺寸|分辨率|宽高|像素", re.I)
_QUALITY_WORDS = re.compile(r"quality|质量|画质", re.I)


def image_type(data: bytes) -> str:
    mime = vision.sniff(data)
    if mime not in EXTENSIONS or len(data) <= 12:
        raise ToolError("绘图只支持有效的 PNG、JPEG 或 WebP 图片")
    if len(data) > MAX_BYTES:
        raise ToolError("单张绘图图片不能超过 16 MB")
    return mime


async def original(ctx: ToolContext, path: str) -> bytes:
    # 编辑使用原图，不能用识图时优先选择的预览图，也不能从本机或外部网址直接取图。
    key = ctx.resolve(path, allow_root=False)
    if not key or key.endswith("/") or (key.startswith(".tgdrive/") and key not in ctx.attachments.values()):
        raise ToolError("请选择当前对话的图片附件或普通文件")
    info = ctx.objects.head_object(ctx.scope_for(key), key)
    if info.size > MAX_BYTES:
        raise ToolError("待编辑的原图不能超过 16 MB")
    data = bytearray()
    async for part in ctx.read(key):
        if len(data) + len(part) > MAX_BYTES:
            raise ToolError("待编辑的原图不能超过 16 MB")
        data.extend(part)
    image_type(data)
    return bytes(data)


def request_body(fields: dict, source: bytes | None) -> tuple[str, bytes]:
    if source is None:
        return "application/json", json.dumps(fields, ensure_ascii=False).encode()
    mime = image_type(source)
    boundary = "tessera-" + secrets.token_hex(16)
    pieces = [f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
              for key, value in fields.items()]
    pieces.extend([f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="source.{EXTENSIONS[mime]}"\r\n'
                   f'Content-Type: {mime}\r\n\r\n'.encode(), source, f"\r\n--{boundary}--\r\n".encode()])
    return "multipart/form-data; boundary=" + boundary, b"".join(pieces)


def decode_result(raw: bytes) -> tuple[bytes | str, dict]:
    if len(raw) > MAX_RESPONSE:
        raise ToolError("绘图响应超过大小限制")
    try:
        result = json.loads(raw)
        if not isinstance(result["data"], list):
            raise ValueError
        first = result["data"][0]
        if not isinstance(first, dict):
            raise ValueError
        usage = result.get("usage")
        usage = usage if isinstance(usage, dict) else {}
        if isinstance(first.get("b64_json"), str) and first["b64_json"]:
            return base64.b64decode(first["b64_json"], validate=True), usage
        if isinstance(first.get("url"), str):
            return checked_url(first["url"]), usage
    except (KeyError, IndexError, TypeError, ValueError):
        pass
    raise ToolError("绘图渠道没有返回有效图片，请检查模型是否支持 OpenAI Images API")


def patience(timeout: int, fields: dict) -> int:
    """等待绘图响应的秒数：耗时长的请求至少等 SLOW_SECONDS，其余用渠道的超时设置。"""
    width, height = image_caps.dimensions(fields.get("size")) or (0, 0)
    slow = fields.get("quality") in image_caps.LEVELS[2:] or width * height >= SLOW_AREA
    return max(timeout, SLOW_SECONDS) if slow else timeout


def relax(exc: providers.ProviderError, fields: dict, sent: dict, custom: bool) -> bool:
    """渠道明确拒绝质量或尺寸时调整 fields，返回是否值得再请求一次。

    参数校验失败的请求没有生成图片，再请求不会重复计费；其余失败都不重试。多张并发时共用 fields，一张被拒后其余的直接用调整后的参数。"""
    if exc.status not in (400, 422) or exc.code == "content_rejected":
        return False
    size = sent.get("size")
    if "quality" in sent and _QUALITY_WORDS.search(str(exc)):
        fields.pop("quality", None)
    elif size == "auto" and _SIZE_WORDS.search(str(exc)):
        fields.pop("size", None)
    elif custom and size and size not in image_caps.COMMON and _SIZE_WORDS.search(str(exc)):
        # 中转服务可能只接受三种常见尺寸。
        fields["size"] = image_caps.nearest(image_caps.dimensions(size), list(image_caps.COMMON))
    else:
        return False
    return True


async def request_image(endpoint: providers.Endpoint, fields: dict, source: bytes | None, http) -> tuple[bytes, dict]:
    if endpoint.kind != "openai":
        raise ToolError("绘图仅支持 OpenAI 渠道")
    route = "/images/edits" if source is not None else "/images/generations"
    content_type, body = await asyncio.to_thread(request_body, fields, source)
    headers = {**providers._openai_headers(endpoint), "Content-Type": content_type, "Accept": "application/json"}
    request = await providers._open("POST", providers._openai_url(endpoint.base_url, route), headers, body, patience(endpoint.timeout, fields))
    try:
        if request.response is None or request.response.status != 200:
            raise ToolError("绘图接口未返回成功响应，请检查渠道地址")
        raw = await asyncio.to_thread(request.read_all, MAX_RESPONSE + 1)
    except (OSError, HTTPException) as exc:
        raise ToolError("绘图响应中断，请稍后重试") from exc
    finally:
        request.close()
    value, usage = await asyncio.to_thread(decode_result, raw)
    if isinstance(value, str):
        # 兼容只返回临时 URL 的渠道。绝不将 URL 或认证头交给浏览器、聊天模型或日志。
        if http is None:
            raise ToolError("无法读取绘图渠道返回的临时链接")
        try:
            async with http.open(DownloadRequest(value), identity=True) as response:
                if response.status != 200 or (response.size or 0) > MAX_BYTES:
                    raise ToolError("绘图结果不可用或超过 16 MB")
                data = bytearray()
                async for part in response.stream():
                    if len(data) + len(part) > MAX_BYTES:
                        raise ToolError("绘图结果超过 16 MB")
                    data.extend(part)
                value = bytes(data)
        except ToolError:
            raise
        except (OSError, ValueError, HTTPException):
            raise ToolError("无法读取绘图渠道返回的临时图片") from None
    image_type(value)
    return value, usage


COUNT_GUIDE = ("用户明确说了张数时，count 填这个数，只调用一次；没有说明或张数不确定（如「几张」）时省略 count。"
               f"单次最多 {MAX_COUNT} 张，用户要求更多时先生成 {MAX_COUNT} 张并说明。只有画面要求各不相同时才分开调用。"
               "失败或只完成一部分时不自动重试，如实说明完成了几张。"
               "图片生成成功后，即使尺寸、比例或效果与要求不符也不要自行重画，说明差异，由用户决定是否再画。")
SIZE_GUIDE = ("生成新图必须填写 size，写在 prompt 里的比例不会改变图片尺寸。size 的说明写明可以自定义时，按用户要的比例填写宽高；否则从可选尺寸里选：用户提到横图、竖图、壁纸、比例或分辨率时选比例最接近的，"
              "没有完全一致的也要选（如要 9:16，可选里最接近的是 1024x1536 时就用它）；没有提到时按画面内容选（人像偏竖、风景偏横，不确定就用第一个），可选尺寸里有 auto 时也可以用它交给绘图模型决定；用户提了尺寸要求就不要用 auto。编辑省略 size 以保持原图比例。"
              "返回的 actual_size（没有时看 requested_size）与用户要求不同时，说明实际尺寸。")
NO_EDIT_GUIDE = ("- 用户明确要求画图或生成图片时，直接调用 image_generation。当前绘图模型不能编辑已有图片：用户要求修改图片时，"
                 "说明暂不支持，需要管理员配置支持图片编辑的模型，不要用重新生成冒充编辑。用户只要提示词、识图、查找或下载已有图片时不绘图。"
                 "结果已自动显示在对话中，无需编造链接。" + COUNT_GUIDE + SIZE_GUIDE)


def drawing(generate: dict | None, edit: dict | None) -> dict:
    """两种操作各自使用的模型能力，不可用时为 None。"""
    def caps(model: dict | None, operation: str) -> dict | None:
        value = model.get("image", image_caps.UNKNOWN) if model else None
        return value if value and value[operation] else None
    return {"generate": caps(generate, "generate"), "edit": caps(edit, "edit")}


def configured(spec, caps: dict):
    """按当前绘图模型的能力收窄工具定义：没有编辑模型时去掉编辑，尺寸与质量只列模型支持的。"""
    generate, edit = caps["generate"], caps["edit"]
    available = [item for item in (generate, edit) if item]
    properties = dict(spec.parameters["properties"])
    if not edit:
        properties["operation"] = {**properties["operation"], "enum": ["generate"]}
        properties.pop("path")
    sizes = list(dict.fromkeys(size for item in available for size in item["sizes"]))
    # 任一操作支持自定义尺寸时不限定取值，由 image_caps.fit 换算成合规的宽高。
    free = any(item.get("custom") for item in available)
    if sizes or free:
        # 只有绘图模型自己能决定尺寸时才提供 auto，不能用它代替默认的方图。
        auto = generate["auto"]
        note = "宽x高。生成新图时必填，选比例最接近的" + ("；用户没有尺寸要求时可用 auto，由绘图模型决定" if auto else "") + ("；编辑时省略则按原图比例" if edit else "")
        if generate.get("custom"):
            note += "。可以自定义：按用户要的比例填写宽高（如 9:16 填 1152x2048、21:9 填 1904x816），程序会微调到模型允许的值；用户没有要求高分辨率时总像素不超过约 400 万。用户说 1K、2K、4K 时按比例取相应大小：1K 如 1024x1024、1536x1024，2K 如 2048x2048、2048x1152、1152x2048，4K 横图 3840x2160、竖图 2160x3840、方图最大 2880x2880"
        if edit and (edit["sizes"], edit.get("custom")) != (generate["sizes"], generate.get("custom")):
            note += "。" + "；".join(f"{label}可用 {'任意比例' if item.get('custom') else '、'.join(item['sizes']) or '仅 auto'}" for label, item in (("生成", generate), ("编辑", edit)))
        if free and sizes:
            note += "。常用尺寸：" + "、".join(sizes)
        properties["size"] = {"type": "string", **({} if free else {"enum": ["auto", *sizes] if auto else sizes}), "description": note}
    else:
        properties.pop("size")
    levels = [value for value in image_caps.LEVELS if any(value in item.get("qualities", ()) for item in available)]
    if levels:
        properties["quality"] = {"type": "string", "enum": ["auto", *levels], "description":
                                 "画面精细程度，越高越慢、费用越高。只在用户明确要求时填写：草稿、快速或省钱用 low，"
                                 f"精细、高质量、用于印刷用 {'high' if 'high' in levels else levels[-1]}"
                                 + (f"，明确要最高质量时用 {levels[-1]}" if levels[-1] in ("xhigh", "max") else "")
                                 + "；没有提到就省略。1K、2K、4K 说的是分辨率，用 size 表示，不要用这个参数代替"}
    else:
        properties.pop("quality")
    # 编辑可以省略尺寸，所以只在仅能生成时写进必填，其余由执行时检查。
    required = [*spec.parameters["required"], *(["size"] if "size" in properties and not edit else [])]
    changes = {} if edit else {"description": "根据文字生成新图片，可一次生成多张。结果显示在聊天中，用户可保存或下载。", "guide": NO_EDIT_GUIDE}
    return replace(spec, parameters={**spec.parameters, "properties": properties, "required": required}, **changes)


# 涉及私密空间的对话不能把内容发给绘图渠道；标记是永久的，只能新建对话。
PRIVATE_BLOCKED = "这个对话涉及私密空间，不能使用 AI 绘图。请离开私密空间页面，新建对话后再试"


def failure(exc: providers.ProviderError, edit: bool, size: str | None) -> str:
    """渠道拒绝时只给出类别与处理办法，不带渠道返回的原文。"""
    text, note = str(exc), f"（HTTP {exc.status}）" if exc.status else ""
    if exc.code == "content_rejected":
        reason = f"绘图服务拒绝了这次的内容{note}，可能不符合它的使用规范。请用户调整描述后再试，不要改写后自行重画"
    elif exc.status in (400, 422) and size and _SIZE_WORDS.search(text):
        reason = f"绘图模型不接受尺寸 {size}{note}。请管理员在「渠道与模型」中核对这个模型的可用尺寸"
    elif edit and (exc.status in (404, 405) or exc.status in (400, 422) and re.search(r"(not|n't|un)\s?support|不支持", text, re.I)):
        reason = f"绘图渠道没有接受图片编辑请求{note}，这个模型可能不支持编辑。请管理员在「渠道与模型」中核对它的绘图能力"
    else:
        reason = f"绘图请求失败{note}，请检查渠道、模型和超时设置"
    return reason


@tool("image_generation", "AI 绘图", "images", "read",
      "根据文字生成新图片，可一次生成多张，或按指令编辑指定的原图。编辑时传入 path，原图保持不变。结果显示在聊天中，用户可保存或下载。",
      {"operation": {"type": "string", "enum": ["generate", "edit"]},
       "prompt": {"type": "string", "description": "画面要求或编辑指令，保留用户想要的细节，不包含文件路径或凭据"},
       "path": {"type": "string", "description": "仅编辑时填写。普通文件路径或本对话的「附件:名称」，不要填写网址"},
       "size": {"type": "string", "enum": ["auto", *image_caps.COMMON]}, "quality": {"type": "string", "enum": list(QUALITIES)},
       "count": {"type": "integer", "minimum": 1, "maximum": MAX_COUNT, "description": "生成张数。只在用户明确说了张数时填写，否则省略"}},
      ("operation", "prompt"), clients=WEB | DESKTOP, default_enabled=False, timeout=600,
      params={"model_id": (0, 0, 2147483647, "默认绘图模型"), "edit_model_id": (0, 0, 2147483647, "图片编辑模型"),
              "default_count": (1, 1, MAX_COUNT, "默认生成张数（用户没有说明时）"), "max_calls": (4, 1, 10, "每轮最多调用次数")},
      warning="可能产生绘图费用，编辑时会将原图发送给绘图渠道",
      guide="- 用户明确要求画图、生成或修改图片时，直接调用 image_generation。新图用 generate，编辑用 edit 并传入用户指定的原图路径或附件名。"
            "即使聊天模型不能识图，也可以把指定的图片交给绘图模型编辑。"
            "「刚才那张图」指最近一次绘图结果的附件，沿用返回的「附件:名称」。原图不明确时先询问。用户只要提示词、识图、查找或下载已有图片时不绘图。"
            "结果已自动显示在对话中，无需编造链接。" + COUNT_GUIDE + SIZE_GUIDE)
async def image_generation(ctx: ToolContext, args: dict) -> ToolOutput:
    if ctx.private:
        raise ToolError(PRIVATE_BLOCKED)
    if ctx.draw is None:
        raise ToolError("当前对话不能使用 AI 绘图")
    prompt, path = _str(args, "prompt", limit=16000), _str(args, "path", limit=1024)
    size, quality = args.get("size") or "auto", args.get("quality") or "auto"
    # 有的聊天模型会漏填 operation：是否给了原图已经说明了意图，不必退回重来。
    omitted = not args.get("operation")
    operation = args.get("operation") or ("edit" if path else "generate")
    # 逐项说明哪个参数不对。笼统的报错会让模型去改尺寸、删减用户的描述，却补不上真正缺的那一项。
    problems = [text for bad, text in (
        (operation not in ("generate", "edit"), "operation 只能是 generate（生成新图）或 edit（编辑原图）"),
        (not prompt, "缺少 prompt（画面要求或编辑指令）"),
        (not isinstance(size, str) or size != "auto" and not image_caps.dimensions(size), "size 应为「宽x高」，例如 1024x1536"),
        (quality not in QUALITIES, f"quality 只能是 {'、'.join(QUALITIES)}")) if bad]
    if problems:
        raise ToolError("；".join(problems) + "。本次没有绘图，也没有发送给绘图服务，不是内容或长度的问题：只改正这些参数，其余保持不变再调用")
    if (operation == "edit") != bool(path):
        raise ToolError("编辑时必须指定一张原图，生成新图时请省略 path")
    caps = (ctx.drawing or {"generate": image_caps.UNKNOWN, "edit": image_caps.UNKNOWN})[operation]
    if caps is None:
        raise ToolError("没有配置支持图片编辑的绘图模型，请管理员在「权限与工具」中选择" if path else "绘图模型不支持生成新图")
    if not path and image_caps.selectable(caps) and (not args.get("size") or size == "auto" and not caps["auto"]):
        # 在计入次数和请求渠道之前拒绝，不产生费用。
        raise ToolError(f"生成新图必须填写 size，写在 prompt 里的比例不生效。{'请按需要的比例填写宽高，例如' if caps.get('custom') else '请选比例最接近的：'}{'、'.join(caps['sizes'] or image_caps.COMMON)}。本次没有绘图，请补上 size 再调用")
    if ctx.redact and ctx.redact(prompt) != prompt:
        raise ToolError("绘图指令中含有敏感信息，未发送")
    count = _int(args, "count", ctx.params.get("default_count", 1), 1, MAX_COUNT)
    calls = ctx.state.get("image_calls", 0)
    if calls >= ctx.params["max_calls"]:
        raise ToolError("已达到本轮绘图次数上限")
    ctx.state["image_calls"] = calls + 1
    source = await original(ctx, path) if path else None
    wanted, size = size, image_caps.fit(size, caps, source)
    fields = {"prompt": prompt, "n": 1}
    # 未识别的模型不确定是否接受 auto，不发送 size。
    if size != "auto" or image_caps.selectable(caps) and caps["auto"] and caps["source"] not in image_caps.UNSURE:
        fields["size"] = size
    level = image_caps.level(quality, caps)
    if level:
        fields["quality"] = level
    planned = dict(fields)
    attachments, error = await ctx.draw(fields, source, count)
    # 渠道可能不按请求的尺寸返回，以图片文件里的宽高为准。
    actual = list(dict.fromkeys(filter(None, [item.pop("pixels", None) for item in attachments])))
    names = ["附件:" + item["name"] for item in attachments]
    notes = ["没有填写 operation，已按生成新图处理"] if omitted and not path else []
    if wanted not in ("auto", size):
        notes.append(f"模型不接受 {wanted}，已改用{'默认尺寸' if size == 'auto' else ' ' + size}")
    if quality != "auto" and quality != level:
        notes.append(f"模型不支持质量 {quality}，已改用 {level}" if level else "模型不能指定质量，已按默认质量生成")
    # ctx.draw 会按渠道的拒绝调整 fields（relax）。
    if fields.get("size") != planned.get("size"):
        size = fields.get("size", "auto")
        notes.append(f"渠道不接受尺寸 {planned['size']}，已改用{'默认尺寸' if size == 'auto' else ' ' + size}")
    if "quality" in planned and "quality" not in fields:
        notes.append("渠道不接受质量参数，已按默认质量生成")
    if error:
        notes.append(f"要求 {count} 张，完成 {len(names)} 张。{error}")
    result = ({"attachment": names[0], "size": attachments[0]["size"]} if len(names) == 1 else {"attachments": names})
    done = "图片已编辑" if path else "图片已生成"
    return ToolOutput({**result, "count": len(names), "status": "图片已显示，可保存或下载。尺寸或效果与要求不符时说明差异，不要自行重画", "requested_size": size,
                       **({"quality": fields["quality"]} if "quality" in fields else {}),
                       **({"actual_size": "、".join(actual)} if actual else {}),
                       **({"note": "；".join(notes)} if notes else {})},
                      f"{done}（完成 {len(names)} / {count} 张）" if error else done if count == 1 else f"{done} {count} 张", items=len(names),
                      # attachment 始终是第一张，多张时 attachments 列出全部，旧页面仍能显示第一张。
                      event={"type": "image", "operation": operation, "attachment": attachments[0],
                             **({"attachments": attachments} if len(attachments) > 1 else {})})
