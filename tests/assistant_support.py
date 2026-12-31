"""文件助手测试公用的基类、模型回复与留痕。"""
import asyncio
import json
import tempfile
import time
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from urllib.parse import quote

from tests.support import Client
from tgdrive.app import create_app
from tgdrive.assistant.providers import Reply, ToolCall
from tgdrive.objects import Scope

MEDIA_MAGIC = {".jpg": b"\xff\xd8\xff", ".jpeg": b"\xff\xd8\xff", ".png": b"\x89PNG\r\n\x1a\n", ".gif": b"GIF89a",
               ".webp": b"RIFF\x00\x00\x00\x00WEBP", ".mp4": b"\x00\x00\x00\x10ftypisom\x00\x00\x02\x00", ".mov": b"\x00\x00\x00\x10ftypqt  \x00\x00\x02\x00",
               ".mkv": b"\x1aE\xdf\xa3", ".mp3": b"ID3", ".flac": b"fLaC"}


class ScriptedModel:
    """按顺序返回预设回复的假模型；记录每次调用收到的消息与工具定义。"""

    def __init__(self, *replies):
        self.replies = list(replies)
        self.calls = []

    async def __call__(self, endpoint, model, system, messages, tools, *, max_tokens, on_text=None, on_reasoning=None, on_reset=None, effort=None):
        self.calls.append({"system": system, "messages": messages, "tools": [t.name for t in tools], "model": model, "effort": effort})
        if not self.replies:
            reply = Reply(text="好的。", input_tokens=10, output_tokens=5)
        else:
            reply = self.replies.pop(0)
            if callable(reply):
                reply = reply(messages, tools)
        if on_reasoning and reply.reasoning:
            await on_reasoning(reply.reasoning)
        if on_text and reply.text:
            await on_text(reply.text)
        return reply


def call(tool_name, /, **arguments):
    return Reply(tool_calls=[ToolCall(f"call_{tool_name}_{time.time_ns()}", tool_name, json.dumps(arguments, ensure_ascii=False))],
                 input_tokens=100, output_tokens=20)


def answer(text):
    return Reply(text=text, input_tokens=50, output_tokens=10)


class AssistantCase(unittest.TestCase):
    """助手测试的公共夹具（不含测试用例，供其他测试文件复用）。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)
        self.service = self.app.assistant
        self.model = ScriptedModel()
        self.service.chat = self.model

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def run_async(self, coro):
        return asyncio.run(coro)

    async def req(self, method, path, body=None, headers=None):
        status, response_headers, data = await self.client.request(
            method, path, json.dumps(body, ensure_ascii=False).encode() if body is not None else b"", headers)
        return status, (json.loads(data) if data and response_headers.get("content-type", "").startswith("application/json") else data)

    async def put(self, key, data: bytes):
        scope = Scope(self.alice.bucket_id, private_access=key.startswith(".tgdrive/private/"))
        # 类型按内容判断：给媒体文件补上对应格式的文件头，占位内容才会被认成图片、视频或音频。
        magic = next((value for suffix, value in MEDIA_MAGIC.items() if key.lower().endswith(suffix)), b"")
        await self.app.objects.put_object(scope, key, data if not magic or data.startswith(magic) else magic + data)

    async def setup_assistant(self, admin=None):
        """建渠道、从上游列表（被替换为固定列表）选择模型加入、启用、设为默认并打开总开关。"""
        admin = admin or await self.client.login("admin", "admin@example.com", "admin password")
        upstream = mock.AsyncMock(return_value=[{"model": "test-model", "display_name": "测试模型", "context_window": 64000},
                                                {"model": "other-model", "display_name": None, "context_window": None}])
        with mock.patch("tgdrive.assistant.channels.providers.list_models", upstream):
            status, channel = await self.req("POST", "/api/admin/v1/assistant/channels",
                                             {"name": "测试", "kind": "openai", "base_url": "http://127.0.0.1:9/v1", "api_key": "sk-secret-value-1234"}, admin)
            self.assertEqual(status, 201, channel)
            _, models = await self.req("GET", f"/api/admin/v1/assistant/channels/{channel['id']}/models", headers=admin)
            self.assertEqual(models, [], "新渠道不会自动加入模型")
            status, found = await self.req("GET", f"/api/admin/v1/assistant/channels/{channel['id']}/discover", headers=admin)
            self.assertEqual(status, 200, found)
            self.assertEqual([item["model"] for item in found["models"]], ["test-model", "other-model"])
            status, added = await self.req("POST", f"/api/admin/v1/assistant/channels/{channel['id']}/models/batch", {"models": ["test-model"]}, admin)
            self.assertEqual(status, 201, added)
            self.assertEqual(added["added"], 1)
        _, models = await self.req("GET", f"/api/admin/v1/assistant/channels/{channel['id']}/models", headers=admin)
        self.assertEqual([item["model"] for item in models], ["test-model"])
        model = models[0]
        self.assertFalse(model["enabled"], "目录中没有工具调用信息的模型默认停用")
        status, model = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"enabled": True, "tools": "yes"}, admin)
        self.assertEqual(status, 200, model)
        status, settings = await self.req("POST", "/api/admin/v1/assistant/settings", {"default_model": model["id"], "enabled": True}, admin)
        self.assertEqual(status, 200, settings)
        return admin, channel, model

    async def start_conversation(self, user, location="", ack=True):
        if ack:
            status, _ = await self.req("POST", "/api/user/v1/assistant/notice/ack", {}, user)
            self.assertEqual(status, 204)
        status, data = await self.req("POST", "/api/user/v1/assistant/conversations", {"location": location}, user)
        self.assertEqual(status, 201, data)
        return data["conversation"]["id"]

    async def send(self, user, conversation_id, text, **extra):
        status, data = await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation_id}/messages", {"text": text, **extra}, user)
        if status == 201:
            await self.service.runs[data["run_id"]].task
        return status, data

    async def messages(self, user, conversation_id):
        _, data = await self.req("GET", f"/api/user/v1/assistant/conversations/{conversation_id}", headers=user)
        return data["messages"]


def real_trace(case: unittest.TestCase):
    """返回 (留痕, 用户编号)；数据目录在测试结束时清理。"""
    temp = tempfile.TemporaryDirectory()
    app = create_app(Path(temp.name) / "data", secure_cookies=False, run_scheduler=False)
    app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
    case.addCleanup(temp.cleanup)
    case.addCleanup(app.metadata.close)
    return app.assistant.trace, 1


def plan_step(status="in_progress", **extra):
    return {"id": "one", "content": "核对文件", "status": status, **extra}


def tool_result(call_id="c1", status="ok", **extra):
    return {"call_id": call_id, "name": "search_files", "status": status, "summary": "已查询", "result": {}, **extra}


def tool_call(name, args=None, ident="c1"):
    return ToolCall(ident, name, json.dumps(args or {}, ensure_ascii=False))


class ActionHelpers:
    """待确认操作测试共用的辅助方法（与 AssistantCase 一起混入）。"""

    async def tool_results(self, user, conversation):
        return [m for m in await self.messages(user, conversation) if m["role"] == "tool"]

    async def propose(self, user, conversation, reply, text="处理一下"):
        self.model.replies = [reply, answer("已生成待确认操作，请在卡片上确认。")]
        status, data = await self.send(user, conversation, text)
        self.assertEqual(status, 201, data)
        tool = (await self.tool_results(user, conversation))[-1]
        self.assertEqual(tool["status"], "ok", tool["result"])
        return tool["result"]["action_id"], tool

    async def confirm(self, user, action_id, body=None, *, wait=True):
        status, data = await self.req("POST", f"/api/user/v1/assistant/actions/{action_id}/confirm", body or {}, user)
        if status == 200 and wait:
            task = self.service._execution_tasks.get(action_id)
            if task:
                await task
            _, data = await self.req("GET", f"/api/user/v1/assistant/actions/{action_id}", headers=user)
        return status, data

    def keys(self):
        return sorted(row["key"] for row in self.app.metadata.db.execute("SELECT key FROM objects WHERE bucket_id=?", (self.alice.bucket_id,)))


class HttpFixture:
    def __init__(self, body=b'{"ok":true}', mime="application/json", status=200, headers=None, hops=()):
        self.body, self.mime, self.status = body, mime, status
        self.headers, self.hops, self.requests = headers or {}, hops, []

    @asynccontextmanager
    async def open(self, request, **options):
        if options.get("url_check"):
            for url in [request.url, *self.hops]:
                options["url_check"](url)
        self.requests.append((request, options))
        body = self.body if request.method != "HEAD" else b""
        async def stream():
            yield body
        yield SimpleNamespace(status=self.status, url=request.url, size=len(body), history=[],
                              headers={"content-type": self.mime, **self.headers},
                              raw_headers=list({"content-type": self.mime, **self.headers}.items()), stream=stream)


async def upload(case, user, name, data, content_type="application/octet-stream"):
    """经对话附件接口上传，返回附件信息。"""
    status, headers, body = await case.client.request("PUT", f"/api/user/v1/assistant/attachments?name={quote(name)}", data,
                                                      {**user, "content-type": content_type})
    case.assertEqual(status, 201, body)
    return json.loads(body)
DESKTOP = {"client": "desktop", "capabilities": ["local_store", "transfers", "local_open", "music", "upload", "fetch"]}
