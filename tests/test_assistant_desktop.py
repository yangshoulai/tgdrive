"""桌面端的助手工具（docs/desktop-client-design.md §7.8）：客户端类型与能力、按能力提供工具、桌面工具的参数与结果过滤、完全访问下的自动执行。"""

import asyncio
from unittest.mock import AsyncMock

from tests.test_assistant import AssistantCase, answer, call
from tests.test_assistant_actions import ActionHelpers
from tgdrive.assistant import prompts
from tgdrive.assistant.knowledge import client_environment
from tgdrive.assistant.tools import TOOLS, for_client

DESKTOP = {"client": "desktop", "capabilities": ["local_store", "transfers", "local_open"]}
DESKTOP_ONLY = {"local_open", "local_reveal", "transfer_status", "transfer_control"}


class DesktopEnvironmentTests(AssistantCase):
    def test_client_and_capabilities_are_whitelisted(self):
        self.assertEqual(client_environment({"client": "desktop", "capabilities": ["transfers", "shell", 3, "local_store"]}),
                         {"client": "desktop", "capabilities": ["local_store", "transfers"]})
        self.assertEqual(client_environment({"client": "web", "capabilities": ["transfers"]}), {"client": "web"},
                         "网页端不能声明桌面能力")
        self.assertEqual(client_environment({"client": "electron", "capabilities": "transfers"}), {})

    def test_tools_follow_capabilities(self):
        self.assertFalse(DESKTOP_ONLY & set(for_client(TOOLS, {})), "网页端不提供桌面工具")
        self.assertFalse(DESKTOP_ONLY & set(for_client(TOOLS, {"client": "web", "capabilities": ["transfers"]})))
        tools = for_client(TOOLS, DESKTOP)
        self.assertLessEqual(DESKTOP_ONLY, set(tools))
        self.assertIn("subfolder", tools["ui_download"].parameters["properties"])
        self.assertNotIn("subfolder", TOOLS["ui_download"].parameters["properties"], "注册表里的定义不被修改")
        self.assertIn("始终保留", tools["ui_cache_files"].description)
        self.assertIn("transfers", tools["ui_navigate"].parameters["properties"]["view"]["enum"])
        partial = for_client(TOOLS, {"client": "desktop", "capabilities": ["local_store"]})
        self.assertNotIn("transfer_status", partial)
        self.assertIn("始终保留", partial["ui_cache_files"].description)
        self.assertNotIn("subfolder", partial["ui_download"].parameters["properties"])

    def test_prompt_describes_desktop_only_when_reported(self):
        base = dict(date="2026-12-08", timezone="Asia/Shanghai", scope_root="/", can_write=False, can_read_text=False, can_browser=True)
        web = prompts.system_prompt(**base, environment={"client": "web"})
        desktop = prompts.system_prompt(**base, environment=DESKTOP, desktop=sorted(DESKTOP_ONLY))
        self.assertIn("浏览器页面聊天", web)
        self.assertNotIn("transfer_status", web)
        self.assertIn("桌面应用聊天", desktop)
        self.assertIn("transfer_status", desktop)
        self.assertIn("始终保留", desktop)
        self.assertNotIn("本机缓存在用户当前使用的浏览器里", desktop)


class DesktopToolTests(ActionHelpers, AssistantCase):
    async def ready(self, files=(), location=""):
        admin, _, model = await self.setup_assistant()
        self.model_id = model["id"]
        for key in files:
            await self.put(key, key.encode())
        user = await self.client.login("user", "alice@example.com", "alice password")
        return admin, user, await self.start_conversation(user, location)

    async def client_call(self, user, conversation, text, result, **extra):
        """发出一条消息，等待第一次 client_call，回传 result，返回 (事件, 工具消息)。"""
        status, data = await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation}/messages",
                                      {"text": text, "environment": DESKTOP, **extra}, user)
        self.assertEqual(status, 201, data)
        state = self.service.runs[data["run_id"]]
        state.listeners += 1
        calls = []
        for _ in range(200):
            calls = [event for event in state.events if event["type"] == "client_call"]
            if calls:
                break
            await asyncio.sleep(0.01)
        event = calls[0]
        status, _ = await self.req("POST", f"/api/user/v1/assistant/runs/{data['run_id']}/client-results",
                                   {"call_id": event["call_id"], "result": result}, user)
        self.assertEqual(status, 204)
        await state.task
        return event, (await self.tool_results(user, conversation))[-1]

    def test_desktop_tools_reach_the_model_only_from_the_desktop(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt"])
            self.model.replies = [answer("好")]
            await self.send(user, conversation, "你好")
            self.assertFalse(DESKTOP_ONLY & set(self.model.calls[-1]["tools"]))
            self.model.replies = [answer("好")]
            await self.send(user, conversation, "你好", environment=DESKTOP)
            self.assertLessEqual(DESKTOP_ONLY, set(self.model.calls[-1]["tools"]))
            # 网页端即使点名调用桌面工具也不会执行。
            self.model.replies = [call("transfer_status"), answer("好")]
            await self.send(user, conversation, "看看传输")
            tool = (await self.tool_results(user, conversation))[-1]
            self.assertEqual(tool["status"], "error")
            self.assertIn("不存在", tool["result"]["error"])
        self.run_async(run())

    def test_download_card_and_full_access_auto_queue(self):
        async def run():
            admin, user, conversation = await self.ready(["Docs/a.txt", "Docs/sub/b.txt"])
            self.model.replies = [call("ui_download", paths=["/Docs/a.txt", "/Docs/sub/"], subfolder="资料/2026"),
                                  call("ui_download", paths=["/Docs/a.txt"], subfolder="../x"), answer("好")]
            await self.send(user, conversation, "下载", environment=DESKTOP)
            first, second = (await self.tool_results(user, conversation))[-2:]
            event = first["event"]
            self.assertEqual((event["action"], event["subfolder"]), ("download", "资料/2026"))
            self.assertEqual(event["items"][0]["path"], "Docs/a.txt")
            self.assertTrue(event["items"][0]["etag"])
            self.assertEqual(event["items"][1], {"path": "Docs/sub/", "folder": True})
            self.assertEqual(second["status"], "error", "子文件夹不能跳出下载位置")

            await self.req("POST", "/api/admin/v1/assistant/settings", {"full_access": True}, admin)
            await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation}/update", {"access_mode": "full"}, user)
            self.service._client_call = AsyncMock(return_value={"ok": 2, "skipped": 0, "note": "已加入传输队列"})
            self.model.replies = [call("ui_download", paths=["/Docs/a.txt", "/Docs/sub/"]), call("ui_copy", text="清单"), answer("好")]
            await self.send(user, conversation, "直接下载", environment=DESKTOP)
            download, copy = (await self.tool_results(user, conversation))[-2:]
            self.assertTrue(download["result"]["auto"])
            self.assertIsNone(download["event"])
            self.assertTrue(copy["result"]["auto"])
            self.assertEqual(copy["result"]["ok"], 1, "复制没有条目，按一项计数")
            self.assertEqual([entry.args[2] for entry in self.service._client_call.await_args_list], ["ui_download", "ui_copy"])
            # 网页端的下载仍然需要用户点击。
            self.service._client_call.reset_mock()
            self.model.replies = [call("ui_download", paths=["/Docs/a.txt"]), answer("好")]
            await self.send(user, conversation, "网页下载")
            tool = (await self.tool_results(user, conversation))[-1]
            self.assertEqual(tool["event"]["action"], "download")
            self.service._client_call.assert_not_awaited()
        self.run_async(run())

    def test_local_open_card(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt"])
            self.model.replies = [call("local_open", path="/Docs/a.txt"), call("local_open", path="/Docs/"),
                                  call("local_open", path="/.tgdrive/private/x.txt"), answer("好")]
            await self.send(user, conversation, "用本机应用打开", environment=DESKTOP)
            tools = (await self.tool_results(user, conversation))[-3:]
            self.assertEqual(tools[0]["event"]["action"], "local_open")
            self.assertEqual(tools[0]["event"]["path"], "Docs/a.txt")
            self.assertTrue(tools[0]["event"]["etag"])
            self.assertEqual([tool["status"] for tool in tools[1:]], ["error", "error"])
        self.run_async(run())

    def test_transfer_status_filters_tasks(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt"], location="Docs/")
            self.model.replies = [call("transfer_status", state="failed"), answer("好")]
            result = {"downloads": [
                {"id": "d1", "path": "Docs/a.txt", "status": "failed", "bytes": 3, "size": 10, "error": "网络中断", "saved_as": "a.txt"},
                {"id": "d2", "path": "Docs/b.txt", "status": "done", "bytes": 10, "size": 10},
                {"id": "d3", "path": "Other/c.txt", "status": "failed"},
                {"id": "../x", "path": "Docs/x.txt", "status": "failed"}],
                "uploads": [{"id": "u1", "path": ".tgdrive/private/p/", "status": "failed"},
                            {"id": "u2", "path": "Docs/new/", "status": "failed", "error": "空间已满"}],
                "store": {"downloading": 1, "queued": 2, "pending_bytes": 4096}}
            event, tool = await self.client_call(user, conversation, "哪些失败了", result)
            self.assertEqual((event["name"], event["args"]), ("transfer_status", {"kind": "all", "state": "failed"}))
            payload = tool["result"]
            self.assertEqual([(task["id"], task["kind"]) for task in payload["tasks"]], [("d1", "download"), ("u2", "upload")])
            self.assertEqual(payload["tasks"][0]["error"], "网络中断")
            self.assertEqual(payload["tasks"][0]["saved_as"], "a.txt")
            self.assertEqual(payload["hidden"], 3, "作用域外、私密空间与编号不正确的任务不交给模型")
            self.assertEqual(payload["keep_on_device"]["queued"], 2)
        self.run_async(run())

    def test_transfer_control_cancel_requires_full_access(self):
        async def run():
            admin, user, conversation = await self.ready()
            self.model.replies = [call("transfer_control", action="cancel", ids=["d1"]),
                                  call("transfer_control", action="retry", ids=["../d1"]), answer("好")]
            await self.send(user, conversation, "取消", environment=DESKTOP)
            cancel, invalid = (await self.tool_results(user, conversation))[-2:]
            self.assertIn("审批模式", cancel["result"]["error"])
            self.assertEqual(invalid["status"], "error")
            self.model.replies = [call("transfer_control", action="retry", ids=["d1", "d1"]), answer("好")]
            event, tool = await self.client_call(user, conversation, "重试", {"ok": 1, "missing": 5})
            self.assertEqual(event["args"], {"action": "retry", "ids": ["d1"]})
            self.assertEqual((tool["result"]["ok"], tool["result"].get("missing")), (1, None), "回传的数量不超过发出的编号数")
            await self.req("POST", "/api/admin/v1/assistant/settings", {"full_access": True}, admin)
            await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation}/update", {"access_mode": "full"}, user)
            self.model.replies = [call("transfer_control", action="cancel", ids=["d1"]), answer("好")]
            event, tool = await self.client_call(user, conversation, "取消", {"ok": 1})
            self.assertEqual(event["args"]["action"], "cancel")
            self.assertEqual(tool["status"], "ok")
        self.run_async(run())

    def test_cache_status_uses_local_states_on_desktop(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt", "Docs/b.txt"], location="Docs/")
            self.model.replies = [call("ui_cache_status", paths=["/Docs/"]), answer("好")]
            result = {"available": True, "client": "desktop",
                      "device": {"normal_bytes": 10, "normal_limit_bytes": 100, "pinned_bytes": 5, "free_bytes": 1000},
                      "items": [{"path": "Docs/a.txt", "state": "pinned", "percent": 50}, {"path": "Docs/b.txt", "state": "manual"}]}
            _, tool = await self.client_call(user, conversation, "本机有吗", result)
            payload = tool["result"]
            self.assertEqual([(item["state"], item.get("percent")) for item in payload["items"]], [("pinned", 50), ("cloud", None)])
            self.assertEqual(payload["device"]["pinned_bytes"], 5)
            self.assertIn("本机存储", tool["summary"])
        self.run_async(run())
