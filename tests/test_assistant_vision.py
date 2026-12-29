"""文件助手识图与聊天框附件（docs/assistant-design.md §22）。"""
import json
import unittest
from urllib.parse import quote

from tests.test_assistant import AssistantCase, answer, call
from tgdrive.assistant import prompts, providers
from tgdrive.assistant.providers import ProviderError
from tgdrive.assistant.tools import ToolContext, ToolError
from tgdrive.objects import Scope

JPEG = b"\xff\xd8\xff\xe0" + b"poster-jpeg" * 20
PNG = b"\x89PNG\r\n\x1a\n" + b"original-png" * 20
SHOT = "截图 1.png"


async def upload(case, user, name, data, content_type="application/octet-stream"):
    """经对话附件接口上传，返回附件信息。"""
    status, headers, body = await case.client.request("PUT", f"/api/user/v1/assistant/attachments?name={quote(name)}", data,
                                                      {**user, "content-type": content_type})
    case.assertEqual(status, 201, body)
    return json.loads(body)


class VisionTests(AssistantCase):
    async def prepare(self, *, can_see: bool):
        admin, _, model = await self.setup_assistant()
        if can_see:
            status, model = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"vision": "yes"}, admin)
            self.assertEqual(status, 200, model)
            self.assertTrue(model["capabilities"]["vision"])
        user = await self.client.login("user", "alice@example.com", "alice password")
        await self.put("相册/cat.jpg", b"large original that is not used" * 10)
        await self.app.objects.set_thumbnail(Scope(self.alice.bucket_id), "相册/cat.jpg", JPEG, "poster")
        await self.put("相册/notes.txt", b"hello")
        await self.put("文档/readme.txt", b"doc")
        self.shot = await upload(self, user, SHOT, PNG, "image/png")
        return admin, user, model

    @staticmethod
    def user_messages(call_record):
        return [m for m in call_record["messages"] if m["role"] == "user" and not m["content"].startswith("<context>")]

    def test_mentions_and_attachments_reach_vision_model_in_current_run_only(self):
        async def scenario():
            _, user, _ = await self.prepare(can_see=True)
            conversation = await self.start_conversation(user)
            self.model.replies = [answer("一只猫和一张截图。"), answer("好的。")]
            status, data = await self.send(user, conversation, "描述一下 @/相册/cat.jpg 和附件", scope="path", scope_path="/相册/",
                                           mentions=["/相册/cat.jpg", "/相册/notes.txt"], attachments=[self.shot["id"]])
            self.assertEqual(status, 201, data)
            first = self.user_messages(self.model.calls[0])[-1]
            self.assertEqual([(image["path"], image["mime"]) for image in first["images"]],
                             [("/相册/cat.jpg", "image/jpeg"), ("附件:" + SHOT, "image/png")])
            self.assertEqual(first["images"][0]["data"], JPEG, "优先发送预览图")
            self.assertEqual(first["images"][1]["data"], PNG, "没有预览图时发送受支持格式的小原图")
            self.assertIn("[附件]", first["content"])
            self.assertIn("附件:" + SHOT, first["content"])
            self.assertNotIn(".tgdrive", json.dumps(self.model.calls[0]["messages"], ensure_ascii=False, default=str), "模型看不到存放位置")
            self.assertIn("view_image", self.model.calls[0]["tools"])
            # 附件在作用域外也允许；留痕只保存路径，不保存图片字节。
            stored = [m for m in await self.messages(user, conversation) if m["role"] == "user"][0]
            self.assertEqual([(item["id"], item["name"], item["image"]) for item in stored["attachments"]], [(self.shot["id"], SHOT, True)])
            self.assertNotIn("images", stored)
            await self.send(user, conversation, "谢谢")
            earlier, latest = self.user_messages(self.model.calls[-1])[-2:]
            self.assertNotIn("images", earlier, "更早轮次的图片不再发送")
            self.assertIn("是之前消息里的图片", earlier["content"])
            self.assertNotIn("images", latest)
        self.run_async(scenario())

    def test_model_without_vision_gets_note_and_no_tool(self):
        async def scenario():
            _, user, _ = await self.prepare(can_see=False)
            conversation = await self.start_conversation(user)
            self.model.replies = [answer("我看不到图片。")]
            status, _ = await self.send(user, conversation, "这是什么", mentions=["/相册/cat.jpg"])
            self.assertEqual(status, 201)
            message = self.user_messages(self.model.calls[0])[-1]
            self.assertNotIn("images", message)
            self.assertIn("当前模型不能识图", message["content"])
            self.assertNotIn("view_image", self.model.calls[0]["tools"])
        self.run_async(scenario())

    def test_view_image_and_read_only_attachment_allowlist(self):
        async def scenario():
            _, user, _ = await self.prepare(can_see=True)
            conversation = await self.start_conversation(user)
            self.model.replies = [call("view_image", path="附件:" + SHOT), call("propose_move", sources=["附件:" + SHOT], target="/文档/"),
                                  answer("看过了。")]
            status, data = await self.send(user, conversation, "看看附件", scope="path", scope_path="/文档/", attachments=[self.shot["id"]])
            self.assertEqual(status, 201, data)
            tool = [m for m in self.model.calls[1]["messages"] if m["role"] == "tool"][-1]
            self.assertEqual([(image["path"], image["mime"]) for image in tool["images"]], [("附件:" + SHOT, "image/png")])
            messages = await self.messages(user, conversation)
            viewed, moved = [m for m in messages if m["role"] == "tool"]
            self.assertEqual(viewed["status"], "ok")
            self.assertEqual(viewed["result"]["path"], "附件:" + SHOT)
            self.assertNotIn("images", viewed, "图片引用只留在服务端")
            self.assertEqual(moved["status"], "error", "写入工具不能处理附件")
            self.assertIn("propose_save_attachment", moved["result"]["error"])
            self.assertEqual(self.service._conversation_taint(conversation), "查看过图片内容")
        self.run_async(scenario())

    def test_attachment_validation(self):
        async def scenario():
            _, user, _ = await self.prepare(can_see=True)
            conversation = await self.start_conversation(user)
            for attachments, reason in ((["/相册/cat.jpg"], "不存在"), (["0" * 32], "不存在"),
                                        ([self.shot["id"]] * 11, "最多 10 个"), ("abc", "最多 10 个")):
                status, data = await self.send(user, conversation, "看看", attachments=attachments)
                self.assertEqual(status, 400, attachments)
                self.assertIn(reason, json.dumps(data, ensure_ascii=False))
        self.run_async(scenario())

    def test_vision_override_survives_catalog_refresh(self):
        async def scenario():
            admin, _, model = await self.prepare(can_see=True)
            self.assertIn("vision", self.service.channels.model(model["id"])["manual_fields"])
            self.service.catalog.refresh_models()
            self.assertTrue(self.service.channels.model(model["id"])["capabilities"]["vision"])
            status, model = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"vision": "auto"}, admin)
            self.assertEqual(status, 200, model)
            self.assertNotIn("vision", model["manual_fields"])
            self.assertFalse(self.service.channels.vision(model), "目录没有声明时按不支持处理")
        self.run_async(scenario())

    def test_estimate_does_not_count_base64(self):
        estimate = self.service._estimate([{"role": "user", "content": "看图",
                                            "images": [{"mime": "image/png", "data": b"x" * 2_000_000, "path": "/a.png"}]}])
        self.assertLess(estimate, 2000)

    def test_attachment_names_resolve_for_read_tools_only(self):
        key = ".tgdrive/assistant/" + "a" * 32 + "/" + SHOT
        context = ToolContext(1, self.alice.bucket_id, "文档/", self.app.objects, None, "files", "", {}, {},
                              attachments={SHOT: key}, read_only=True)
        self.assertEqual(context.resolve("附件:" + SHOT), key)
        self.assertEqual(context.scope_for(key).prefix, "")
        self.assertEqual(context.display(key), "附件:" + SHOT)
        for value in ("附件:other.png", "/.tgdrive/assistant/" + "a" * 32 + "/" + SHOT):
            with self.assertRaises(ToolError):
                context.resolve(value)
        writer = ToolContext(1, self.alice.bucket_id, "文档/", self.app.objects, None, "files", "", {}, {}, attachments={SHOT: key})
        with self.assertRaises(ToolError):
            writer.resolve("附件:" + SHOT)
        self.assertEqual(writer.scope_for(key).prefix, "文档/")

    def test_image_limit_is_learned_and_the_run_continues(self):
        """模型服务限制一次能看的图片数时减到它接受的张数再发，不让整轮失败；同一模型之后直接按上限发送。"""
        async def scenario():
            _, user, model = await self.prepare(can_see=True)
            conversation = await self.start_conversation(user)
            real, limit = self.service.chat, 1

            async def limited(endpoint, name, system, messages, tools, **options):
                if sum(len(m.get("images") or []) for m in messages) > limit:
                    raise ProviderError("Too many images: max 1 per request", status=400, code="image_limit", images=1)
                if system == prompts.DESCRIBE_SYSTEM:
                    described.append(messages[0]["images"][0]["path"])
                    return answer(f"1. 描述{len(described)}：金额 1,899")
                return await real(endpoint, name, system, messages, tools, **options)

            described = []
            self.service.chat = limited
            shots = iter(range(1, 9))
            self.model.replies = [answer("看到两张。"), answer("两张都看过。")]
            for turn in range(2):
                pair = [(await upload(self, user, f"第 {turn}{n} 张.png", PNG + bytes([next(shots)]), "image/png"))["id"] for n in range(2)]
                status, data = await self.send(user, conversation, "描述这两张", attachments=pair)
                self.assertEqual(status, 201, data)
                last = [m for record in self.model.calls for m in self.user_messages(record) if m.get("images")][-1]
                self.assertEqual(len(last["images"]), 1)
                self.assertIn("第 11 张" if turn else "第 01 张", last["images"][0]["path"], "保留最近的一张")
                self.assertIn(f"第 {turn}0 张.png：描述{turn + 1}：金额 1,899", last["content"], "放不下的先写成文字")
            self.assertEqual(len(described), 2, "每张只描述一次")
            self.assertEqual(prompts.split_descriptions("1. 甲\n补充\n2、乙", 2), ["甲 补充", "乙"])
            self.assertEqual(prompts.split_descriptions("只有一段", 2), ["只有一段"] * 2)
            self.assertEqual(self.service._image_limits, {model["id"]: 1})
        self.run_async(scenario())


class ProviderImageFormatTests(unittest.TestCase):
    IMAGE = {"mime": "image/png", "data": b"png", "path": "/a.png"}

    def test_openai_puts_tool_images_after_the_whole_batch(self):
        messages = [{"role": "user", "content": "看图", "images": [self.IMAGE]},
                    {"role": "assistant", "content": "", "tool_calls": [{"id": "1", "name": "view_image", "arguments": "{}"},
                                                                         {"id": "2", "name": "list_folder", "arguments": "{}"}]},
                    {"role": "tool", "tool_call_id": "1", "content": "ok", "images": [self.IMAGE]},
                    {"role": "tool", "tool_call_id": "2", "content": "ok"}]
        result = providers._openai_messages("system", messages)
        self.assertEqual([item["role"] for item in result], ["system", "user", "assistant", "tool", "tool", "user"])
        self.assertEqual(result[1]["content"][1], {"type": "image_url", "image_url": {"url": "data:image/png;base64,cG5n"}})
        self.assertEqual(result[3]["content"], "ok", "工具消息保持文本")
        self.assertEqual(result[5]["content"][1]["image_url"]["url"], "data:image/png;base64,cG5n")

    def test_anthropic_uses_image_blocks(self):
        messages = [{"role": "user", "content": "看图", "images": [self.IMAGE]},
                    {"role": "assistant", "content": "", "tool_calls": [{"id": "1", "name": "view_image", "arguments": "{}"}]},
                    {"role": "tool", "tool_call_id": "1", "content": "ok", "images": [self.IMAGE]}]
        result = providers._anthropic_messages(messages)
        image = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "cG5n"}}
        self.assertEqual(result[0]["content"][1], {**image, "cache_control": providers.CACHE}, "上一个 user 轮次末尾是缓存断点")
        self.assertEqual(result[2]["content"][0]["content"], [{"type": "text", "text": "ok"}, image])

    def test_text_only_messages_are_unchanged(self):
        result = providers._openai_messages("system", [{"role": "user", "content": "你好"}])
        self.assertEqual(result[1], {"role": "user", "content": "你好"})


if __name__ == "__main__":
    unittest.main()
