"""工具按需加载（docs/assistant-design.md §60）：常用工具常驻，其余按用户的话提前准备或由模型加载。"""
import json
import unittest

from tests.eval import toolkit_report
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
        # 文件夹的名字不代表要做的事；同一句话里真正说了要做什么时照常准备。
        self.assertEqual(toolkits.guess(["/下载/ 里一共有多少个文件？", "把 /相册导入/ 里的截图挪到 /相册导入/截图/", "看看/音乐收藏/2024/里面"]), set())
        self.assertEqual(toolkits.guess(["把 /下载/ 打包成 zip"]), {"archive"})
        self.assertIn("computer", toolkits.guess(["把 /照片/ 下载到电脑"]))
        self.assertIn("download", toolkits.guess(["https://example.com/a/b/"]))
        self.assertEqual(toolkits.guess(["每组只留修改时间最新的，其余放进回收站"]), set())
        self.assertIn("cleanup", toolkits.guess(["回收站里有什么"]))
        self.assertEqual(toolkits.guess(["继续"], {"find_duplicates", "list_folder"}), {"cleanup"}, "对话里用过的组继续带上")


class EvaluationTests(unittest.TestCase):
    """评测用例的真实问法都要能提前准备好工具；改提示词、工具或 KITS 后不用跑真实模型就能发现猜漏。"""
    INDIRECT = {"t-indirect"}  # 故意说得很绕，用来测模型自己加载

    def test_offline_report_prepares_every_direct_request_and_stays_small(self):
        cases = json.loads(toolkit_report.CASES.read_text())
        for terminal in ("web", "desktop", "telegram"):
            with self.subTest(terminal=terminal):
                turns = toolkit_report.simulate(cases, terminal)
                self.assertEqual({turn.case for turn in turns if turn.missed}, self.INDIRECT)
                result = toolkit_report.summarize(turns)
                self.assertGreaterEqual(result["needing"], 20)
                self.assertLess(result["tools_offered"], result["tools_all"] * 0.6)
                self.assertGreater(result["net_saved"], 0)
                self.assertLess(result["unused_kits"], 0.8, "提前准备了太多用不到的工具")

    def test_cases_only_name_existing_tools(self):
        for case in json.loads(toolkit_report.CASES.read_text()):
            for turn in case.get("turns") or [case]:
                with self.subTest(case=case["id"]):
                    names = {*turn.get("tools_any", []), *turn.get("tools_all", []), *turn.get("tools_none", [])}
                    self.assertLessEqual(names, set(TOOLS))
                    self.assertIn(turn.get("kit", "share"), toolkits.KITS)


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
