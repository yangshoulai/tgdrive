"""Images API 与对话附件边界。仅使用模拟渠道和内存对象。"""

import base64
import json
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from tgdrive.assistant import client_tools, image_tools, providers, write_tools
from tgdrive.assistant.service import AssistantService, RunState
from tgdrive.assistant.tools import ToolContext, ToolError, effective_tools, tools_for

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
SETTINGS = {"image_generation": {"enabled": True, "model_id": 7, "edit_model_id": 8}}


class ImageToolTests(unittest.IsolatedAsyncioTestCase):
    async def test_generation_and_edit_use_images_api_only(self):
        endpoint = providers.Endpoint("openai", "https://example.test/v1", None, {}, 120, "responses")
        response = Mock(response=SimpleNamespace(status=200))
        response.read_all.return_value = json.dumps({"data": [{"b64_json": base64.b64encode(PNG).decode()}]}).encode()
        fields = {"model": "image", "prompt": "蓝色背景", "n": 1}
        with patch.object(providers, "_open", AsyncMock(return_value=response)) as send:
            data, _ = await image_tools.request_image(endpoint, fields, None, None)
            self.assertEqual(data, PNG)
            self.assertEqual(send.await_args.args[1], "https://example.test/v1/images/generations")
            self.assertEqual(json.loads(send.await_args.args[3]), fields)
            await image_tools.request_image(endpoint, fields, PNG, None)
            method, url, headers, body, _ = send.await_args.args
            self.assertEqual((method, url), ("POST", "https://example.test/v1/images/edits"))
            self.assertTrue(headers["Content-Type"].startswith("multipart/form-data; boundary="))
            self.assertIn(b'name="image"; filename="source.png"', body)
            self.assertIn(PNG, body)
            self.assertEqual(response.close.call_count, 2)

    async def test_scope_and_conversation_attachments(self):
        async def stream():
            yield PNG
        objects = Mock()
        objects.head_object.return_value.size = len(PNG)
        objects.get_object = AsyncMock(return_value=(None, stream()))
        ctx = ToolContext(1, 2, "Docs/", objects, None, "files", "Docs/", {"max_calls": 4}, {},
                          attachments={"a.png": ".tgdrive/assistant/one/a.png"}, read_only=True,
                          draw=AsyncMock(return_value={"name": "b.png", "size": len(PNG)}))
        args = {"operation": "edit", "prompt": "改成蓝色"}
        for path in ("", "附件:other.png", "/Other/a.png", "/.tgdrive/private/a.png"):
            with self.assertRaises(ToolError):
                await image_tools.image_generation(ctx, {**args, "path": path})
        ctx.draw.assert_not_awaited()
        objects.get_object.assert_not_awaited()
        ctx.state.clear()
        output = await image_tools.image_generation(ctx, {**args, "path": "附件:a.png"})
        self.assertEqual(output.result["attachment"], "附件:b.png")
        self.assertEqual(ctx.draw.await_args.args[1], PNG)
        self.assertEqual(objects.get_object.await_args.args[0].bucket_id, 2)

    async def test_configured_models_and_attachment_binding(self):
        service = object.__new__(AssistantService)
        service._validate = Mock()
        service._require_owner = Mock()
        service._session = Mock(return_value=(None, SimpleNamespace(id=1, bucket_id=2)))
        service.config = Mock()
        service.config.policy.return_value = {"notice_ack_at": 1}
        service.channels = Mock()
        service.channels.concurrency.return_value = 1
        models = [{"id": i, "channel_id": 4, "model": f"img-{i}"} for i in (7, 8)]
        service.channels.image_models.side_effect = lambda mid=None: [item for item in models if mid is None or item["id"] == mid]
        service._channel_active = {}
        service._tool_settings = lambda: SETTINGS
        service._user_tools = lambda user: effective_tools(SETTINGS, "read")
        service.trace = Mock()
        service.trace.append.return_value = 21
        service.metadata = Mock()
        service.metadata.transaction.side_effect = nullcontext
        service.offline = None
        service.attachments = Mock()
        item = {"id": "result", "name": "picture.png", "image": True, "content_type": "image/png", "size": len(PNG)}
        service.attachments.upload = AsyncMock(return_value=item)
        service.attachments.bind.return_value = [item]
        state = RunState("run", "chat", 1, 2, "session", 3, "files", "")
        for client in ("web", "desktop", "telegram"):
            self.assertEqual("image_generation" in tools_for(service._user_tools(1), client), client != "telegram")
        self.assertNotIn("image_generation", effective_tools({}, "read"))
        with patch.object(image_tools, "request_image", AsyncMock(return_value=(PNG, {"output_tokens": 3}))) as request:
            for source, model in ((None, "img-7"), (PNG, "img-8")):
                self.assertEqual(await service._draw(state, {"prompt": "test"}, source), item)
                self.assertEqual(request.await_args.args[1]["model"], model)
            self.assertEqual(state.output_tokens, 6)
            self.assertEqual(service._channel_active[4], 0)
            state.private = True
            with self.assertRaises(ToolError):
                await service._draw(state, {}, None)
            self.assertEqual(request.await_count, 2)
            state.private = False
            service._session.return_value = (None, SimpleNamespace(id=1, bucket_id=99))
            with self.assertRaises(PermissionError):
                await service._draw(state, {}, None)
            self.assertEqual(service.attachments.upload.await_count, 2)
        state.private = False
        await service._record_tool(state, {"name": "image_generation", "event": {"type": "image", "attachment": item}})
        service.attachments.bind.assert_called_once_with(1, "chat", 21, ["result"])
        self.assertEqual(state.events[0]["message"]["event"]["attachment"], item)

    async def test_save_generated_images_uses_conversation_scope_and_latest_run(self):
        objects = Mock()
        query = objects.metadata.db.execute
        query.return_value.fetchall.return_value = [
            {"id": "b", "name": "第二张.png", "size": 20, "run_id": "new"},
            {"id": "a", "name": "第一张.png", "size": 10, "run_id": "new"},
            {"id": "old", "name": "上次.png", "size": 10, "run_id": "old"}]
        propose = AsyncMock(return_value={"action_id": "test", "expires_at": 1})
        ctx = ToolContext(1, 2, "相册/", objects, None, "files", "相册/旅行/", {}, {}, conversation_id="chat", propose=propose)

        async def save(reference="latest_image", **kwargs):
            return await write_tools.propose_save_attachment(ctx, {"items": [{"attachment": reference, **kwargs}]})

        pending = await save()
        self.assertNotIn("auto", pending.event)
        self.assertEqual(query.call_args.args[1], (1, 2, "chat"))
        self.assertEqual(propose.await_args.args[1]["items"][0]["path"], "相册/第二张.png")
        await save("latest_images", target="壁纸/")
        self.assertEqual([item["path"] for item in propose.await_args.args[1]["items"]],
                         ["相册/壁纸/第一张.png", "相册/壁纸/第二张.png"])
        for bad in ("../", "/其他/", "私密:/"):
            with self.assertRaises(ToolError):
                await save(target=bad)
        propose.return_value = {"action_id": "test", "auto": True, "outcome": {"ok": 1, "saved_paths": ["/相册/晚霞 (2).png"]}}
        saved = await save(target="晚霞.png")
        self.assertEqual(propose.await_args.args[1]["items"][0]["path"], "相册/晚霞.png")
        self.assertEqual(saved.result["result"]["saved_paths"], ["/相册/晚霞 (2).png"])
        for download in (client_tools.ui_download, client_tools.desktop_download):
            result = await download(ctx, {"paths": ["latest_image"]})
            self.assertEqual(result.event["action"], "attachment_download")
            self.assertEqual(result.event["items"][0]["id"], "b")
        ctx.scope_root = ""
        await save()
        self.assertEqual(propose.await_args.args[1]["items"][0]["path"], "第二张.png")
        ctx.state["drawing_failed"] = True
        with self.assertRaises(ToolError):
            await save()
        ctx.state.clear()
        query.return_value.fetchall.return_value = []
        with self.assertRaises(ToolError):
            await save()

    def test_invalid_or_local_result_is_rejected(self):
        for value in ({"data": []}, {"data": [{"url": "file:///local.png"}]}, {"data": [{"b64_json": "!invalid!"}]}):
            with self.assertRaises(ToolError):
                image_tools.decode_result(json.dumps(value).encode())
