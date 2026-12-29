"""模型服务适配：OpenAI Chat Completions／Responses 与 Anthropic，均为流式请求。

渠道地址只能由管理员配置（可以是本机 Ollama），所以这里不走离线下载的 SafeHttpClient；
错误信息一律脱敏后才离开本模块：不含 API Key、请求头、URL 查询串与长令牌。
"""

from __future__ import annotations

import asyncio
import base64
import datetime
import hashlib
import http.client
import json
import re
import secrets
import ssl
import threading
import time
from email.utils import parsedate_to_datetime
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from urllib.parse import urlsplit


REASONING_LIMIT = 20000


class ProviderError(Exception):
    """模型服务返回错误或无法连接。message 已脱敏，可以展示与写入调用日志。"""

    def __init__(self, message: str, *, status: int | None = None, code: str = "upstream_error", retryable: bool = False,
                 retry_after: float | None = None, upstream: str | None = None, images: int | None = None):
        super().__init__(message)
        self.status, self.code, self.retryable = status, code, retryable
        # code 为 image_limit 时，这个服务一次最多接受的图片数；没有写明时为 None，完全不接受图片时为 0。
        self.images = images
        # 上游自己的错误代码（如 invalid_prompt），只接受标识符形式，可以写进调用日志。
        self.upstream = upstream
        # 服务端要求的等待秒数（Retry-After），没有给出时为 None，由调用方按退避计算。
        self.retry_after = retry_after


def retry_after(value: str | None) -> float | None:
    """解析 Retry-After（秒数或 HTTP 日期）；无法解析或为负时返回 None。"""
    if not value:
        return None
    value = value.strip()
    try:
        seconds = float(value)
    except ValueError:
        try:
            seconds = (parsedate_to_datetime(value) - datetime.datetime.now(datetime.timezone.utc)).total_seconds()
        except (TypeError, ValueError, OverflowError):
            return None
    return seconds if seconds >= 0 else None


_SECRETISH = re.compile(r"(?i)(sk-[A-Za-z0-9_\-]{6,}|bearer\s+\S+|api[-_]?key\S*|[A-Za-z0-9_\-]{32,})")


def scrub(text: object, limit: int = 300) -> str:
    """移除形如密钥的长串与查询参数，截断到 limit 个字符。"""
    value = str(text or "")
    value = re.sub(r"(?i)(authorization|x-api-key|api[-_]?key|proxy-authorization)\s*[\"\']?\s*[:=]\s*[\"\']?[^\r\n,;]+", "•••", value)
    value = re.sub(r"https?://\S+", lambda m: m.group(0).split("?", 1)[0], value)
    value = _SECRETISH.sub("•••", value)
    value = " ".join(value.split())
    return value[:limit]


@dataclass
class ToolDef:
    name: str
    description: str
    parameters: dict


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: str  # 原始 JSON 文本，由调用方解析与校验


@dataclass
class Reply:
    text: str = ""
    reasoning: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    finish: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    upstream_id: str | None = None
    ttfb_ms: int | None = None
    status: int | None = None
    # 仅供同一模型续接，不进入可见消息或导出；不包含可见的思考正文。
    continuation: list[dict] = field(default_factory=list)
    continuation_key: str | None = None
    phase: str | None = None


@dataclass
class Endpoint:
    kind: str
    base_url: str
    api_key: str | None
    headers: dict[str, str]
    timeout: int
    protocol: str = "chat_completions"


def prepare_messages(endpoint: Endpoint, model_id: int, messages: list[dict]) -> tuple[list[dict], str | None]:
    """内部续接状态仅交给原来的模型、地址与凭据；其他请求只得到普通对话历史。"""
    binding = None
    if endpoint.kind == "openai" and endpoint.protocol == "responses":
        binding = hashlib.sha256(json.dumps([model_id, endpoint.base_url, endpoint.api_key, endpoint.headers],
                                            sort_keys=True).encode()).hexdigest()
    prepared = []
    for message in messages:
        value = {key: item for key, item in message.items() if key not in ("_responses", "_responses_items", "_responses_phase")}
        opaque = message.get("_responses")
        if binding and isinstance(opaque, dict) and opaque.get("binding") == binding:
            value["_responses_items"] = opaque.get("items") or []
            value["_responses_phase"] = opaque.get("phase")
        prepared.append(value)
    return prepared, binding


# ---------- HTTP ----------

class _Request:
    """在线程中执行一次 HTTP 请求；close() 可从事件循环线程调用以中止读取。"""

    def __init__(self, method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float):
        self.method, self.url, self.headers, self.body, self.timeout = method, url, headers, body, timeout
        self.conn: http.client.HTTPConnection | None = None
        self.response: http.client.HTTPResponse | None = None
        self._closed = threading.Event()

    def open(self) -> int:
        parts = urlsplit(self.url)
        port = parts.port
        if parts.scheme == "https":
            self.conn = http.client.HTTPSConnection(parts.hostname, port, timeout=self.timeout, context=ssl.create_default_context())
        else:
            self.conn = http.client.HTTPConnection(parts.hostname, port, timeout=self.timeout)
        path = parts.path or "/"
        if parts.query:
            path += "?" + parts.query
        self.conn.request(self.method, path, body=self.body, headers=self.headers)
        self.response = self.conn.getresponse()
        return self.response.status

    def read(self, size: int = 16384) -> bytes:
        if self._closed.is_set() or self.response is None:
            return b""
        return self.response.read1(size)

    def read_all(self, limit: int = 4 * 1024 * 1024) -> bytes:
        data = bytearray()
        while len(data) < limit:
            chunk = self.read(65536)
            if not chunk:
                break
            data.extend(chunk)
        return bytes(data)

    def close(self) -> None:
        self._closed.set()
        if self.conn is not None:
            try:
                self.conn.close()
            except OSError:
                pass


async def _open(method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float) -> _Request:
    request = _Request(method, url, headers, body, timeout)
    try:
        status = await asyncio.to_thread(request.open)
    except asyncio.CancelledError:
        request.close()
        raise
    except ssl.SSLCertVerificationError as exc:
        request.close()
        raise ProviderError("模型服务的 HTTPS 证书校验失败", code="tls_error") from exc
    except (TimeoutError, OSError, http.client.HTTPException) as exc:
        request.close()
        raise ProviderError(f"无法连接模型服务：{type(exc).__name__}", code="connect_error", retryable=True) from exc
    if status >= 400:
        wait = retry_after(request.response.getheader("Retry-After") if request.response is not None else None)
        try:
            raw = await asyncio.to_thread(request.read_all, 65536)
        except (OSError, http.client.HTTPException):
            raw = b""
        finally:
            request.close()
        error = _status_error(status, raw)
        error.retry_after = wait
        raise error
    return request


# 各家「上下文超长」的错误码与文案（OpenAI context_length_exceeded、Anthropic prompt is too long、各类兼容服务）。
_OVERFLOW = re.compile(r"context[_ ]length[_ ]exceeded|maximum context length|context window|prompt is too long|"
                       r"input is too long|too many (input )?tokens|exceeds? the (model'?s? )?(maximum|max) (context|input)|"
                       r"reduce the length|上下文.{0,6}(超出|过长|超过)", re.I)


def is_overflow(*texts: object) -> bool:
    return any(isinstance(text, str) and _OVERFLOW.search(text) for text in texts)


# 图片数量超过服务的上限，或者服务根本不接受图片。目录里的「支持识图」不说明一次能看几张，只能从报错里得知。
_IMAGE_COUNT = re.compile(r"too many images|(?:max(?:imum)?(?: of)?|at most|up to|limit(?: of| is)?)[ :]*\d+ images?|"
                          r"images?[^.]{0,40}(?:exceed|limit)[^.]{0,30}\d|图片(?:数量|张数)?.{0,8}(?:过多|最多|超过|上限)", re.I)
_IMAGE_NONE = re.compile(r"(?:does ?n[o']t|do(?:es)? not|not|un)[ -]?support\w*[^.]{0,40}\b(?:image|vision|multi-?modal)|"
                         r"\b(?:image|vision|multi-?modal)\w*(?: input| url)?s?[^.]{0,20}(?:(?:is|are) not (?:supported|allowed|enabled)|unsupported)|不支持.{0,6}(?:图片|图像|识图)", re.I)


def _image_limit(message: str) -> tuple[bool, int | None]:
    """（是不是图片数量或能力的限制，最多几张）。"""
    # 单张图片太大、像素太高是另一回事，减少张数没有用。
    if _IMAGE_COUNT.search(message) and not re.search(r"\b(?:bytes|[kmg]b|pixels?|dimensions?|size)\b|大小|像素|\d\s*[KMG]B", message, re.I):
        numbers = [int(value) for value in re.findall(r"(?<![\d.])\d{1,3}(?![\d.])", message)]
        # 说明里常同时写出这次的张数和上限，取较小的一个。
        return True, min((value for value in numbers if value > 0), default=None)
    return (True, 0) if _IMAGE_NONE.search(message) else (False, None)


def _error_detail(error: object) -> tuple[str, bool]:
    """错误对象 → (脱敏前的说明, 是否上下文超长)。"""
    if isinstance(error, dict):
        message = str(error.get("message") or error.get("type") or "")
        return message, is_overflow(message, error.get("code"), error.get("type"))
    return str(error or ""), is_overflow(str(error or ""))


# 流式响应中途返回的错误没有 HTTP 状态码，按错误类型判断是不是暂时的。
_TEMPORARY = re.compile(r"overloaded|rate_?limit|server_?error|api_error|timeout|timed out|unavailable|try again|internal", re.I)


_RATE = re.compile(r"rate_?limit|too_?many_?requests", re.I)
# 内容审核拒绝：先看错误代码，再看说明文字（不少中转服务只在说明里写原因）。
_REJECTED_CODE = re.compile(r"content_?(policy|filter|moderation)|moderation|policy_?violation|invalid_prompt|sensitive_?(word|content)|data_?inspection", re.I)
_REJECTED_TEXT = re.compile(r"content (management )?policy|usage polic(y|ies)|safety (system|reasons|polic)|violat\w*[^.]{0,40}polic"
                            r"|(was|were|been) flagged|内容审核|敏感词|敏感内容|内容违规|违规内容|不合规", re.I)
_UPSTREAM_CODE = re.compile(r"[A-Za-z][A-Za-z0-9_.\-]{0,47}")


def _upstream_code(error: object) -> str | None:
    """上游错误代码；说明文字、数字和形如密钥的内容都不返回。"""
    if not isinstance(error, dict):
        return None
    return next((mark for mark in (error.get("code"), error.get("type")) if isinstance(mark, str) and mark not in ("error", "response.failed")
                 and _UPSTREAM_CODE.fullmatch(mark) and scrub(mark) == mark), None)


def _rejected(error: object, message: str) -> bool:
    """模型服务是否因为内容不合规而拒绝：换个时间重试没有用，需要修改内容或换模型。"""
    marks = (error.get("type"), error.get("code")) if isinstance(error, dict) else ()
    return any(isinstance(mark, str) and _REJECTED_CODE.search(mark) for mark in marks) or bool(_REJECTED_TEXT.search(message))


def stream_error(error: object) -> "ProviderError":
    message, overflow = _error_detail(error)
    upstream = _upstream_code(error)
    text = f"模型服务返回错误：{scrub(message)}"
    if overflow:
        return ProviderError(text, code="context_overflow", upstream=upstream)
    if _rejected(error, message):
        return ProviderError(text, code="content_rejected", upstream=upstream)
    marks = [error.get("type"), error.get("code"), error.get("status")] if isinstance(error, dict) else [error]
    if any(isinstance(mark, str) and _RATE.search(mark) or mark == 429 for mark in marks):
        return ProviderError(text, code="rate_limited", retryable=True, upstream=upstream)
    temporary = any(isinstance(mark, str) and _TEMPORARY.search(mark)
                    or isinstance(mark, int) and mark in (408, 425, 500, 502, 503, 504, 529) for mark in marks)
    return ProviderError(text, code="upstream_error", retryable=temporary, upstream=upstream)


_CALL_LABELS = {
    "content_rejected": "内容被模型服务拒绝", "rate_limited": "请求过于频繁或额度不足", "unauthorized": "API Key 无效或未授权",
    "forbidden": "没有权限访问该模型", "not_found": "接口地址、模型不存在，或这个模型不支持渠道所选的接口方式", "stream_error": "响应在完成前中断",
    "image_limit": "图片数量超过模型服务的上限，或模型不接受图片", "connect_error": "无法连接模型服务", "tls_error": "无法与模型服务建立安全连接", "context_overflow": "对话内容超出模型的上下文长度",
}
_CALL_NOTE = re.compile(r"模型请求失败（([a-z_]{1,32})）(?:：([A-Za-z0-9_.\-]{1,48}))?")


def call_note(exc: ProviderError) -> str:
    """写进调用日志的错误：只有错误类别与上游代码。上游的说明文字可能回显对话内容，不记录。"""
    return f"模型请求失败（{exc.code}）" + (f"：{exc.upstream}" if exc.upstream else "")


def call_note_text(note: str) -> str:
    """调用日志里给管理员看的说明；不是 call_note 写的内容（旧版本的上游原文）一律隐藏。"""
    match = _CALL_NOTE.fullmatch(note)
    if not match:
        return "模型请求失败"
    return _CALL_LABELS.get(match[1], "模型请求失败") + (f"（上游代码 {match[2]}）" if match[2] else "")


def _status_error(status: int, raw: bytes) -> ProviderError:
    message, error = "", None
    try:
        data = json.loads(raw)
        error = data.get("error") if isinstance(data, dict) else None
        if isinstance(error, dict):
            message = error.get("message") or error.get("type") or ""
        elif isinstance(error, str):
            message = error
        elif isinstance(data, dict):
            message = data.get("message") or data.get("detail") or ""
            error = data
    except ValueError:
        message = raw[:200].decode("utf-8", "replace")
    upstream = _upstream_code(error)
    if status in (400, 413, 422) and (is_overflow(message) or is_overflow(raw[:2000].decode("utf-8", "replace"))):
        return ProviderError(f"对话内容超出模型的上下文长度：{scrub(message)}", status=status, code="context_overflow", upstream=upstream)
    if status in (400, 413, 422):
        limited, images = _image_limit(str(message))
        if limited:
            return ProviderError(f"模型服务限制了图片数量：{scrub(message)}", status=status, code="image_limit", upstream=upstream, images=images)
    if status not in (401, 404, 429) and _rejected(error, str(message)):
        return ProviderError(f"模型服务拒绝了内容（HTTP {status}）：{scrub(message)}", status=status, code="content_rejected", upstream=upstream)
    labels = {401: "API Key 无效或未授权", 403: "没有权限访问该模型", 404: "接口地址或模型不存在", 429: "请求过于频繁或额度不足"}
    prefix = labels.get(status, f"模型服务返回错误（HTTP {status}）")
    text = f"{prefix}：{scrub(message)}" if message else prefix
    code = {401: "unauthorized", 403: "forbidden", 404: "not_found", 429: "rate_limited"}.get(status, "upstream_error")
    return ProviderError(text, status=status, code=code, retryable=status in (408, 425, 429, 500, 502, 503, 504, 529), upstream=upstream)


async def _lines(request: _Request):
    """把响应体切成行（SSE），每次在线程中读取一块。"""
    buffer = b""
    while True:
        try:
            chunk = await asyncio.to_thread(request.read)
        except (TimeoutError, OSError, http.client.HTTPException) as exc:
            raise ProviderError(f"模型服务响应中断：{type(exc).__name__}", code="stream_error", retryable=True) from exc
        if not chunk:
            break
        buffer += chunk
        while b"\n" in buffer:
            line, buffer = buffer.split(b"\n", 1)
            yield line.rstrip(b"\r").decode("utf-8", "replace")
        if len(buffer) > 4 * 1024 * 1024:
            raise ProviderError("模型服务返回了过长的数据行", code="stream_error")
    if buffer:
        yield buffer.decode("utf-8", "replace")


# 只有保活内容（SSE 注释、ping 事件）时的最长等待：连接上的读超时会被保活刷新，模型卡住时整轮会一直等到运行时间上限。
# 不短于 5 分钟，给不输出思考过程的推理模型留足时间。
STALL_SECONDS = 300.0
_KEEPALIVE = re.compile(r'^\s*\{\s*"type"\s*:\s*"(?:ping|keepalive|keep_alive)"\s*\}\s*$')


async def _events(request: _Request):
    """解析 SSE：产出 (event, data) 二元组。长时间只收到保活内容时按响应中断处理（可重试）。"""
    event, data = "", []
    stall = max(STALL_SECONDS, request.timeout * 2)
    progress = time.monotonic()
    async for line in _lines(request):
        if time.monotonic() - progress > stall:
            raise ProviderError(f"模型服务超过 {int(stall)} 秒没有输出内容", code="stream_error", retryable=True)
        if not line:
            if data:
                payload = "\n".join(data)
                if event not in ("ping", "keepalive") and not _KEEPALIVE.match(payload):
                    progress = time.monotonic()
                    yield event, payload
            event, data = "", []
        elif line.startswith(":"):
            continue
        elif line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("data:"):
            data.append(line[5:].lstrip())
    if data:
        yield event, "\n".join(data)


async def _get_json(url: str, headers: dict[str, str], timeout: float) -> object:
    request = await _open("GET", url, {"Accept": "application/json", **headers}, None, timeout)
    try:
        raw = await asyncio.to_thread(request.read_all)
    finally:
        request.close()
    try:
        return json.loads(raw)
    except ValueError as exc:
        if raw.lstrip()[:1] == b"<":
            # 常见于 Base URL 漏写 /v1：请求落到了服务的网页上。
            raise ProviderError("模型服务返回的是网页而不是接口数据，请检查 Base URL（通常以 /v1 结尾）", code="bad_response") from exc
        raise ProviderError("模型服务返回的不是 JSON", code="bad_response") from exc


# ---------- 适配 ----------

def _openai_url(base: str, path: str) -> str:
    return base.rstrip("/") + path


def _anthropic_url(base: str, path: str) -> str:
    base = base.rstrip("/")
    return base + path if base.endswith("/v1") else base + "/v1" + path


def _openai_headers(endpoint: Endpoint) -> dict[str, str]:
    headers = {**endpoint.headers}
    if endpoint.api_key:
        headers["Authorization"] = f"Bearer {endpoint.api_key}"
    return headers


def _anthropic_headers(endpoint: Endpoint) -> dict[str, str]:
    headers = {"anthropic-version": "2023-06-01", **endpoint.headers}
    if endpoint.api_key:
        headers["x-api-key"] = endpoint.api_key
    return headers


async def list_models(endpoint: Endpoint) -> list[dict]:
    """返回 [{model, display_name, context_window}]，按上游顺序。"""
    if endpoint.kind == "openai":
        data = await _get_json(_openai_url(endpoint.base_url, "/models"), _openai_headers(endpoint), endpoint.timeout)
        items = data.get("data") if isinstance(data, dict) else data if isinstance(data, list) else None
        if not isinstance(items, list):
            raise ProviderError("模型列表格式无法识别", code="bad_response")
        result = []
        for item in items:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                window = item.get("context_length") or item.get("context_window")
                result.append({"model": item["id"][:200], "display_name": None,
                               "context_window": window if isinstance(window, int) and window > 0 else None})
        return result
    result, after = [], None
    for _ in range(20):
        url = _anthropic_url(endpoint.base_url, "/models?limit=1000" + (f"&after_id={after}" if after else ""))
        data = await _get_json(url, _anthropic_headers(endpoint), endpoint.timeout)
        if not isinstance(data, dict) or not isinstance(data.get("data"), list):
            raise ProviderError("模型列表格式无法识别", code="bad_response")
        for item in data["data"]:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                name = item.get("display_name")
                result.append({"model": item["id"][:200], "display_name": name[:200] if isinstance(name, str) else None,
                               "context_window": None})
        if not data.get("has_more") or not isinstance(data.get("last_id"), str):
            break
        after = data["last_id"]
    return result


def _data_url(image: dict) -> str:
    return f"data:{image['mime']};base64,{base64.b64encode(image['data']).decode()}"


def _openai_images(images: list[dict]) -> list[dict]:
    return [{"type": "image_url", "image_url": {"url": _data_url(image)}} for image in images]


def _openai_messages(system: str, messages: list[dict]) -> list[dict]:
    """识图（§22.4）：用户消息的图片放进内容数组；工具消息只能是文本，view_image 的图片在这一批工具结果之后
    合并成一条用户消息，保持 assistant → tool… 的顺序。"""
    result: list[dict] = [{"role": "system", "content": system}]
    tool_images: list[dict] = []

    def flush_tool_images() -> None:
        if tool_images:
            paths = "、".join(image.get("path", "") for image in tool_images)
            result.append({"role": "user", "content": [{"type": "text", "text": f"[view_image 返回的图片] {paths}"},
                                                       *_openai_images(tool_images)]})
            tool_images.clear()

    for message in messages:
        role = message["role"]
        if role != "tool":
            flush_tool_images()
        if role == "system":
            result.append({"role": "system", "content": message["content"]})
        elif role == "user":
            images = message.get("images") or []
            result.append({"role": "user", "content": [{"type": "text", "text": message["content"]}, *_openai_images(images)]
                           if images else message["content"]})
        elif role == "assistant":
            item: dict = {"role": "assistant", "content": message.get("content") or None}
            if message.get("tool_calls"):
                item["tool_calls"] = [{"id": call["id"], "type": "function",
                                       "function": {"name": call["name"], "arguments": call["arguments"]}}
                                      for call in message["tool_calls"]]
            result.append(item)
        elif role == "tool":
            result.append({"role": "tool", "tool_call_id": message["tool_call_id"], "content": message["content"]})
            tool_images.extend(message.get("images") or [])
    flush_tool_images()
    return result


def _anthropic_images(images: list[dict]) -> list[dict]:
    return [{"type": "image", "source": {"type": "base64", "media_type": image["mime"], "data": base64.b64encode(image["data"]).decode()}}
            for image in images]


CACHE = {"type": "ephemeral"}


def _anthropic_messages(messages: list[dict]) -> list[dict]:
    """Anthropic 要求 user／assistant 交替：连续的 user（含工具结果）合并成一条。

    system 消息（运行状态块、控制事件）按原位置放进 user 轮次：拼进系统提示会让每一步的前缀都不同，
    提示词缓存永远命中不了。这些文字都自带「不是用户发言」或「[系统事件]」标记。"""
    result: list[dict] = []

    def push(role: str, blocks: list[dict]) -> None:
        if result and result[-1]["role"] == role:
            result[-1]["content"].extend(blocks)
        else:
            result.append({"role": role, "content": blocks})

    for message in messages:
        role = message["role"]
        if role == "system":
            push("user", [{"type": "text", "text": message["content"] or " ", "_dynamic": True}])
        elif role == "user":
            push("user", [{"type": "text", "text": message["content"] or " "}, *_anthropic_images(message.get("images") or [])])
        elif role == "tool":
            images = message.get("images") or []
            content = [{"type": "text", "text": message["content"]}, *_anthropic_images(images)] if images else message["content"]
            push("user", [{"type": "tool_result", "tool_use_id": message["tool_call_id"], "content": content}])
        elif role == "assistant":
            blocks: list[dict] = []
            if message.get("content"):
                blocks.append({"type": "text", "text": message["content"]})
            for call in message.get("tool_calls") or []:
                try:
                    arguments = json.loads(call["arguments"] or "{}")
                except ValueError:
                    arguments = {}
                blocks.append({"type": "tool_use", "id": call["id"], "name": call["name"],
                               "input": arguments if isinstance(arguments, dict) else {}})
            push("assistant", blocks or [{"type": "text", "text": " "}])
    if result and result[0]["role"] != "user":
        result.insert(0, {"role": "user", "content": [{"type": "text", "text": " "}]})
    _cache_points(result)
    return result


def _cache_points(messages: list[dict]) -> None:
    """在对话里放两个缓存断点：最新内容之前（跳过末尾每步都变的状态块）与上一个 user 轮次的末尾。

    Anthropic 从断点向前最多查找 20 个内容块的已有缓存，上一个 user 轮次的断点让并行调用较多的一步也能命中。
    工具定义与系统提示另有两个断点，合计不超过上限 4 个。"""
    marked = 0
    for message in reversed(messages):
        if message["role"] != "user" or marked >= 2:
            continue
        for block in reversed(message["content"]):
            if not block.get("_dynamic"):
                block["cache_control"] = CACHE
                marked += 1
                break
    for message in messages:
        for block in message["content"]:
            block.pop("_dynamic", None)


# GPT 系列训练时用的引用写法：U+E200 cite U+E202 编号 U+E202 编号 U+E201。这些私有区字符没有字形，原样显示是乱码，编号也认不出来。
_MARK_OPEN, _MARK_SEP, _MARK_CLOSE = "\ue200", "\ue202", "\ue201"
_MARK_ANY = re.compile("[\ue200-\ue20f]")
_MARK = re.compile("\ue200([^\ue200\ue201]*)\ue201?")
_MARK_LIMIT = 2000


def _plain_mark(match: re.Match) -> str:
    kind, *items = (part.strip() for part in match[1].split(_MARK_SEP))
    if cites := [item for item in items if re.fullmatch(r"kb:[0-9a-f]{8}", item)]:
        return " ".join(f"`{item}`" for item in cites)
    if kind == "url" and len(items) > 1 and re.match(r"https?://[^\s()<>]+$", items[1]):
        return f"[{items[0]}]({items[1]})"
    return ""


def plain_marks(text: str) -> str:
    """把模型自带的引用标记换成普通写法：知识库编号写成行内代码，其余没有对应来源的去掉。"""
    return _MARK_ANY.sub("", _MARK.sub(_plain_mark, text)) if _MARK_ANY.search(text) else text


_MARK_ARGUMENT = re.compile("\ue200[a-z_]{1,24}\ue202[^\ue200\ue201]{0,2000}\ue201")


def strip_marks(value: object) -> object:
    """工具参数里的引用标记（如写进文件的正文）直接去掉：离开对话后编号没有意义。只认完整的标记，不动用户文件里本来就有的图标字符。"""
    if isinstance(value, str):
        return _MARK_ARGUMENT.sub("", value) if _MARK_OPEN in value else value
    if isinstance(value, list):
        return [strip_marks(item) for item in value]
    if isinstance(value, dict):
        return {key: strip_marks(item) for key, item in value.items()}
    return value


class Marks:
    """流式输出里的 plain_marks：标记没有写完之前先留着，避免把半个标记显示出来。"""

    def __init__(self) -> None:
        self.held = ""

    def feed(self, text: str) -> str:
        text, self.held = self.held + text, ""
        start = text.rfind(_MARK_OPEN)
        if start >= 0 and _MARK_CLOSE not in text[start:] and len(text) - start < _MARK_LIMIT:
            text, self.held = text[:start], text[start:]
        return plain_marks(text)

    def finish(self) -> str:
        text, self.held = self.held, ""
        return plain_marks(text)


class ThinkTags:
    """把写在正文里的思考分出来（设计 §57）。有的服务不分离思考，正文以 <think>…</think> 开头；
    也有的模板已经写好开头的标记，正文里只剩单独一行 </think>，这时前面已显示的文字要改算思考。
    只认正文开头和单独成行的标记，回答里提到这个标记时不受影响。"""
    OPEN, CLOSE = ("<think>", "<thinking>"), ("</think>", "</thinking>")

    def __init__(self, reply: Reply, emit, think, reset):
        self.reply, self.emit, self.think, self.reset = reply, emit, think, reset
        self.state, self.held, self.trim, self.seen = "start", "", False, False

    @staticmethod
    def _split(text: str, tags: tuple[str, ...]) -> tuple[int, int, int]:
        """（标记位置，标记之后的位置，末尾可能是半个标记的起点）；没有找到标记时位置为 -1。"""
        found = min(((at, at + len(tag)) for tag in tags if (at := text.find(tag)) >= 0), default=(-1, -1))
        start = text.rfind("<")
        partial = start if start >= 0 and any(tag.startswith(text[start:]) for tag in tags) else len(text)
        return *found, partial

    async def feed(self, text: str) -> None:
        self.held += text
        while self.held:
            if self.state == "start":
                body = self.held.lstrip()
                tag = next((tag for tag in self.OPEN if body.startswith(tag)), None)
                if tag:
                    self.state, self.held, self.seen = "think", body[len(tag):], True
                elif any(item.startswith(body) for item in self.OPEN):
                    return
                else:
                    self.state = "text"
                continue
            at, after, partial = self._split(self.held, self.CLOSE)
            if self.state == "think":
                if at < 0:
                    ready, self.held = self.held[:partial], self.held[partial:]
                    return await self.think(ready)
                ready, self.held = self.held[:at], self.held[after:]
                self.state, self.trim = "text", True
                await self.think(ready)
                continue
            if self.trim:
                self.held = self.held.lstrip()
                if not self.held:
                    return
                self.trim = False
                continue
            if self.seen or at < 0:
                cut = len(self.held) if self.seen else partial
                ready, self.held = self.held[:cut], self.held[cut:]
                return await self.emit(ready)
            before = self.reply.text + self.held[:at]
            if (before.strip() and not before.endswith("\n")) or before.count("```") % 2:
                ready, self.held = self.held[:after], self.held[after:]
                await self.emit(ready)
                continue
            self.held, self.seen, self.trim = self.held[after:], True, True
            if self.reply.text and self.reset is not None:
                await self.reset()
            self.reply.text = ""
            await self.think(before)

    async def finish(self) -> None:
        held, self.held = self.held, ""
        if held and not self.trim:
            await (self.think if self.state == "think" else self.emit)(held)


async def chat(endpoint: Endpoint, model: str, system: str, messages: list[dict], tools: list[ToolDef], *,
               max_tokens: int | None, on_text: Callable[[str], Awaitable[None]] | None = None,
               on_reasoning: Callable[[str], Awaitable[None]] | None = None,
               on_reset: Callable[[], Awaitable[None]] | None = None, effort: str | None = None) -> Reply:
    """流式调用模型，逐段回调文本与思考过程，返回完整回复（含工具调用与用量）。

    思考过程来自 OpenAI 兼容实现的 delta.reasoning_content／delta.reasoning 与 Anthropic 的 thinking_delta，
    以及 OpenAI Chat Completions 正文里的 <think> 标记（ThinkTags）。只用于展示，不回传给模型。
    on_reset：已经作为正文给出的文字其实是思考，界面应清掉，随后会经 on_reasoning 重新给出。

    effort：管理员为模型选择的思考程度（模型目录给出的档位）；None 时请求不带思考程度字段。
    OpenAI Chat Completions 用 reasoning_effort，Responses 用 reasoning.effort，Anthropic 用 output_config.effort。
    """
    started = time.monotonic()
    reply = Reply()

    async def think(text: str) -> None:
        if not text:
            return
        if reply.ttfb_ms is None:
            reply.ttfb_ms = int((time.monotonic() - started) * 1000)
        if len(reply.reasoning) < REASONING_LIMIT:
            reply.reasoning += text[:REASONING_LIMIT - len(reply.reasoning)]
        if on_reasoning is not None:
            await on_reasoning(text)

    marks = Marks()

    async def emit(text: str) -> None:
        if not text:
            return
        if reply.ttfb_ms is None:
            reply.ttfb_ms = int((time.monotonic() - started) * 1000)
        await show(marks.feed(text))

    async def show(text: str) -> None:
        if not reply.text:
            text = text.lstrip()  # 有的模型习惯先输出一个空格或换行
        if not text:
            return
        reply.text += text
        if on_text is not None:
            await on_text(text)

    if endpoint.kind == "openai" and endpoint.protocol == "responses":
        from .responses import chat_responses
        await chat_responses(endpoint, model, system, messages, tools, max_tokens=max_tokens,
                             reply=reply, started=started, emit=emit, think=think, effort=effort)
        await show(marks.finish())
        return reply

    if endpoint.kind == "openai":
        body: dict = {"model": model, "messages": _openai_messages(system, messages), "stream": True,
                      "stream_options": {"include_usage": True}}
        if tools:
            body["tools"] = [{"type": "function", "function": {"name": t.name, "description": t.description,
                                                                "parameters": t.parameters}} for t in tools]
        if max_tokens:
            body["max_tokens"] = max_tokens
        if effort:
            body["reasoning_effort"] = effort
        url, headers = _openai_url(endpoint.base_url, "/chat/completions"), _openai_headers(endpoint)
        try:
            request = await _open("POST", url, {"Content-Type": "application/json", "Accept": "text/event-stream", **headers},
                                  json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(), endpoint.timeout)
        except ProviderError as exc:
            # 少数兼容实现不认识 stream_options：去掉后重试一次。
            if exc.status != 400 or "stream_options" not in str(exc):
                raise
            body.pop("stream_options")
            request = await _open("POST", url, {"Content-Type": "application/json", "Accept": "text/event-stream", **headers},
                                  json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(), endpoint.timeout)
        reply.status = request.response.status if request.response is not None else None
        calls: dict[int, dict] = {}
        aliases: dict[int, int] = {}  # 服务给的序号 → 实际存放的位置
        current, done = 0, False
        tags = ThinkTags(reply, emit, think, on_reset)
        try:
            async for _, data in _events(request):
                if data == "[DONE]":
                    done = True
                    break
                try:
                    chunk = json.loads(data)
                except ValueError:
                    continue
                if not isinstance(chunk, dict):
                    continue
                if isinstance(chunk.get("error"), dict):
                    raise stream_error(chunk["error"])
                reply.upstream_id = reply.upstream_id or (chunk.get("id") if isinstance(chunk.get("id"), str) else None)
                usage = chunk.get("usage")
                if isinstance(usage, dict):
                    reply.input_tokens = int(usage.get("prompt_tokens") or 0)
                    reply.output_tokens = int(usage.get("completion_tokens") or 0)
                    details = usage.get("prompt_tokens_details")
                    if isinstance(details, dict):
                        reply.cached_tokens = int(details.get("cached_tokens") or 0)
                for choice in chunk.get("choices") or []:
                    if not isinstance(choice, dict):
                        continue
                    delta = choice.get("delta") or {}
                    for name in ("reasoning_content", "reasoning"):
                        if isinstance(delta.get(name), str) and delta[name]:
                            await think(delta[name])
                            break
                    if isinstance(delta.get("content"), str):
                        await tags.feed(delta["content"])
                    for call in delta.get("tool_calls") or []:
                        if not isinstance(call, dict):
                            continue
                        # 有的兼容服务不给序号，或把并行调用都标成 0：编号变了就是另一个调用，不能把参数拼到一起。
                        index = call["index"] if isinstance(call.get("index"), int) else current
                        ident = call.get("id")
                        if ident and (call.get("function") or {}).get("name"):
                            known = next((key for key, saved in calls.items() if saved["id"] == ident), None)
                            taken = calls.get(index)
                            index = known if known is not None else max(calls) + 1 if taken and taken["id"] else index
                            aliases[call["index"] if isinstance(call.get("index"), int) else 0] = index
                        else:
                            index = aliases.get(index, index)
                        current = index
                        slot = calls.setdefault(index, {"id": "", "name": "", "arguments": ""})
                        if reply.ttfb_ms is None:
                            reply.ttfb_ms = int((time.monotonic() - started) * 1000)
                        slot["id"] = slot["id"] or ident or ""
                        function = call.get("function") or {}
                        slot["name"] += function.get("name") or ""
                        slot["arguments"] += function.get("arguments") or ""
                    if choice.get("finish_reason"):
                        reply.finish = str(choice["finish_reason"])
            if not done and not reply.finish:
                # 连接提前断开：不能把半截回复或不完整的工具参数当成正常结束。
                raise ProviderError("模型服务响应在完成前中断", code="stream_error", retryable=True)
            await tags.finish()
            await show(marks.finish())
        except ProviderError as exc:
            exc.status = exc.status or reply.status
            raise
        finally:
            request.close()
        reply.tool_calls = [ToolCall(slot["id"] or f"call_{secrets.token_hex(6)}", slot["name"], slot["arguments"])
                            for index, slot in sorted(calls.items()) if slot["name"]]
        return reply

    # 提示词缓存：工具定义、系统提示与对话前缀每步基本不变，长任务每步只为新增部分付全价（§23）。
    body = {"model": model, "system": [{"type": "text", "text": system or " ", "cache_control": CACHE}],
            "messages": _anthropic_messages(messages), "max_tokens": max_tokens or 4096, "stream": True}
    if tools:
        body["tools"] = [{"name": t.name, "description": t.description, "input_schema": t.parameters} for t in tools]
        body["tools"][-1]["cache_control"] = CACHE
    if effort:
        body["output_config"] = {"effort": effort}
    request = await _open("POST", _anthropic_url(endpoint.base_url, "/messages"),
                          {"Content-Type": "application/json", "Accept": "text/event-stream", **_anthropic_headers(endpoint)},
                          json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode(), endpoint.timeout)
    reply.status = request.response.status if request.response is not None else None
    blocks: dict[int, dict] = {}
    done = False
    try:
        async for event, data in _events(request):
            try:
                payload = json.loads(data)
            except ValueError:
                continue
            if not isinstance(payload, dict):
                continue
            kind = payload.get("type") or event
            if kind == "error":
                raise stream_error(payload.get("error") or {})
            if kind == "message_start":
                message = payload.get("message") or {}
                reply.upstream_id = message.get("id")
                usage = message.get("usage") or {}
                reply.input_tokens = int(usage.get("input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0) \
                    + int(usage.get("cache_read_input_tokens") or 0)
                reply.cached_tokens = int(usage.get("cache_read_input_tokens") or 0)
                reply.output_tokens = int(usage.get("output_tokens") or 0)
            elif kind == "content_block_start":
                block = payload.get("content_block") or {}
                index = int(payload.get("index") or 0)
                if block.get("type") == "tool_use":
                    blocks[index] = {"id": block.get("id") or f"toolu_{index}", "name": block.get("name") or "", "arguments": ""}
                    if reply.ttfb_ms is None:
                        reply.ttfb_ms = int((time.monotonic() - started) * 1000)
                elif block.get("type") == "text" and block.get("text"):
                    await emit(block["text"])
                elif block.get("type") == "thinking" and block.get("thinking"):
                    await think(block["thinking"])
            elif kind == "content_block_delta":
                delta = payload.get("delta") or {}
                index = int(payload.get("index") or 0)
                if delta.get("type") == "text_delta":
                    await emit(delta.get("text") or "")
                elif delta.get("type") == "thinking_delta":
                    await think(delta.get("thinking") or "")
                elif delta.get("type") == "input_json_delta" and index in blocks:
                    blocks[index]["arguments"] += delta.get("partial_json") or ""
            elif kind == "message_delta":
                delta = payload.get("delta") or {}
                if delta.get("stop_reason"):
                    reply.finish = str(delta["stop_reason"])
                usage = payload.get("usage") or {}
                if usage.get("output_tokens") is not None:
                    reply.output_tokens = int(usage["output_tokens"])
            elif kind == "message_stop":
                done = True
                break
        if not done and not reply.finish:
            raise ProviderError("模型服务响应在完成前中断", code="stream_error", retryable=True)
        await show(marks.finish())
    except ProviderError as exc:
        exc.status = exc.status or reply.status
        raise
    finally:
        request.close()
    reply.tool_calls = [ToolCall(slot["id"], slot["name"], slot["arguments"] or "{}")
                        for _, slot in sorted(blocks.items()) if slot["name"]]
    return reply
