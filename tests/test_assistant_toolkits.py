"""工具按需加载（docs/assistant-design.md §60）：常用工具常驻，其余按用户的话提前准备或由模型加载。"""
import unittest

from tests.test_assistant import AssistantCase, answer, call
from tgdrive.assistant import service as _service  # noqa: F401  注册全部工具
from tgdrive.assistant import toolkits
from tgdrive.assistant.tools import TOOLS, tools_for


class KitTests(unittest.TestCase):
    def test_every_registered_name_exists_once_and_loader_lists_only_available_kits(self):
        names = [name for kit in toolkits.KITS.values() for name in kit.tools]
        self.assertEqual(len(names), len(set(names)))
        self.assertLessEqual(set(names), set(TOOLS), "改名或删除工具时同步 KITS")
        self.assertTrue(all(need in toolkits.KITS for kit in toolkits.KITS.values() for need in kit.needs))
        telegram = tools_for(TOOLS, "telegram")
        offered = toolkits.offer({name: spec for name, spec in telegram.items() if name not in ("propose_share", "propose_unshare", "list_public_links")}, set())
        kinds = offered["load_tools"].parameters["properties"]["kits"]["items"]["enum"]
        self.assertNotIn("share", kinds, "没有可用工具的组不出现")
        self.assertNotIn("computer", kinds, "Telegram 没有本机工具")
        self.assertIn("cleanup", kinds)
        self.assertNotIn("find_duplicates", offered)
        self.assertNotIn("enum", TOOLS["load_tools"].parameters["properties"]["kits"]["items"], "不修改全局注册表")

    def test_loader_disappears_when_everything_is_loaded(self):
        tools = tools_for(TOOLS, "web")
        everything = toolkits.offer(tools, set(toolkits.KITS))
        self.assertEqual(set(everything), set(tools) - {"load_tools"})
        before, after = (toolkits.offer(tools, kits)["load_tools"].description for kits in (set(), {"share"}))
        self.assertEqual(before, after, "加载前后说明不变")

    def test_common_requests_prepare_their_tools(self):
        cases = {"有没有重复的文件？": "cleanup", "清空回收站": "cleanup", "把 cache-test 打包成 zip": "archive", "复制一份到 /备份/": "archive",
                 "我公开分享了哪些文件？": "share", "把这些移进私密空间": "private", "https://example.com/a.pdf": "download",
                 "我的离线下载任务怎么样了": "download", "帮我上网查一下": "web", "播放周杰伦的歌": "media", "补全这部剧的封面": "media",
                 "把这个文件夹下载到电脑": "computer", "画一张海边日落": "images", "保存这张图": "images"}
        for text, kit in cases.items():
            with self.subTest(text=text):
                self.assertIn(kit, toolkits.guess([text]))
        self.assertIn("download", toolkits.guess(["上网查一下"]), "上网常接着下载，一起准备")
        self.assertEqual(toolkits.guess(["把 /a.txt 改名为 b.txt"]), set())
        self.assertIn("images", toolkits.guess(["看看"], attachments=True))
        self.assertEqual(toolkits.guess(["继续"], {"find_duplicates", "list_folder"}), {"cleanup"}, "对话里用过的组继续带上")


class OnDemandTests(AssistantCase):
    def offered(self):
        return [set(item["tools"]) for item in self.model.calls if item["tools"]]

    async def ready(self):
        await self.setup_assistant()
        user = await self.client.login("user", "alice@example.com", "alice password")
        return user, await self.start_conversation(user)

    def test_model_loads_missing_tools_and_later_turns_keep_them(self):
        async def run():
            user, conversation = await self.ready()
            self.model.replies = [call("load_tools", kits=["cleanup"]), call("find_duplicates"), answer("没有")]
            _, data = await self.send(user, conversation, "帮我看看")
            self.assertEqual(self.service.runs[data["run_id"]].stop_reason, "completed")
            first, second = self.offered()[:2]
            self.assertIn("load_tools", first)
            self.assertNotIn("find_duplicates", first)
            self.assertLessEqual({"find_duplicates", "propose_restore"}, second)
            self.assertNotIn("propose_share", second)
            self.assertIn("load_tools", self.model.calls[0]["system"])
            self.assertIn("公开分享与取消公开", self.model.calls[0]["system"], "没加载的能力也说明可以做")
            self.model.calls.clear()
            self.model.replies = [answer("好")]
            await self.send(user, conversation, "继续")
            self.assertIn("find_duplicates", self.offered()[0])
        self.run_async(run())

    def test_calling_an_unloaded_tool_runs_it_and_unknown_kits_are_explained(self):
        async def run():
            user, conversation = await self.ready()
            self.model.replies = [call("list_trash"), call("load_tools", kits=["nothing"]), answer("空的")]
            await self.send(user, conversation, "看看")
            tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual([m["status"] for m in tools], ["ok", "error"], "有权使用的工具即使没带上定义也照常执行")
            self.assertIn("list_trash", self.offered()[1])
        self.run_async(run())

    def test_disabled_tools_cannot_be_loaded_and_setting_restores_everything(self):
        async def run():
            admin, _, _ = await self.setup_assistant()
            await self.req("POST", "/api/admin/v1/assistant/tools", {"propose_share": {"enabled": False}}, admin)
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user)
            self.model.replies = [call("load_tools", kits=["share"]), call("propose_share", path="/a"), answer("不能分享")]
            await self.send(user, conversation, "看看")
            self.assertNotIn("propose_share", self.offered()[1])
            self.assertEqual([m["status"] for m in await self.messages(user, conversation) if m["role"] == "tool"], ["ok", "error"])
            status, data = await self.req("POST", "/api/admin/v1/assistant/settings", {"on_demand_tools": 0}, admin)
            self.assertEqual((status, data["on_demand_tools"]), (200, 0))
            self.model.calls.clear()
            self.model.replies = [answer("好")]
            await self.send(user, await self.start_conversation(user), "你好")
            self.assertIn("find_duplicates", self.offered()[0])
            self.assertNotIn("load_tools", self.offered()[0])
        self.run_async(run())


if __name__ == "__main__":
    unittest.main()
