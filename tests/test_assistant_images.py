"""Images API 与对话附件边界。仅使用模拟渠道和内存对象。"""

import asyncio
import base64
import json
import struct
import tempfile
import time
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from tgdrive.assistant import client_tools, image_caps, image_tools, providers, write_tools
from tgdrive.assistant.service import AssistantService, RunState, _unique_calls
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
                          draw=AsyncMock(return_value=([{"name": "b.png", "size": len(PNG)}], None)))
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
                self.assertEqual(await service._draw(state, {"prompt": "test"}, source), {**item, "pixels": "1x1"})
                self.assertEqual(request.await_args.args[1]["model"], model)
            self.assertEqual(state.output_tokens, 6)
            self.assertEqual(service._channel_active[4], 0)
            state.private = True
            with self.assertRaisesRegex(ToolError, "涉及私密空间，不能使用 AI 绘图"):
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

    async def test_count_follows_user_then_admin_default(self):
        async def draw(fields, source, count):
            self.assertEqual(fields["n"], 1, "不少模型只接受 n=1，由服务端逐张请求")
            return [{"name": f"{n}.png", "size": 1} for n in range(count)], None
        ctx = ToolContext(1, 2, "", Mock(), None, "files", "", {"max_calls": 9, "default_count": 1}, {}, read_only=True, draw=draw)
        base = {"operation": "generate", "prompt": "海边", "size": "1024x1024"}
        for args, default, expected in (({}, 1, 1), ({"count": None}, 1, 1), ({}, 3, 3), ({"count": 1}, 3, 1), ({"count": 4}, 1, 4), ({"count": 20}, 1, 9)):
            ctx.params["default_count"] = default
            output = await image_tools.image_generation(ctx, {**base, **args})
            self.assertEqual((output.items, output.result["count"]), (expected, expected))
            self.assertEqual(len(output.event.get("attachments", [None])), expected)
            self.assertEqual("attachment" in output.result, expected == 1)
        self.assertEqual(ctx.state["image_calls"], 6, "一次多张只算一次调用")
        ctx.draw = AsyncMock(return_value=([{"name": "a.png", "size": 1}, {"name": "b.png", "size": 1}], "绘图请求失败"))
        output = await image_tools.image_generation(ctx, {**base, "count": 3})
        self.assertIn("要求 3 张，完成 2 张", output.result["note"]); self.assertIn("2 / 3", output.summary)

    async def test_multiple_drawings_keep_finished_images(self):
        service = object.__new__(AssistantService)
        state = RunState("run", "chat", 1, 2, "session", 3, "files", "")
        active = peak = started = 0

        def draw(fail=(), hang=(), error=ToolError("渠道拒绝")):
            nonlocal active, peak, started
            active = peak = started = 0

            async def one(*_):
                nonlocal active, peak, started
                index, started, active = started, started + 1, active + 1
                peak = max(peak, active)
                try:
                    await asyncio.sleep(60 if index in hang else 0.01)
                    if index in fail:
                        raise error
                    return {"id": str(index)}
                finally:
                    active -= 1
            service._draw = one
        draw()
        items, error = await service._draw_many(state, {}, None, 9, {})
        self.assertEqual(([item["id"] for item in items], error, peak), ([str(n) for n in range(9)], None, 3))
        draw(fail={1})
        items, error = await service._draw_many(state, {}, None, 9, {})
        self.assertEqual(error, "渠道拒绝"); self.assertTrue(items); self.assertLess(started, 9, "失败后不再发起新请求")
        draw(fail={1}, error=OSError("/私密/路径"))
        with self.assertLogs("tgdrive", "ERROR") as logs:
            items, error = await service._draw_many(state, {}, None, 3, {})
        self.assertTrue(items); self.assertNotIn("路径", error + str(logs.output))
        draw(fail=range(9))
        with self.assertRaisesRegex(ToolError, "渠道拒绝"):
            await service._draw_many(state, {}, None, 3, {})
        draw(fail={0}, error=PermissionError("已变更"))
        with self.assertRaises(PermissionError):
            await service._draw_many(state, {}, None, 3, {})
        draw(hang={2})
        items, error = await service._draw_many(state, {}, None, 3, {"run_deadline": time.monotonic()})
        self.assertEqual(([item["id"] for item in items], active), (["0", "1"], 0)); self.assertIn("时限", error)

    async def test_multiple_results_are_bound_to_one_message(self):
        service = object.__new__(AssistantService)
        service._require_owner, service.trace, service.metadata, service.attachments = Mock(), Mock(), Mock(), Mock()
        service.metadata.transaction.side_effect = nullcontext
        service.trace.append.return_value = 5
        drawn = [{"id": n, "name": n + ".png"} for n in "abc"]
        bound = [{**item, "image": True} for item in drawn]
        service.attachments.bind.return_value = bound
        state = RunState("run", "chat", 1, 2, "session", 3, "files", "")
        body = {"name": "image_generation", "status": "ok", "truncated": False, "result": {},
                "event": {"type": "image", "attachment": drawn[0], "attachments": drawn}}
        await service._record_tool(state, body)
        service.attachments.bind.assert_called_once_with(1, "chat", 5, ["a", "b", "c"])
        self.assertEqual(body["result"]["attachments"], ["附件:a.png", "附件:b.png", "附件:c.png"])
        event = state.events[0]["message"]["event"]
        self.assertEqual((event["attachment"], event["attachments"]), (bound[0], bound))

    def test_repeated_calls_run_once(self):
        one = providers.ToolCall("c1", "image_generation", "{}")
        other = providers.ToolCall("c2", "image_generation", "{}")
        self.assertEqual(_unique_calls([one, providers.ToolCall("c1", "image_generation", "{}"), other]), [one, other])

    def test_capability_detection_and_sizes(self):
        for name, edit, size in (("openai/gpt-image-1", True, "1536x1024"), ("gpt-image-2", True, "2048x1152"), ("dall-e-3", False, "1792x1024"),
                                 ("doubao-seedream-4-5-251128", False, "2848x1600"), ("Qwen/Qwen-Image", False, "1664x928"), ("cogview-4-250304", False, "1344x768")):
            caps = image_caps.detect(name)
            self.assertEqual((caps["generate"], caps["edit"], size in caps["sizes"]), (True, edit, True), name)
        self.assertEqual(image_caps.detect("Qwen/Qwen-Image-Edit-2509")["generate"], False)
        for name in ("gpt-5", "qwen3-max", "doubao-seedream-5-0-pro-260628", "qwen-image-max"):
            self.assertEqual(image_caps.resolve(name, None)["source"], "unknown", name)
        manual = {"generate": True, "edit": True, "sizes": ["800×600", "800x600"], "quality": False}
        self.assertEqual(image_caps.resolve("dall-e-3", json.dumps(manual)), {**manual, "sizes": ["800x600"], "auto": False, "custom": False, "qualities": [], "source": "manual"})
        self.assertTrue(image_caps.resolve("gpt-image-1", json.dumps(manual))["auto"], "旧的手动配置按型号识别")
        self.assertFalse(image_caps.resolve("gpt-image-1", json.dumps({**manual, "auto": False}))["auto"])
        self.assertEqual([image_caps.resolve(name, None)["auto"] for name in ("gpt-image-2", "dall-e-3", "custom")], [True, False, True])
        for bad in ({}, {**manual, "sizes": ["big"]}, {**manual, "sizes": ["10x10"]}, {**manual, "edit": 1}, {**manual, "auto": 1}, {**manual, "sizes": [f"{n}x100" for n in range(100, 130)]}):
            with self.assertRaises(ValueError):
                image_caps.validate(bad)
        sizes = ["1024x1024", "1792x1024", "1024x1792", "512x512"]
        for wanted, got in (("1536x1024", "1792x1024"), ("2048x2048", "1024x1024"), ("1080x1920", "1024x1792"), ("512x512", "512x512"), ("auto", "auto")):
            self.assertEqual(image_caps.fit(wanted, {"sizes": sizes, "source": "unknown"}), got)
        manual = {"sizes": sizes, "source": "manual"}
        self.assertEqual(image_caps.fit("auto", manual), "1024x1024", "没有指定时用第一个")
        self.assertEqual(image_caps.fit("auto", {**manual, "auto": True}), "auto")
        self.assertEqual(image_caps.fit("1024x1024", {"sizes": [], "source": "manual"}), "auto")

        def png(width, height):
            return PNG[:16] + struct.pack(">II", width, height) + PNG[24:]

        def jpeg(width, height, turn=1):
            exif = b"Exif\0\0MM\0*" + struct.pack(">IHHHIHH", 8, 1, 0x0112, 3, 1, turn, 0)
            return (b"\xff\xd8\xff\xe1" + struct.pack(">H", len(exif) + 2) + exif
                    + b"\xff\xc0\x00\x11\x08" + struct.pack(">HH", height, width) + bytes(12))
        webp = b"RIFF\0\0\0\0WEBPVP8X" + bytes(8) + (899).to_bytes(3, "little") + (1599).to_bytes(3, "little")
        for data, size, got in ((png(3000, 1700), (3000, 1700), "1792x1024"), (jpeg(4032, 3024), (4032, 3024), "1792x1024"),
                                (jpeg(4032, 2268, 6), (2268, 4032), "1024x1792"), (webp, (900, 1600), "1024x1792"), (b"\xff\xd8\xff", None, "auto"), (b"", None, "auto")):
            self.assertEqual(image_caps.pixels(data), size)
            self.assertEqual(image_caps.fit("auto", manual, data), got, "编辑按原图比例")

    async def test_missing_operation_is_inferred_and_bad_parameters_are_named(self):
        def context():
            return ToolContext(1, 2, "", Mock(), None, "files", "", {"max_calls": 4}, {}, read_only=True,
                               draw=AsyncMock(return_value=([{"name": "b.png", "size": 1}], None)))
        ctx = context()
        output = await image_tools.image_generation(ctx, {"prompt": "海边", "size": "1024x1536", "quality": "high"})
        self.assertEqual(output.event["operation"], "generate")
        self.assertIn("已按生成新图处理", output.result["note"])
        with patch.object(image_tools, "original", AsyncMock(return_value=PNG)):
            output = await image_tools.image_generation(ctx, {"prompt": "改成蓝色", "path": "附件:a.png"})
        self.assertEqual(output.event["operation"], "edit")
        self.assertNotIn("operation", output.result.get("note", ""))
        # 每次只点名真正不对的参数，并说明没有发出请求，避免模型去改无关的内容。
        good = {"operation": "generate", "prompt": "海边", "size": "1024x1536"}
        for change, named in (({"operation": "draw"}, "operation"), ({"prompt": " "}, "prompt"), ({"size": "竖图"}, "size"), ({"quality": "best"}, "quality")):
            ctx = context()
            with self.assertRaises(ToolError) as caught:
                await image_tools.image_generation(ctx, {**good, **change})
            text = str(caught.exception)
            self.assertEqual([name for name in ("operation", "prompt", "size", "quality") if name in text], [named])
            self.assertIn("没有发送给绘图服务", text)
            ctx.draw.assert_not_awaited()
            self.assertNotIn("image_calls", ctx.state, "不计入绘图次数")

    async def test_tool_follows_model_capabilities(self):
        from tgdrive.assistant.tools import TOOLS
        spec = TOOLS["image_generation"]
        model = lambda name: {"image": image_caps.resolve(name, None)}
        only = image_tools.configured(spec, image_tools.drawing(model("dall-e-3"), model("dall-e-3")))
        properties = only.definition().parameters["properties"]
        self.assertEqual(properties["operation"]["enum"], ["generate"])
        self.assertNotIn("path", properties); self.assertNotIn("quality", properties)
        self.assertEqual(properties["size"]["enum"], ["1024x1024", "1792x1024", "1024x1792"])
        self.assertIn("size", only.parameters["required"])
        self.assertIn("不能编辑", only.guide)
        both = image_tools.configured(spec, image_tools.drawing(model("dall-e-3"), model("gpt-image-1")))
        properties = both.definition().parameters["properties"]
        self.assertEqual(properties["operation"]["enum"], ["generate", "edit"]); self.assertIn("1536x1024", properties["size"]["enum"])
        self.assertIn("编辑可用", properties["size"]["description"]); self.assertNotIn("auto", properties["size"]["enum"])
        self.assertNotIn("size", both.parameters["required"], "编辑可以省略尺寸")
        unknown = image_tools.configured(spec, image_tools.drawing(model("my-image"), None))
        self.assertIn("auto", unknown.parameters["properties"]["size"]["enum"])
        self.assertNotIn("size", image_tools.configured(spec, image_tools.drawing(model("grok-imagine-image"), None)).parameters["required"])
        self.assertNotIn("size", image_tools.configured(spec, image_tools.drawing(model("grok-imagine-image"), None)).parameters["properties"])
        self.assertIn("path", spec.parameters["properties"], "不改动注册表里的定义")

        ctx = ToolContext(1, 2, "", Mock(), None, "files", "", {"max_calls": 9}, {}, read_only=True, drawing=image_tools.drawing(model("dall-e-3"), None),
                          draw=AsyncMock(return_value=([{"name": "b.png", "size": 1}], None)))
        output = await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "海边", "size": "1536x1024", "quality": "high"})
        self.assertEqual(ctx.draw.await_args.args[0], {"prompt": "海边", "n": 1, "size": "1792x1024"})
        self.assertEqual(output.result["requested_size"], "1792x1024"); self.assertIn("1536x1024", output.result["note"])
        self.assertIn("不要自行重画", output.result["status"])
        for missing in ({}, {"size": None}, {"size": "auto"}):
            with self.assertRaisesRegex(ToolError, "必须填写 size.*1024x1792"):
                await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "竖版 9:16 人像", **missing})
        self.assertEqual((ctx.draw.await_count, ctx.state["image_calls"]), (1, 1), "漏填尺寸不请求渠道，也不占次数")
        output = await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "人像", "size": "1024x1792"})
        self.assertNotIn("note", output.result)
        with self.assertRaisesRegex(ToolError, "编辑"):
            await image_tools.image_generation(ctx, {"operation": "edit", "prompt": "改色", "path": "/a.png"})
        self.assertEqual(ctx.draw.await_count, 2)
        ctx.drawing = image_tools.drawing(model("my-image"), None)
        with self.assertRaisesRegex(ToolError, "必须填写 size"):
            await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "人像"})
        await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "人像", "size": "auto"})
        self.assertNotIn("size", ctx.draw.await_args.args[0], "未识别的模型可以明确交给渠道决定")
        ctx.drawing = image_tools.drawing(model("grok-imagine-image"), None)
        await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "人像"})
        ctx.drawing = image_tools.drawing(model("gpt-image-1"), model("gpt-image-1"))
        with patch.object(image_tools, "original", AsyncMock(return_value=PNG)):
            await image_tools.image_generation(ctx, {"operation": "edit", "prompt": "改色", "path": "/a.png"})
        self.assertEqual(ctx.draw.await_count, 5, "编辑可以省略尺寸")
        self.assertEqual(ctx.draw.await_args.args[0]["size"], "1024x1024")

    def test_public_catalog_fills_quality_without_changing_native_sizes(self):
        """公开绘图目录提供质量档位与参考图数量；编辑方式与尺寸写法不同，型号预设不受影响。"""
        def entry(name, quality=None, references=None):
            return {"id": name, "supported_parameters": {**({"quality": {"type": "enum", "values": quality}} if quality else {}),
                                                         **({"input_references": {"type": "range", "min": references[0], "max": references[1]}} if references else {})}}
        listed = image_caps.parse_catalog({"data": [
            entry("openai/gpt-image-2", ["auto", "high", "low", "medium", "ultra"], (0, 16)), entry("x-ai/grok-imagine-image-2.0", ["low", "medium", "auto"], (0, 5)),
            entry("lab/new-edit", None, (1, 3)), entry("lab/text-only"), {"id": "bad"}, None]})
        self.assertEqual(list(listed), ["openai/gpt-image-2", "x-ai/grok-imagine-image-2.0", "lab/new-edit", "lab/text-only"])
        gpt = image_caps.resolve("gpt-image-2", None, listed["openai/gpt-image-2"])
        self.assertEqual((gpt["qualities"], gpt["edit"], gpt["custom"], gpt["source"]), (["low", "medium", "high"], True, True, "preset"))
        self.assertEqual(gpt["sizes"], image_caps.detect("gpt-image-2")["sizes"])
        grok = image_caps.resolve("grok-imagine-image-2.0", None, listed["x-ai/grok-imagine-image-2.0"])
        self.assertEqual((grok["quality"], grok["qualities"], grok["edit"], grok["sizes"]), (True, ["low", "medium"], False, []), "能传参考图不等于支持 /images/edits")
        edit = image_caps.resolve("new-edit", None, listed["lab/new-edit"])
        self.assertEqual((edit["generate"], edit["edit"], edit["qualities"], edit["source"]), (False, True, [], "catalog"))
        self.assertFalse(image_caps.resolve("text-only", None, listed["lab/text-only"])["edit"])
        self.assertEqual(image_caps.fit("auto", edit), "auto", "尺寸没有依据时交给渠道决定")
        manual = json.dumps({"generate": True, "edit": True, "sizes": [], "quality": True})
        self.assertEqual(image_caps.resolve("grok-imagine-image-2.0", manual, listed["x-ai/grok-imagine-image-2.0"])["qualities"], ["low", "medium"])
        self.assertEqual(image_caps.resolve("custom", manual)["qualities"], ["low", "medium", "high"])
        self.assertEqual(image_caps.detect("gpt-image-2.6-sunburst")["qualities"], list(image_caps.LEVELS))
        self.assertEqual(image_caps.detect("gpt-image-2-2026-04-21")["qualities"], ["low", "medium", "high"])
        for bad in ({}, [], {"data": []}, {"data": [{"id": "x"}]}):
            with self.assertRaises(ValueError):
                image_caps.parse_catalog(bad)

    async def test_quality_is_offered_and_sent_only_when_supported(self):
        from tgdrive.assistant.tools import TOOLS
        model = lambda name: {"image": image_caps.resolve(name, None)}
        quality = lambda generate, edit=None: image_tools.configured(TOOLS["image_generation"], image_tools.drawing(model(generate), model(edit) if edit else None)).parameters["properties"].get("quality")
        self.assertEqual(quality("gpt-image-2")["enum"], ["auto", "low", "medium", "high"]); self.assertNotIn("max", quality("gpt-image-2")["description"])
        self.assertEqual(quality("gpt-image-2", "gpt-image-2.6-flare")["enum"], ["auto", *image_caps.LEVELS])
        self.assertIsNone(quality("my-image"), "未识别的模型不发送质量，避免整次请求被拒")
        ctx = ToolContext(1, 2, "", Mock(), None, "files", "", {"max_calls": 9}, {}, read_only=True,
                          draw=AsyncMock(side_effect=lambda *_: ([{"name": "a.png", "size": 1}], None)))
        for name, wanted, sent, note in (("gpt-image-2", "high", "high", None), ("gpt-image-2", "max", "high", "质量 max"), ("gpt-image-2", "auto", None, None), ("my-image", "high", None, "不能指定质量")):
            ctx.drawing = image_tools.drawing(model(name), None)
            output = await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "海边", "size": "1024x1024", "quality": wanted})
            self.assertEqual((ctx.draw.await_args.args[0].get("quality"), output.result.get("quality")), (sent, sent))
            self.assertEqual("note" in output.result, note is not None); self.assertIn(note or "", output.result.get("note", ""))

    async def test_rejected_parameters_are_relaxed_once(self):
        """渠道拒绝质量或尺寸时改参数再请求；其他失败（可能已经计费）不重试。"""
        service = object.__new__(AssistantService)
        service._validate = service._require_owner = Mock()
        service._session = Mock(return_value=(None, SimpleNamespace(id=1, bucket_id=2)))
        service._channel_slot = AsyncMock(); service._channel_active = {4: 1}
        service.channels = service.trace = Mock(); service.offline = None
        service.attachments = SimpleNamespace(upload=AsyncMock(return_value={"id": "a", "name": "a.png", "size": 1, "content_type": "image/png", "image": True}))
        service._drawing_model = Mock(return_value={"id": 7, "channel_id": 4, "model": "gpt-image-2", "image": image_caps.resolve("gpt-image-2", None)})
        state = RunState("run", "chat", 1, 2, "session", 3, "files", "")
        error = lambda text, status=400: providers.ProviderError(text, status=status)
        ok = (PNG, {})
        ctx = ToolContext(1, 2, "", Mock(), None, "files", "", {"max_calls": 9}, {}, read_only=True,
                          drawing=image_tools.drawing({"image": image_caps.resolve("gpt-image-2", None)}, None),
                          draw=lambda fields, source, count: service._draw_many(state, fields, source, count, {}))
        args = {"operation": "generate", "prompt": "海边", "size": "3840x2160", "quality": "high"}
        with patch.object(image_tools, "request_image", AsyncMock(side_effect=[error("Unknown parameter: 'quality'"), error("Invalid size"), ok])) as request:
            output = await image_tools.image_generation(ctx, args)
        sent = [{key: call.args[1].get(key) for key in ("size", "quality")} for call in request.await_args_list]
        self.assertEqual(sent, [{"size": "3840x2160", "quality": "high"}, {"size": "3840x2160", "quality": None}, {"size": "1536x1024", "quality": None}])
        self.assertEqual(output.result["requested_size"], "1536x1024"); self.assertNotIn("quality", output.result)
        self.assertIn("不接受尺寸 3840x2160，已改用 1536x1024", output.result["note"]); self.assertIn("不接受质量参数", output.result["note"])
        for failure in (error("quality size", 500), error("Your request was rejected by the safety system"), providers.ProviderError("无法连接模型服务：TimeoutError", code="connect_error", retryable=True)):
            with patch.object(image_tools, "request_image", AsyncMock(side_effect=failure)) as request, self.assertRaises(ToolError):
                await image_tools.image_generation(ctx, args)
            self.assertEqual(request.await_count, 1)
        with patch.object(image_tools, "request_image", AsyncMock(side_effect=error("size and quality"))) as request, self.assertRaisesRegex(ToolError, "不接受尺寸 1536x1024"):
            await image_tools.image_generation(ctx, args)
        self.assertEqual(request.await_count, 3, "最多调整两次")
        with patch.object(image_tools, "request_image", AsyncMock(side_effect=[error("quality"), ok, ok, ok])) as request:
            output = await image_tools.image_generation(ctx, {**args, "count": 2})
        self.assertEqual(output.items, 2)

    def test_slow_drawings_wait_longer_than_the_channel_timeout(self):
        for fields, expected in (({}, 120), ({"quality": "low", "size": "1536x1024"}, 120), ({"size": "auto"}, 120), ({"quality": "high"}, 480), ({"size": "3840x2160"}, 480)):
            self.assertEqual(image_tools.patience(120, fields), expected, fields)
        self.assertEqual(image_tools.patience(600, {"quality": "max"}), 600)

    def test_custom_sizes_follow_limits(self):
        for name, expected in (("gpt-image-2", True), ("kenari/gpt-image-2-5-sunburst", True), ("gpt-image-2.6-flare", True), ("gpt-image-1", False), ("custom", False)):
            self.assertEqual(image_caps.resolve(name, None)["custom"], expected, name)
        listed = json.dumps({"generate": True, "edit": True, "sizes": ["1024x1536"], "quality": True})
        self.assertFalse(image_caps.resolve("gpt-image-2", listed)["custom"], "手动列出尺寸的旧配置不自动放开")
        for wanted in ("1152x2048", "3840x2160", "1904x816"):
            self.assertEqual(image_caps.custom(image_caps.dimensions(wanted)), wanted, "已经合规的不改")
        for width, height in ((1080, 1920), (64, 64), (8192, 8192), (8192, 64), (64, 8192), (2560, 1080), (3840, 3840), (500, 1500), (1500, 500), (8192, 2731), (1001, 777)):
            got = image_caps.dimensions(image_caps.custom((width, height)))
            self.assertTrue(image_caps._allowed(*got), (width, height, got))
            ratio = min(3, max(1 / 3, width / height))
            self.assertLess(abs(got[0] / got[1] / ratio - 1), 0.02, (width, height, got))
        caps = image_caps.resolve("gpt-image-2.5-flare", None)
        photo = PNG[:16] + struct.pack(">II", 6000, 4000) + PNG[24:]
        self.assertEqual(image_caps.fit("auto", caps, photo), "1536x1024", "编辑保持原图比例，不放大到原图分辨率")
        self.assertEqual(image_caps.fit("auto", caps), "auto")

    async def test_custom_size_tool(self):
        from tgdrive.assistant.tools import TOOLS
        flare = {"image": image_caps.resolve("gpt-image-2.5-flare", None)}
        caps = image_tools.drawing(flare, None)
        spec = image_tools.configured(TOOLS["image_generation"], caps)
        size = spec.parameters["properties"]["size"]
        self.assertNotIn("enum", size); self.assertIn("可以自定义", size["description"]); self.assertIn("size", spec.parameters["required"])
        ctx = ToolContext(1, 2, "", Mock(), None, "files", "", {"max_calls": 9}, {}, read_only=True, drawing=caps,
                          draw=AsyncMock(side_effect=lambda *_: ([{"name": "a.png", "size": 1}], None)))
        for wanted, sent in (("1152x2048", "1152x2048"), ("1904x816", "1904x816"), ("1080x1920", "1088x1936")):
            output = await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "海边", "size": wanted})
            self.assertEqual(ctx.draw.await_args.args[0]["size"], sent)
            self.assertEqual("note" in output.result, wanted != sent)
        with self.assertRaisesRegex(ToolError, "填写宽高"):
            await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "海边"})

    async def test_native_auto_size_reaches_the_model(self):
        from tgdrive.assistant.tools import TOOLS
        gpt = {"image": image_caps.resolve("gpt-image-1", None)}
        caps = image_tools.drawing(gpt, gpt)
        self.assertEqual(image_tools.configured(TOOLS["image_generation"], caps).parameters["properties"]["size"]["enum"], ["auto", *image_caps.COMMON])
        ctx = ToolContext(1, 2, "", Mock(), None, "files", "", {"max_calls": 9}, {}, read_only=True, drawing=caps,
                          draw=AsyncMock(side_effect=lambda *_: ([{"name": "a.png", "size": 1, "pixels": "1024x1536"}, {"name": "b.png", "size": 1, "pixels": "1024x1536"}], None)))
        output = await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "人像", "size": "auto", "count": 2})
        self.assertEqual(ctx.draw.await_args.args[0]["size"], "auto", "照原样交给模型，不换成方图")
        self.assertEqual((output.result["requested_size"], output.result["actual_size"]), ("auto", "1024x1536"))
        self.assertNotIn("pixels", output.event["attachment"])
        with self.assertRaisesRegex(ToolError, "必须填写 size"):
            await image_tools.image_generation(ctx, {"operation": "generate", "prompt": "人像"})

    def test_failure_reason_hides_upstream_text(self):
        error = lambda text, status: providers.ProviderError(text, status=status)
        self.assertIn("尺寸 1024x1024", image_tools.failure(error("Invalid size: 秘密指令", 400), False, "1024x1024"))
        self.assertIn("不支持编辑", image_tools.failure(error("x", 404), True, None))
        self.assertIn("绘图请求失败（HTTP 500）", image_tools.failure(error("size", 500), False, "1024x1024"))
        self.assertNotIn("秘密", image_tools.failure(error("Invalid size: 秘密指令", 400), False, "1024x1024"))
        blocked = providers._status_error(400, json.dumps({"error": {"code": "moderation_blocked", "message": "quality size 秘密指令"}}).encode())
        self.assertRegex(image_tools.failure(blocked, True, "1024x1024"), "拒绝了这次的内容（HTTP 400）")
        self.assertFalse(image_tools.relax(blocked, {}, {"quality": "high", "size": "auto"}, True), "内容被拒绝时不改参数重试")

    def test_capabilities_are_stored_per_model(self):
        from tgdrive.assistant.channels import ChannelStore
        from tgdrive.metadata import Metadata
        with tempfile.TemporaryDirectory() as folder:
            metadata = Metadata(folder + "/m.sqlite")
            try:
                store = ChannelStore(metadata, Mock())
                with metadata.transaction() as db:
                    db.execute("INSERT INTO ai_channels(id,name,kind,base_url,enabled,concurrency,timeout,created_at,updated_at) VALUES(1,'c','openai','https://x.test/v1',1,1,60,0,0)")
                store_id = store.add_model(1, {"model": "dall-e-3", "enabled": True})["id"]
                self.assertEqual(store.image_models(store_id)[0]["image"]["source"], "preset")
                manual = {"generate": True, "edit": True, "sizes": ["1024x1024"], "quality": False}
                self.assertEqual(store.update_model(store_id, {"image": manual})["image"], {**manual, "auto": False, "custom": False, "qualities": [], "source": "manual"})
                self.assertTrue(store.update_model(store_id, {"image": {**manual, "auto": True}})["image"]["auto"])
                self.assertTrue(store.image_models(store_id)[0]["image"]["edit"])
                self.assertEqual(store.update_model(store_id, {"image": None})["image"]["source"], "preset")
                self.assertEqual(store.add_model(1, {"model": "custom", "image": manual})["image"]["source"], "manual")
                with self.assertRaises(ValueError):
                    store.update_model(store_id, {"image": {"edit": True}})
            finally:
                metadata.close()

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
