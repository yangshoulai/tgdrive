"""执行过程的回归：运行中补充消息、执行进度事件、参数整理与只读工具的偶发故障重试（docs/assistant-design.md §47）。"""
import asyncio
import json
import unittest
from unittest import mock

from tests.test_assistant import AssistantCase, answer, call
from tgdrive.assistant import tool_args
from tgdrive.assistant.providers import Reply, ToolCall
from tgdrive.assistant.tools import TOOLS, ToolError
from tgdrive.offline.http import TransientError


class SteerTests(AssistantCase):
    async def prepare(self):
        await self.setup_assistant()
        user = await self.client.login("user", "alice@example.com", "alice password")
        return user, await self.start_conversation(user)

    def path(self, conversation):
        return f"/api/user/v1/assistant/conversations/{conversation}/messages"

    def gated(self, *replies):
        """第一次请求模型时停住，等测试放行，便于在运行中插入消息。"""
        entered, release = asyncio.Event(), asyncio.Event()
        script = self.model
        script.replies = list(replies)

        async def chat(*args, **kwargs):
            if not entered.is_set():
                entered.set()
                await release.wait()
            return await script(*args, **kwargs)
        self.service.chat = chat
        return entered, release

    def test_message_during_a_run_reaches_the_next_step(self):
        async def run():
            user, conversation = await self.prepare()
            entered, release = self.gated(call("list_folder", path="/"), answer("已按新要求处理。"))
            _, started = await self.req("POST", self.path(conversation), {"text": "整理照片"}, user)
            await entered.wait()
            status, busy = await self.req("POST", self.path(conversation), {"text": "另一条"}, user)
            self.assertEqual(status, 400, busy)
            status, queued = await self.req("POST", self.path(conversation), {"text": "只看 2025 年的", "steer": True}, user)
            self.assertEqual(status, 201, queued)
            self.assertEqual(queued["run_id"], started["run_id"])
            _, detail = await self.req("GET", self.path(conversation)[:-9], headers=user)
            self.assertEqual([item["text"] for item in detail["queued"]], ["只看 2025 年的"], "刷新页面后仍能看到排队的消息")
            release.set()
            await self.service.runs[started["run_id"]].task
            second = self.model.calls[1]["messages"]
            roles = [m["role"] for m in second]
            self.assertEqual(roles[:4], ["user", "assistant", "tool", "user"], "补充消息排在工具结果之后")
            self.assertIn("只看 2025 年的", second[3]["content"])
            messages = await self.messages(user, conversation)
            self.assertEqual([(m["role"], m["run_id"]) for m in messages if m["role"] == "user"], [("user", started["run_id"])] * 2)
        self.run_async(run())

    def test_message_during_the_final_answer_continues_the_run(self):
        async def run():
            user, conversation = await self.prepare()
            entered, release = self.gated(answer("第一版。"), answer("第二版。"))
            _, started = await self.req("POST", self.path(conversation), {"text": "写个命名建议"}, user)
            await entered.wait()
            await self.req("POST", self.path(conversation), {"text": "用英文", "steer": True}, user)
            release.set()
            await self.service.runs[started["run_id"]].task
            messages = await self.messages(user, conversation)
            self.assertEqual([m["text"] for m in messages if m["role"] in ("user", "assistant")], ["写个命名建议", "第一版。", "用英文", "第二版。"])
        self.run_async(run())

    def test_queued_message_can_be_withdrawn_and_is_returned_when_stopped(self):
        async def run():
            user, conversation = await self.prepare()
            entered, release = self.gated(answer("好。"))
            _, started = await self.req("POST", self.path(conversation), {"text": "整理照片"}, user)
            await entered.wait()
            _, one = await self.req("POST", self.path(conversation), {"text": "撤回这条", "steer": True}, user)
            _, two = await self.req("POST", self.path(conversation), {"text": "没赶上", "steer": True}, user)
            unsteer = f"/api/user/v1/assistant/runs/{started['run_id']}/unsteer"
            self.assertEqual((await self.req("POST", unsteer, {"id": one["queued"]}, user))[0], 204)
            self.assertEqual((await self.req("POST", unsteer, {"id": one["queued"]}, user))[0], 400)
            state = self.service.runs[started["run_id"]]
            await self.req("POST", f"/api/user/v1/assistant/runs/{started['run_id']}/stop", {}, user)
            await asyncio.wait([state.task])
            finished = [e for e in state.events if e["type"] == "run_finished"]
            self.assertEqual(finished[0]["undelivered"], [two["queued"]])
            self.assertNotIn("没赶上", [m.get("text") for m in await self.messages(user, conversation)])
        self.run_async(run())

    def test_message_arriving_while_closing_starts_a_new_run(self):
        async def run():
            user, conversation = await self.prepare()
            self.model.replies = [answer("完成。"), answer("补充也完成。")]
            finish = self.service.trace.finish_run

            def late(run_id, **values):
                state = self.service.runs[run_id]
                if not state.inbox and len(self.model.calls) == 1:
                    state.inbox.append({"id": "late", "text": "最后一刻补充", "location": "/", "view": "files", "scope": None,
                                        "mentions": [], "attachments": []})
                return finish(run_id, **values)
            with mock.patch.object(self.service.trace, "finish_run", side_effect=late):
                _, first = await self.send(user, conversation, "整理照片")
                follow = [run for run in self.service.runs.values() if run.id != first["run_id"]]
                self.assertEqual(len(follow), 1)
                await follow[0].task
            texts = [m["text"] for m in await self.messages(user, conversation) if m["role"] in ("user", "assistant")]
            self.assertEqual(texts, ["整理照片", "完成。", "最后一刻补充", "补充也完成。"])
        self.run_async(run())

    def test_steer_without_a_running_task_is_a_normal_message(self):
        async def run():
            user, conversation = await self.prepare()
            self.model.replies = [answer("好。")]
            status, result = await self.send(user, conversation, "你好", steer=True)
            self.assertEqual(status, 201, result)
            self.assertIn("message_seq", result)
        self.run_async(run())

    def test_each_tool_reports_progress_as_soon_as_it_finishes(self):
        async def run():
            user, conversation = await self.prepare()
            self.model.replies = [Reply(tool_calls=[ToolCall("slow", "folder_tree", '{"path":"/"}'), ToolCall("fast", "list_folder", '{"path":"/照片/"}')]),
                                  answer("好。")]
            spec, handler = TOOLS["folder_tree"], TOOLS["folder_tree"].handler

            async def slow(ctx, args):
                await asyncio.sleep(0.1)
                return await handler(ctx, args)
            with mock.patch.object(spec, "handler", slow):
                _, result = await self.send(user, conversation, "看看目录")
            events = [e for e in self.service.runs[result["run_id"]].events]
            started = {e["call_id"]: e for e in events if e["type"] == "tool_started"}
            self.assertEqual(started["fast"]["target"], "/照片/")
            self.assertEqual(started["fast"]["timeout"], 60)
            order = [e.get("call_id") or e["message"]["call_id"] for e in events if e["type"] == "tool_finished"
                     or e["type"] == "message" and e["message"]["role"] == "tool"]
            self.assertEqual(order, ["fast", "slow", "slow", "fast"], "先完成的先通知，正文仍按调用顺序落库")
        self.run_async(run())

    def test_transient_failure_is_retried_only_for_read_tools(self):
        async def run():
            user, conversation = await self.prepare()
            for name, args, failure, attempts, status in (
                    ("list_folder", {"path": "/"}, ConnectionResetError(), 2, "ok"),
                    ("list_folder", {"path": "/"}, ValueError("参数不对"), 1, "error"),
                    ("propose_create_folders", {"paths": ["/新/"]}, ConnectionResetError(), 1, "error")):
                with self.subTest(name=name, failure=failure), mock.patch("tgdrive.assistant.service.TOOL_RETRY_WAIT", 0):
                    spec, handler, count = TOOLS[name], TOOLS[name].handler, []

                    async def flaky(ctx, values):
                        count.append(1)
                        if len(count) == 1:
                            raise failure
                        return await handler(ctx, values)
                    self.model.replies = [call(name, **args), answer("好。")]
                    with mock.patch.object(spec, "handler", flaky):
                        await self.send(user, conversation, "处理")
                    tool = [m for m in await self.messages(user, conversation) if m["role"] == "tool"][-1]
                    self.assertEqual((len(count), tool["status"]), (attempts, status))
            wrapped = ToolError("无法获取页面")
            wrapped.__cause__ = TransientError("连接中断")
            from tgdrive.assistant.service import _transient
            self.assertTrue(_transient(wrapped))
        self.run_async(run())

    def test_unknown_arguments_stop_writes_and_annotate_reads(self):
        async def run():
            user, conversation = await self.prepare()
            self.model.replies = [Reply(tool_calls=[
                ToolCall("w", "propose_trash", json.dumps({"match": {"path": "/"}, "filter": "*.tmp"})),
                ToolCall("r", "list_folder", json.dumps({"path": "/", "limits": 5, "cursor": None}))]), answer("好。")]
            await self.send(user, conversation, "清理")
            write, read = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual(write["status"], "error")
            self.assertIn("filter", write["summary"])
            self.assertEqual(read["status"], "ok")
            self.assertIn("是否想用 limit", read["result"]["ignored_arguments"])
        self.run_async(run())


class ArgumentTests(unittest.TestCase):
    def test_common_type_mistakes_are_corrected(self):
        schema = {"properties": {"limit": {"type": "integer"}, "deep": {"type": "boolean"}, "name": {"type": "string"},
                                 "paths": {"type": "array", "items": {"type": "string"}},
                                 "items": {"type": "array", "items": {"type": "object", "properties": {"n": {"type": "integer"}}}},
                                 "size": {"type": ["string", "integer"]}, "gone": {"type": "string"}}, "required": ["name"]}
        value, unknown = tool_args.normalize(schema, {"limit": "20", "deep": "true", "name": "123", "paths": "/a.txt",
                                                      "items": '[{"n":"2"}]', "size": "10", "gone": None, "other": 1})
        self.assertEqual(value, {"limit": 20, "deep": True, "name": "123", "paths": ["/a.txt"], "items": [{"n": 2}], "size": "10", "other": 1})
        self.assertEqual(unknown, ["other"])
        self.assertEqual(tool_args.normalize(schema, {"limit": "很多", "paths": '["/a","/b"]'})[0], {"limit": "很多", "paths": ["/a", "/b"]})

    def test_target_is_short(self):
        self.assertEqual(tool_args.target({"paths": ["/a", "/b"]}), "/a 等 2 项")
        self.assertEqual(len(tool_args.target({"query": "长" * 200})), 80)
        self.assertEqual(tool_args.target({"limit": 3}), "")
