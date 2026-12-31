"""测试公用的登录客户端、内存对象与 HTTP、媒体样本。"""
import asyncio
import hashlib
import json
import re
import struct
from collections.abc import Mapping
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import urlsplit

from tgdrive import exif
from tgdrive.errors import NotFoundError, VersionConflict
from tgdrive.objects import ObjectService
from tgdrive.telegram.client import HttpResponse


class MemoryObjects:
    _check_scope = staticmethod(ObjectService._check_scope)

    def __init__(self, objects):
        self.objects = dict(objects)
        self.metadata = SimpleNamespace(run_in_thread=self.run, db=MagicMock())
        self.metadata.db.execute.return_value.fetchone.return_value = None
        self.trash = AsyncMock()

    @staticmethod
    async def run(function, *args):
        return function(*args)

    def head_object(self, scope, key):
        self._check_scope(scope, key)
        if key not in self.objects:
            raise NotFoundError(key)
        data = self.objects[key]
        return SimpleNamespace(key=key, size=len(data), etag=hashlib.sha256(data).hexdigest())

    async def get_object(self, scope, key, start, end):
        info = self.head_object(scope, key)
        data = self.objects[key]
        async def stream():
            yield data[start:end]
        return info, stream()

    async def put_object(self, scope, key, body, size, content_type, *, buffered=False, if_absent=False):
        self._check_scope(scope, key, write=True)
        data = b"".join([chunk async for chunk in body])
        if len(data) != size:
            raise ValueError("写入大小与声明不符")
        if if_absent and key in self.objects:
            raise VersionConflict("保存位置已有同名文件")
        self.objects[key] = data

    @staticmethod
    def _quota_room(scope, key):
        return None


def exif_jpeg(taken: str, offset: str | None = None, order: str = "<") -> bytes:
    """最小的带 EXIF 的 JPEG：IFD0 指向 Exif 子目录，子目录里有 DateTimeOriginal（和可选的时区）。"""
    mark = b"II" if order == "<" else b"MM"
    entries = [(exif.DATETIME_ORIGINAL, taken.encode() + b"\x00")] + ([(0x9011, offset.encode() + b"\x00")] if offset else [])
    ifd0_at = 8
    sub_at = ifd0_at + 2 + 12 + 4
    data_at = sub_at + 2 + 12 * len(entries) + 4
    tiff = mark + struct.pack(order + "HI", 42, ifd0_at)
    tiff += struct.pack(order + "H", 1) + struct.pack(order + "HHII", exif.EXIF_IFD, 4, 1, sub_at) + struct.pack(order + "I", 0)
    blob, sub = b"", struct.pack(order + "H", len(entries))
    for tag, value in entries:
        sub += struct.pack(order + "HHII", tag, 2, len(value), data_at + len(blob))
        blob += value
    tiff += sub + struct.pack(order + "I", 0) + blob
    app1 = b"Exif\x00\x00" + tiff
    return b"\xff\xd8" + b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1 + b"\xff\xda" + b"\x00" * 64


def heic(taken: str, gap: int = 0) -> bytes:
    """最小的 HEIC：meta 里登记一个 Exif 条目，数据放在 mdat，gap 为它前面的字节数。"""
    def box(kind, body):
        return struct.pack(">I4s", len(body) + 8, kind) + body
    payload = struct.pack(">I", 6) + exif_jpeg(taken)[6:].partition(b"Exif\x00\x00")[1] + exif_jpeg(taken).partition(b"Exif\x00\x00")[2]
    infe = box(b"infe", b"\x02\x00\x00\x00" + struct.pack(">HH4s", 7, 0, b"Exif") + b"\x00")

    def meta(offset):
        iloc = b"\x01\x00\x00\x00\x44\x00" + struct.pack(">H", 1) + struct.pack(">HHHHII", 7, 0, 0, 1, offset, len(payload))
        return box(b"meta", b"\x00" * 4 + box(b"iinf", b"\x00" * 4 + struct.pack(">H", 1) + infe) + box(b"iloc", iloc))
    head = box(b"ftyp", b"heic\x00\x00\x00\x00mif1heic")
    offset = len(head) + len(meta(0)) + 8 + gap
    return head + meta(offset) + box(b"mdat", b"\x00" * gap + payload)


class Client:
    def __init__(self, app):
        self.app = app

    async def request(self, method, path, body=b"", headers=None, scheme="http"):
        sent = []
        queue = [{"type": "http.request", "body": body, "more_body": False}]

        async def receive():
            if queue:
                return queue.pop(0)
            # 请求体结束后连接仍在，直到应用完成响应或主动取消接收。
            return await asyncio.Future()

        async def send(message):
            sent.append(message)

        await self.app({"type": "http", "scheme": scheme, "method": method, "path": path.split("?", 1)[0],
                        "query_string": path.split("?", 1)[1].encode() if "?" in path else b"",
                        "headers": [(k.encode(), v.encode()) for k, v in (headers or {}).items()]}, receive, send)
        status = sent[0]["status"]
        response_headers = {k.decode(): v.decode() for k, v in sent[0]["headers"]}
        data = b"".join(message.get("body", b"") for message in sent[1:])
        return status, response_headers, data

    async def login(self, role, username, password):
        status, headers, data = await self.request(
            "POST", f"/api/{role}/v1/login", json.dumps({"username": username, "password": password}).encode())
        assert status == 200, data
        return {"cookie": headers["set-cookie"].split(";", 1)[0], "x-csrf-token": json.loads(data)["csrf_token"]}


def syncsafe(value: int) -> bytes:
    return bytes(((value >> 21) & 0x7F, (value >> 14) & 0x7F, (value >> 7) & 0x7F, value & 0x7F))


def id3_frame(frame_id: str, body: bytes) -> bytes:
    return frame_id.encode() + struct.pack(">I", len(body)) + b"\x00\x00"


def id3(frames: list[tuple[str, bytes]], version: int = 3) -> bytes:
    payload = b"".join(id3_frame(name, body)[:4] + (syncsafe(len(body)) if version == 4 else struct.pack(">I", len(body))) + b"\x00\x00" + body
                       for name, body in frames)
    return b"ID3" + bytes((version, 0, 0)) + syncsafe(len(payload)) + payload


def mpeg_frames(count: int = 4) -> bytes:
    # MPEG-1 Layer III，128 kbps，44.1 kHz，立体声：每帧 417 字节。
    header = b"\xff\xfb\x90\x00"
    return (header + b"\x00" * 413) * count


class FakeHttp:
    """按「主机 + 路径」返回预置响应，记录所有请求。"""

    def __init__(self):
        self.routes: dict[str, object] = {}
        self.calls: list[tuple[str, str, str, dict, bytes | None]] = []

    def add(self, url: str, response):
        self.routes[url] = response

    async def request(self, provider, method, url, headers, body, limit):
        self.calls.append((provider.id, method, url, headers, body))
        parts = urlsplit(url)
        key = f"{parts.scheme}://{parts.netloc}{parts.path}"
        response = self.routes.get(key)
        if response is None:
            return 404, {}, b"{}"
        if isinstance(response, Exception):
            raise response
        if callable(response):
            response = response(url, body)
        status, payload = response
        data = payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode()
        return status, {"content-type": "application/json"}, data


def song(title="晴天", artist="周杰伦", lyrics="[00:01.00]故事的小黄花\n[00:03.00]从出生那年就飘着"):
    return id3([("TIT2", b"\x03" + title.encode()), ("TPE1", b"\x03" + artist.encode()),
                ("USLT", b"\x03chi\x00" + lyrics.encode())]) + mpeg_frames(20)
WEBP = b"RIFF\x1a\x00\x00\x00WEBPVP8 " + b"\x00" * 14


class MemoryResponse:
    def __init__(self, request, method, start, size, *, changed=False, modified=None):
        self.url, self.method, self.start = request.url, method, start
        self.size, self.status = size - start, 206 if start else 200
        self.headers = ({"last-modified": modified} if modified else {"etag": '"changed"' if changed else '"version-1"'}) | {"content-type": "application/octet-stream"}
        if start:
            self.headers["content-range"] = f"bytes {start}-{size - 1}/{size}"

    async def stream(self):
        remaining = self.size
        while remaining:
            await asyncio.sleep(0.001)
            piece = b"x" * min(65536, remaining)
            remaining -= len(piece)
            yield piece


class MemoryHttp:
    def __init__(self, size=1000):
        self.size, self.calls, self.changed, self.modified = size, [], False, None

    @asynccontextmanager
    async def open(self, request, *, method=None, extra_headers=None, **kwargs):
        method = method or request.method
        extra = extra_headers or {}
        self.calls.append((method, dict(extra), request.url))
        start = int(extra.get("Range", "bytes=0-").split("=", 1)[1].split("-", 1)[0])
        yield MemoryResponse(request, method, start, self.size, changed=self.changed, modified=self.modified)


class Response:
    def __init__(self, request, status):
        self.url, self.status, self.size = request.url, status, 4096 if status == 200 else None
        self.headers = {"content-type": "audio/flac", "content-disposition": 'attachment; filename="song.flac"'} if status == 200 else {}


class ScriptedHttp:
    """按顺序执行脚本：数字是延迟秒数后返回 200，"503"／"404" 直接返回对应状态。"""
    def __init__(self, steps):
        self.steps, self.calls = list(steps), 0

    @asynccontextmanager
    async def open(self, request, **kwargs):
        self.calls += 1
        step = self.steps.pop(0) if self.steps else 0
        if isinstance(step, str):
            yield Response(request, int(step))
            return
        await asyncio.sleep(step)
        yield Response(request, 200)


class BytesResponse:
    def __init__(self, request, data: bytes):
        self.url, self.status, self.size, self.data = request.url, 200, len(data), data
        self.headers = {"etag": '"v1"', "content-type": "application/octet-stream"}

    async def stream(self):
        for start in range(0, len(self.data), 65536):
            await asyncio.sleep(0)
            yield self.data[start:start + 65536]


class BytesHttp:
    def __init__(self, data: bytes):
        self.data = data

    @asynccontextmanager
    async def open(self, request, **kwargs):
        yield BytesResponse(request, self.data)


class FakeTransport:
    def __init__(self, *, ignore_range: bool = False):
        self.files: dict[str, bytes] = {}
        self.messages: dict[int, str] = {}
        self.next_message = 1
        self.get_file_count = 0
        self.ignore_range = ignore_range

    async def request(self, method: str, url: str, headers: Mapping[str, str], body: bytes | None) -> HttpResponse:
        if method == "POST" and url.endswith("/sendDocument"):
            match = re.search(br'filename="[^"]+".*?\r\n\r\n(.*?)\r\n--', body or b"", re.DOTALL)
            assert match
            file_id = f"file-{self.next_message}"
            message_id = self.next_message
            self.next_message += 1
            self.files[file_id] = match.group(1)
            self.messages[message_id] = file_id
            return self._json({"ok": True, "result": {"message_id": message_id,
                "document": {"file_id": file_id, "file_unique_id": f"uid-{message_id}"}}})
        if method == "POST" and url.endswith("/getFile"):
            self.get_file_count += 1
            payload = json.loads(body or b"{}")
            return self._json({"ok": True, "result": {"file_path": f"files/{payload['file_id']}"}})
        if method == "POST" and url.endswith("/deleteMessage"):
            payload = json.loads(body or b"{}")
            file_id = self.messages.pop(int(payload["message_id"]), None)
            if file_id:
                self.files.pop(file_id, None)
            return self._json({"ok": True, "result": True})
        if method == "GET" and "/file/" in url:
            file_id = url.rsplit("/", 1)[-1]
            data = self.files[file_id]
            if self.ignore_range or "Range" not in headers:
                return HttpResponse(200, {}, data)
            match = re.match(r"bytes=(\d*)-(\d*)", headers["Range"])
            assert match
            start = int(match.group(1) or 0)
            end = int(match.group(2)) if match.group(2) else len(data) - 1
            return HttpResponse(206, {"Content-Range": f"bytes {start}-{end}/{len(data)}"}, data[start:end + 1])
        return self._json({"ok": True, "result": {}})

    @staticmethod
    def _json(data: dict) -> HttpResponse:
        return HttpResponse(200, {"Content-Type": "application/json"}, json.dumps(data).encode())
