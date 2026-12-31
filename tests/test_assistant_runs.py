import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import unquote

from tests import test_assistant_private as private_tests
from tests.assistant_support import ActionHelpers, AssistantCase, answer, call
from tgdrive.app import create_app
from tgdrive.assistant import prompts, providers, tool_args
from tgdrive.assistant.config import result_bytes
from tgdrive.assistant.memory import MAX_CHARS
from tgdrive.assistant.providers import ProviderError, Reply, ToolCall
from tgdrive.assistant.search import SearchError
from tgdrive.assistant.tools import TOOLS, ToolContext, ToolError
from tgdrive.offline.http import TransientError

# ---- 助手批量调度回归：并发容量、真实执行计数、停止边界与整轮时限 ----

def folder_calls(count):
    return [ToolCall(f"folder_{i}", "list_folder", json.dumps({"path": f"/相册{i:02d}/"}, ensure_ascii=False))
            for i in range(count)]


class AssistantLoopTests(AssistantCase):
    async def prepare(self, limits):
        admin, _, _ = await self.setup_assistant()
        status, result = await self.req("POST", "/api/admin/v1/assistant/limits", limits, admin)
        self.assertEqual(status, 200, result)
        user = await self.client.login("user", "alice@example.com", "alice password")
        return admin, user

    def test_tool_concurrency_above_previous_cap_is_honored(self):
        async def run():
            _, user = await self.prepare({"parallel_calls": 64})
            conversation = await self.start_conversation(user)
            self.model.replies = [Reply(tool_calls=folder_calls(80)), answer("全部处理完成")]
            execute = self.service._execute
            active = peak = 0

            async def tracked(*args):
                nonlocal active, peak
                active += 1
                peak = max(peak, active)
                try:
                    await asyncio.sleep(0.01)
                    return await execute(*args)
                finally:
                    active -= 1

            with mock.patch.object(self.service, "_execute", side_effect=tracked):
                status, result = await self.send(user, conversation, "读取所有相册")
            self.assertEqual(status, 201, result)
            self.assertEqual(peak, 64)
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "completed")
            tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual(len(tools), 80)
            self.assertTrue(all(m["status"] == "ok" for m in tools))
        self.run_async(run())

    def test_large_reply_runs_all_calls_with_bounded_concurrency(self):
        async def run():
            _, user = await self.prepare({"parallel_calls": 8, "repeat_threshold": 10, "error_threshold": 5})
            conversation = await self.start_conversation(user)
            calls = folder_calls(23)
            self.model.replies = [Reply(tool_calls=calls), answer("已处理全部相册。")]
            execute = self.service._execute
            active = peak = 0
            started = []

            async def tracked(state, tool_call, *args):
                nonlocal active, peak
                active += 1
                peak = max(peak, active)
                started.append(tool_call.id)
                try:
                    await asyncio.sleep(0)
                    return await execute(state, tool_call, *args)
                finally:
                    active -= 1

            with mock.patch.object(self.service, "_execute", side_effect=tracked):
                _, result = await self.send(user, conversation, "批量处理相册")
            self.assertEqual(started, [c.id for c in calls])
            self.assertEqual((peak, active), (8, 0))
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "completed")
            tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual([m["status"] for m in tools], ["ok"] * 23)
            returned = [m["tool_call_id"] for m in self.model.calls[1]["messages"] if m["role"] == "tool"]
            self.assertEqual(returned, [c.id for c in calls], "下一次模型调用必须拿到全部调用的结果")
            self.assertIn("最多同时执行 8 个", self.model.calls[0]["messages"][-1]["content"])
        self.run_async(run())

    def test_total_budget_skips_remaining_calls_without_false_loop_or_errors(self):
        async def run():
            _, user = await self.prepare({"max_tool_calls": 3, "parallel_calls": 2,
                                          "repeat_threshold": 2, "error_threshold": 1})
            conversation = await self.start_conversation(user)
            calls = folder_calls(18)
            self.model.replies = [Reply(tool_calls=calls), answer("已到工具总次数上限。")]
            _, result = await self.send(user, conversation, "批量处理相册")
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "limit")
            tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual([m["status"] for m in tools], ["ok"] * 3 + ["limited"] * 15)
            self.assertEqual([m["arguments"] for m in tools], [json.loads(c.arguments) for c in calls])
            self.assertEqual(self.model.calls[1]["tools"], [], "触达总数后只允许模型总结")
            self.assertEqual(len([m for m in self.model.calls[1]["messages"] if m["role"] == "tool"]), 18)
            row = self.app.metadata.db.execute("SELECT tool_calls FROM assistant_runs WHERE id=?", (result["run_id"],)).fetchone()
            self.assertEqual(row["tool_calls"], 3, "排队但未执行的调用不占工具次数")
        self.run_async(run())

    def test_stop_conditions_do_not_start_later_batches(self):
        async def run():
            admin, user = await self.prepare({})
            duplicate = [ToolCall("dup_1", "list_folder", '{"path":"/","limit":10}'),
                         ToolCall("dup_2", "list_folder", '{"limit":10,"path":"/"}'),
                         ToolCall("dup_3", "list_folder", '{"path":"/", "limit":10}')]
            cases = [
                ("loop", {"parallel_calls": 1, "repeat_threshold": 2, "error_threshold": 8}, duplicate, 3),
                ("waiting_user", {"parallel_calls": 1, "error_threshold": 8},
                 call("ask_user", question="保存到哪里？", options=["相册", "下载"]).tool_calls, 1),
            ]
            for reason, limits, initial, count in cases:
                with self.subTest(reason=reason):
                    await self.req("POST", "/api/admin/v1/assistant/limits", limits, admin)
                    conversation = await self.start_conversation(user)
                    self.model.replies = [Reply(tool_calls=initial + folder_calls(3))]
                    _, result = await self.send(user, conversation, "处理相册")
                    # 第一次发现重复只提醒（§38），模型随后正常回复；同一段再次重复才以 loop 停止（见 test_assistant_longtask）。
                    expected = "completed" if reason == "loop" else reason
                    self.assertEqual(self.service.runs[result["run_id"]].stop_reason, expected)
                    if reason == "loop":
                        events = [m for m in await self.messages(user, conversation) if m["role"] == "event"]
                        self.assertIn("repeat_check", [m.get("type") for m in events])
                    tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
                    self.assertEqual(len(tools), count + 3)
                    self.assertEqual([m["status"] for m in tools[count:]], ["cancelled"] * 3)
                    self.assertTrue(all("未执行" in m["summary"] for m in tools[count:]))
        self.run_async(run())

    def test_parallel_failures_count_as_one_round_and_warn_before_stopping(self):
        async def run():
            _, user = await self.prepare({"parallel_calls": 8, "error_threshold": 4})
            missing = lambda tag: Reply(tool_calls=[ToolCall(f"{tag}_{i}", "read_text_file", json.dumps({"path": f"/{tag}{i}.txt"})) for i in range(8)])
            conversation = await self.start_conversation(user)
            self.model.replies = [missing("a"), Reply(tool_calls=folder_calls(1)), answer("改用列目录完成。")]
            _, result = await self.send(user, conversation, "读取报告")
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "completed", "一批并行读取全部失败只算一轮")
            conversation = await self.start_conversation(user)
            self.model.replies = [missing(tag) for tag in "bcdefg"]
            _, result = await self.send(user, conversation, "读取报告")
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "errors")
            messages = await self.messages(user, conversation)
            self.assertEqual(len([m for m in messages if m["role"] == "tool"]), 32, "连续 4 轮全部失败才停止")
            self.assertEqual([m.get("type") for m in messages if m["role"] == "event"], ["error_check", "error"])
        self.run_async(run())

    def test_unavailable_calls_with_different_arguments_are_not_repeats(self):
        async def run():
            _, user = await self.prepare({"parallel_calls": 1, "repeat_threshold": 2, "error_threshold": 50})
            conversation = await self.start_conversation(user)
            calls = [ToolCall(str(i), "unavailable_tool", json.dumps({"url": f"https://example.invalid/{i}"})) for i in range(4)]
            self.model.replies = [Reply(tool_calls=calls), answer("工具不可用。")]
            _, result = await self.send(user, conversation, "处理相册")
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "completed")
            tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual([m["status"] for m in tools], ["error"] * 4)
        self.run_async(run())

    def test_token_budget_is_checked_between_batches(self):
        async def run():
            _, user = await self.prepare({"parallel_calls": 1, "run_tokens": 4000})
            conversation = await self.start_conversation(user)
            self.model.replies = [Reply(tool_calls=folder_calls(3)), answer("已达到处理预算。")]
            execute = self.service._execute

            async def spend(state, *args):
                result = await execute(state, *args)
                state.input_tokens += 4000
                state.budget_tokens += 4000
                return result

            with mock.patch.object(self.service, "_execute", side_effect=spend):
                _, result = await self.send(user, conversation, "处理相册")
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "limit")
            tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual([m["status"] for m in tools], ["ok", "limited", "limited"])
            self.assertIn("token 预算", tools[1]["summary"])
            self.assertEqual(self.model.calls[1]["tools"], [])
        self.run_async(run())

    def test_zero_token_budget_allows_tools_followup_and_title(self):
        async def run():
            _, user = await self.prepare({"parallel_calls": 1, "run_tokens": 0})
            conversation = await self.start_conversation(user)
            self.model.replies = [Reply(tool_calls=folder_calls(3)), answer("所有任务完成"), answer("对话标题")]
            execute = self.service._execute

            async def spend(state, *args):
                result = await execute(state, *args)
                state.input_tokens += 110_000_000
                return result

            with mock.patch.object(self.service, "_execute", side_effect=spend):
                status, result = await self.send(user, conversation, "处理相册")
            self.assertEqual(status, 201, result)
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "completed")
            tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual([m["status"] for m in tools], ["ok"] * 3)
            _, detail = await self.req("GET", f"/api/user/v1/assistant/conversations/{conversation}", headers=user)
            self.assertEqual(detail["conversation"]["title"], "对话标题")
        self.run_async(run())

    def test_run_timeout_cancels_pending_tools_and_keeps_completed_results(self):
        async def run():
            _, user = await self.prepare({"parallel_calls": 2})
            conversation = await self.start_conversation(user)
            self.model.replies = [Reply(tool_calls=folder_calls(3)), answer("已到运行时间上限。")]
            handler = TOOLS["list_folder"].handler
            cancelled = asyncio.Event()
            started = []

            async def slow(context, arguments):
                started.append(arguments["path"])
                if arguments["path"] == "/相册01/":
                    try:
                        await asyncio.Event().wait()
                    finally:
                        cancelled.set()
                return await handler(context, arguments)

            limits = {**self.service.config.limits(), "run_seconds": 0.1}
            with mock.patch.object(self.service.config, "limits", return_value=limits), \
                    mock.patch.object(TOOLS["list_folder"], "handler", side_effect=slow):
                _, result = await self.send(user, conversation, "处理相册")
            self.assertTrue(cancelled.is_set(), "超时后必须等待进行中的工具完成取消")
            self.assertEqual(started, ["/相册00/", "/相册01/"])
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "limit")
            tools = [m for m in await self.messages(user, conversation) if m["role"] == "tool"]
            self.assertEqual([m["status"] for m in tools], ["ok", "limited", "limited"])
            self.assertIn("已取消", tools[1]["summary"])
            self.assertIn("未执行", tools[2]["summary"])
            self.assertEqual(self.model.calls[1]["tools"], [])
        self.run_async(run())

    def test_stopping_run_cancels_all_active_tools(self):
        async def run():
            _, user = await self.prepare({"parallel_calls": 2})
            conversation = await self.start_conversation(user)
            self.model.replies = [Reply(tool_calls=folder_calls(3))]
            ready = asyncio.Event()
            started, cancelled = [], []

            async def slow(context, arguments):
                started.append(arguments["path"])
                if len(started) == 2:
                    ready.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.append(arguments["path"])

            with mock.patch.object(TOOLS["list_folder"], "handler", side_effect=slow):
                status, result = await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation}/messages",
                                                {"text": "处理相册"}, user)
                self.assertEqual(status, 201, result)
                await asyncio.wait_for(ready.wait(), 2)
                status, _ = await self.req("POST", f"/api/user/v1/assistant/runs/{result['run_id']}/stop", {}, user)
                self.assertEqual(status, 204)
                await self.service.runs[result["run_id"]].task
            self.assertEqual(self.service.runs[result["run_id"]].stop_reason, "stopped")
            self.assertEqual(started, ["/相册00/", "/相册01/"])
            self.assertCountEqual(cancelled, started, "用户停止后不能留下仍在执行的工具任务")
        self.run_async(run())


# ---- 执行过程的回归：运行中补充消息、执行进度事件、参数整理与只读工具的偶发故障重试（docs/assistant-design.md §47） ----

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


# ---- 文件助手上下文压缩加固（docs/assistant-design.md §23） ----

TEXT = "word " * 6000  # 约 3 万字符，估算约 1.5 万 token


def overflow(messages, tools):
    raise ProviderError("对话内容超出模型的上下文长度", status=400, code="context_overflow")


class ContextTests(AssistantCase):
    async def prepare(self, window: int, *, result_bytes: int = 65536):
        admin, _, model = await self.setup_assistant()
        status, data = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"context_window": window}, admin)
        self.assertEqual(status, 200, data)
        status, data = await self.req("POST", "/api/admin/v1/assistant/limits", {"tool_result_bytes": result_bytes}, admin)
        self.assertEqual(status, 200, data)
        user = await self.client.login("user", "alice@example.com", "alice password")
        for name in ("a", "b", "c"):
            await self.put(f"文档/{name}.txt", TEXT.encode())
        await self.put("文档/short.txt", b"short text")
        return user, await self.start_conversation(user)

    @staticmethod
    def tool_contents(record):
        return [m["content"] for m in record["messages"] if m["role"] == "tool"]

    def test_old_tool_results_are_slimmed_after_two_turns(self):
        async def scenario():
            user, conversation = await self.prepare(200000, result_bytes=12288)
            self.model.replies = [call("read_text_file", path="/文档/short.txt"), answer("读完了")]
            await self.send(user, conversation, "读一下 short.txt")
            self.model.replies = [answer("第二轮")]
            await self.send(user, conversation, "第二个问题")
            self.assertIn("short text", self.tool_contents([r for r in self.model.calls if r["tools"]][-1])[0], "上一轮的工具结果保持原文")
            self.model.replies = [answer("第三轮")]
            await self.send(user, conversation, "第三个问题")
            content = self.tool_contents([r for r in self.model.calls if r["tools"]][-1])[0]
            self.assertTrue(content.startswith("[原始结果已省略") and "] read_text_file 成功" in content, content)
            self.assertNotIn("short text", content)
            for record in self.model.calls:
                for message in record["messages"]:
                    self.assertFalse(any(key.startswith("_") for key in message), "内部字段不发给模型")
            # 留痕不变，界面仍能看到完整结果。
            tool = next(m for m in await self.messages(user, conversation) if m["role"] == "tool")
            self.assertIn("short text", json.dumps(tool["result"], ensure_ascii=False))
        self.run_async(scenario())

    # 下面两个用例验证超大结果时的兜底，关闭按窗口收紧；窗口按带上全部工具时约 2.4 万 token 的固定开销（系统提示与工具定义）设置：三个结果超过 85%。
    @mock.patch("tgdrive.assistant.service.result_bytes", lambda setting, window, calls=1: setting)
    def test_single_run_shrinks_older_results_of_this_run(self):
        async def no_compact(*args, **kwargs):
            return False  # 只验证本轮兜底：模型摘要不可用时，较早的结果换成摘要行

        async def scenario():
            self.service._compact = no_compact
            user, conversation = await self.prepare(78000)
            self.service.config.write_raw("on_demand_tools", 0)
            self.model.replies = [call("read_text_file", path="/文档/a.txt"), call("read_text_file", path="/文档/b.txt"),
                                  call("read_text_file", path="/文档/c.txt"), answer("三个文件都读完了")]
            status, data = await self.send(user, conversation, "依次读三个文件")
            self.assertEqual(status, 201, data)
            final = self.tool_contents([record for record in self.model.calls if record["tools"]][-1])  # 最后一次是生成标题
            self.assertEqual(len(final), 3)
            self.assertTrue(final[0].startswith("[原始结果已省略"), "最早的结果换成摘要行")
            self.assertIn("word word", final[-1], "最近一批保持原文")
            self.assertEqual(self.service.runs[data["run_id"]].stop_reason, "completed")
        self.run_async(scenario())

    def test_result_bytes_follow_window_and_batch(self):
        self.assertEqual(result_bytes(4 * 1024 * 1024, 1_000_000), 300_000, "1M 窗口：单个结果最多约占 15%")
        self.assertEqual(result_bytes(4 * 1024 * 1024, 1_000_000, 8), 100_000, "并行 8 个：整批合计最多约占 40%")
        self.assertEqual(result_bytes(65536, 1_000_000), 65536, "管理员设置更小时以设置为准")
        self.assertEqual(result_bytes(4 * 1024 * 1024, None), 9600, "未知窗口按 32k 计算")
        self.assertEqual(result_bytes(4 * 1024 * 1024, 1000, 8), 2048, "不低于设置的下限")

    def test_tool_result_is_capped_by_model_window(self):
        async def scenario():
            user, conversation = await self.prepare(60000)
            self.model.replies = [call("read_text_file", path="/文档/a.txt"), answer("读完了")]
            status, data = await self.send(user, conversation, "读 a.txt")
            self.assertEqual(status, 201, data)
            content = self.tool_contents(self.model.calls[1])[0]
            self.assertLessEqual(len(content.encode()), 18000 + 512, "60k 窗口下单个结果约 18 KB")
            self.assertEqual(self.service.runs[data["run_id"]].stop_reason, "completed", "结果按窗口收紧后不会撑满上下文")
        self.run_async(scenario())

    @mock.patch("tgdrive.assistant.service.result_bytes", lambda setting, window, calls=1: setting)
    def test_context_full_stops_without_calling_channel(self):
        async def scenario():
            user, conversation = await self.prepare(32000)
            self.model.replies = [call("read_text_file", path="/文档/a.txt"), answer("不应该被调用")]
            status, data = await self.send(user, conversation, "读 a.txt")
            self.assertEqual(status, 201, data)
            self.assertEqual(len(self.model.calls), 1, "放不下时不再请求渠道")
            self.assertEqual(self.service.runs[data["run_id"]].stop_reason, "context")
            events = [m for m in await self.messages(user, conversation) if m["role"] == "event"]
            self.assertIn("模型上下文上限", events[-1]["text"])
            _, detail = await self.req("GET", f"/api/user/v1/assistant/conversations/{conversation}", headers=user)
            self.assertGreater(detail["context"]["used"] / detail["context"]["window"], 0.85,
                               "停止时应显示本次请求的占用，而不是上一轮的低百分比")
            contexts = [e for e in self.service.runs[data["run_id"]].events if e["type"] == "context"]
            self.assertEqual(contexts[-1]["used"], detail["context"]["used"])
        self.run_async(scenario())

    def test_desktop_index_fits_small_window_without_bypassing_initial_limit(self):
        from tgdrive.assistant.knowledge import CAPABILITIES

        async def scenario():
            user, conversation = await self.prepare(32000)
            self.model.replies = [answer("好")]
            environment = {"client": "desktop", "capabilities": list(CAPABILITIES)}
            _, data = await self.send(user, conversation, "搜索本机内容", environment=environment)
            self.assertEqual(self.service.runs[data["run_id"]].stop_reason, "completed")
            self.assertIn("local_search", self.model.calls[0]["tools"])
            with mock.patch.object(self.service, "_estimate", return_value=40000):
                before = len([r for r in self.model.calls if r["tools"]])
                _, data = await self.send(user, conversation, "继续搜索", environment=environment)
                self.assertEqual(self.service.runs[data["run_id"]].stop_reason, "context")
                self.assertEqual(len([r for r in self.model.calls if r["tools"]]), before)
        self.run_async(scenario())

    def test_channel_overflow_compacts_and_retries_once(self):
        async def scenario():
            user, conversation = await self.prepare(200000)
            for index in range(3):
                self.model.replies = [answer(f"第 {index} 轮回答")]
                await self.send(user, conversation, f"第 {index} 个问题")
            self.model.replies = [overflow, Reply(text="摘要：用户问了三个问题"), answer("重试成功")]
            status, data = await self.send(user, conversation, "最新的问题")
            self.assertEqual(status, 201, data)
            messages = await self.messages(user, conversation)
            self.assertEqual(len([m for m in messages if m.get("type") == "summary"]), 1, "强制压缩")
            self.assertEqual(messages[-1]["text"], "重试成功")
            self.assertIn("摘要：用户问了三个问题", json.dumps(self.model.calls[-1]["messages"], ensure_ascii=False))
            _, detail = await self.req("GET", f"/api/user/v1/assistant/conversations/{conversation}", headers=user)
            self.assertEqual(detail["context"]["window"], 200000)
            self.assertGreater(detail["context"]["used"], 0)
            # 第二次仍超长：结束本轮并提示新建对话，不当作渠道故障。
            self.model.replies = [overflow, Reply(text="滚动摘要：继续最新请求"), overflow]
            status, data = await self.send(user, conversation, "再问一次")
            self.assertEqual(self.service.runs[data["run_id"]].stop_reason, "context")
            last = [m for m in await self.messages(user, conversation) if m["role"] == "event"][-1]
            self.assertIn("模型服务报告", last["text"])
            self.assertIn("检查模型的上下文配置", last["text"])
        self.run_async(scenario())

    def test_measure_uses_actual_usage_and_ignores_implausible_values(self):
        measure = self.service._measure
        self.assertEqual(measure({"model_id": 1, "input_tokens": 9000, "prompt_estimate": 8000}, 1, 8500), 9500)
        self.assertEqual(measure({"model_id": 1, "input_tokens": 50, "prompt_estimate": 8000}, 1, 8500), 8500, "用量明显不可信")
        self.assertEqual(measure({"model_id": 2, "input_tokens": 9000, "prompt_estimate": 8000}, 1, 8500), 8500, "换了模型")
        self.assertEqual(measure({}, 1, 8500), 8500)


class OverflowDetectionTests(unittest.TestCase):
    def test_status_errors(self):
        openai = json.dumps({"error": {"message": "This model's maximum context length is 8192 tokens.", "code": "context_length_exceeded"}})
        anthropic = json.dumps({"type": "error", "error": {"type": "invalid_request_error", "message": "prompt is too long: 210000 tokens > 200000"}})
        self.assertEqual(providers._status_error(400, openai.encode()).code, "context_overflow")
        self.assertEqual(providers._status_error(400, anthropic.encode()).code, "context_overflow")
        self.assertEqual(providers._status_error(400, b'{"error": {"message": "invalid tool schema"}}').code, "upstream_error")
        self.assertEqual(providers._status_error(429, openai.encode()).code, "rate_limited", "限流不按超长处理")


# ---- 文件助手的网络搜索（assistant/search.py）与跨对话偏好记忆（assistant/memory.py、recall_tools.py） ----

class RecallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.service = self.app.assistant

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def context(self, **extra):
        return ToolContext(self.alice.id, self.alice.bucket_id, "", self.app.objects, None, "files", "", {"searches_per_run": 2}, {},
                           memory=self.service.memory, redact=self.service.guard.redact, **extra)

    def test_search_providers_and_key_masking(self):
        search = self.service.search
        self.assertFalse(search.configured())
        self.assertNotIn("web_search", self.service._user_tools(self.alice.id), "未配置时不提供搜索工具")
        with self.assertRaises(ValueError):
            search.configure({"provider": "brave"})
        seen = []
        def opener(request, timeout):
            seen.append((request.full_url, dict(request.header_items()), request.data))
            if "brave" in request.full_url:
                return 200, json.dumps({"web": {"results": [{"title": "A", "url": "https://a.example/", "description": "摘要"},
                                                            {"title": "坏链接", "url": "javascript:alert(1)"}]}}).encode()
            if "tavily" in request.full_url:
                return 200, json.dumps({"results": [{"title": "T", "url": "https://t.example/", "content": "内容"}]}).encode()
            return 200, json.dumps({"results": [{"title": "S", "url": "https://s.example/", "content": "c"}]}).encode()
        search._opener = opener
        described = search.configure({"provider": "brave", "api_key": "BSA-secret-key-123"})
        self.assertTrue(described["configured"])
        self.assertNotIn("secret-key", json.dumps(described))
        stored = self.app.metadata.db.execute("SELECT value FROM settings WHERE key='assistant.search'").fetchone()["value"]
        self.assertNotIn("BSA-secret", stored, "API Key 加密保存")
        results = asyncio.run(search.search("天气", 5))
        self.assertEqual(results, [{"title": "A", "url": "https://a.example/", "snippet": "摘要"}])
        self.assertEqual(seen[-1][1].get("X-subscription-token"), "BSA-secret-key-123")
        search.configure({"provider": "tavily", "api_key": "tvly-abc"})
        self.assertEqual(asyncio.run(search.search("x", 3))[0]["url"], "https://t.example/")
        self.assertEqual(json.loads(seen[-1][2])["max_results"], 3)
        with self.assertRaises(ValueError):
            search.configure({"provider": "searxng", "url": "ftp://bad"})
        search.configure({"provider": "searxng", "url": "http://10.0.0.5:8888/"})
        self.assertTrue(seen and asyncio.run(search.search("x", 3))[0]["url"] == "https://s.example/")
        self.assertTrue(seen[-1][0].startswith("http://10.0.0.5:8888/search?"), "自建实例可以在内网")
        self.assertIn("web_search", self.service._user_tools(self.alice.id))
        search._opener = lambda request, timeout: (401, b"")
        with self.assertRaises(SearchError):
            asyncio.run(search.search("x", 3))
        search.configure({"provider": ""})
        self.assertFalse(search.configured())

    def test_web_search_tool_limits_and_taints(self):
        marks = []
        async def fake(query, count, language):
            return [{"title": query, "url": "https://x.example/", "snippet": ""}]
        ctx = self.context(search=fake, taint=marks.append)
        handler = TOOLS["web_search"].handler
        output = asyncio.run(handler(ctx, {"query": "Tessera"}))
        self.assertEqual(output.result["results"][0]["title"], "Tessera")
        self.assertEqual(marks, ["网络搜索结果"])
        asyncio.run(handler(ctx, {"query": "again"}))
        with self.assertRaises(ToolError):
            asyncio.run(handler(ctx, {"query": "third"}))
        with self.assertRaises(ToolError):
            asyncio.run(handler(self.context(), {"query": "未配置"}))

    def test_memories_are_encrypted_limited_and_reach_prompt(self):
        remember = TOOLS["remember_preference"].handler
        out = asyncio.run(remember(self.context(), {"text": "照片按 年-月 建文件夹整理"}))
        ident = out.result["id"]
        body = self.app.metadata.db.execute("SELECT body FROM assistant_memories WHERE id=?", (ident,)).fetchone()["body"]
        self.assertNotIn("照片".encode(), bytes(body), "偏好密文保存")
        # 重复记同一条不新增；过长、私密对话中写入都拒绝。
        asyncio.run(remember(self.context(), {"text": "照片按 年-月 建文件夹整理"}))
        self.assertEqual(len(self.service.memory.list(self.alice.id)), 1)
        with self.assertRaises(ToolError):
            asyncio.run(remember(self.context(), {"text": "长" * (MAX_CHARS + 1)}))
        with self.assertRaises(ToolError):
            asyncio.run(remember(self.context(base=".tgdrive/private/"), {"text": "私密里的偏好"}))
        listed = asyncio.run(TOOLS["list_preferences"].handler(self.context(), {})).result["preferences"]
        self.assertEqual(listed, [{"id": ident, "text": "照片按 年-月 建文件夹整理"}])
        text = prompts.system_prompt(date="2026-11-10", timezone="UTC", scope_root="/", can_write=True, can_read_text=True,
                                     can_remember=True, memories=self.service.memory.list(self.alice.id))
        self.assertIn(f"[{ident}] 照片按 年-月 建文件夹整理", text)
        asyncio.run(TOOLS["forget_preference"].handler(self.context(), {"id": ident}))
        self.assertEqual(self.service.memory.list(self.alice.id), [])
        # 账号删除后一并删除。
        self.service.memory.add(self.alice.id, "回复用英文")
        self.app.metadata.db.execute("PRAGMA foreign_keys=ON")
        with self.app.metadata.transaction() as db:
            db.execute("DELETE FROM users WHERE id=?", (self.alice.id,))
        self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM assistant_memories").fetchone()[0], 0)


# ---- 对话导出：只能导出自己的对话，内容是明文留痕；涉及私密的对话要求当前会话已解锁 ----

BASE = "/api/user/v1/assistant"


class ConversationExportTests(ActionHelpers, AssistantCase):
    enable_private = private_tests.PrivateAssistantTests.enable_private
    login = private_tests.PrivateAssistantTests.login
    unlock = private_tests.PrivateAssistantTests.unlock
    lock = private_tests.PrivateAssistantTests.lock
    ack_private = private_tests.PrivateAssistantTests.ack_private
    private_conversation = private_tests.PrivateAssistantTests.private_conversation

    async def export(self, user, conversation, fmt="markdown", tz="Asia/Shanghai"):
        status, headers, data = await self.client.request(
            "GET", f"{BASE}/conversations/{conversation}/export?format={fmt}&tz={tz}", b"", user)
        return status, headers, data

    def test_markdown_and_json_contain_plaintext(self):
        async def run():
            _, _, _ = await self.setup_assistant()
            user = await self.login()
            await self.put("相册/海边.jpg", b"jpg")
            conversation = await self.start_conversation(user)
            self.model.replies = [call("list_folder", path="/相册"), answer("相册里有一张**海边**的照片。")]
            status, data = await self.send(user, conversation, "看看相册里有什么")
            self.assertEqual(status, 201, data)

            status, headers, body = await self.export(user, conversation)
            self.assertEqual(status, 200, body)
            self.assertTrue(headers["content-type"].startswith("text/markdown"))
            self.assertEqual(headers["cache-control"], "no-store")
            self.assertIn("attachment;", headers["content-disposition"])
            self.assertTrue(unquote(headers["content-disposition"].split("UTF-8''", 1)[1]).endswith(".md"))
            text = body.decode()
            self.assertIn("## 用户", text)
            self.assertIn("看看相册里有什么", text)
            self.assertIn("相册里有一张**海边**的照片。", text)
            self.assertIn("### 工具：", text)
            self.assertIn("海边.jpg", text)
            self.assertNotIn("model_content", text)

            status, headers, body = await self.export(user, conversation, "json")
            self.assertEqual(status, 200, body)
            self.assertTrue(headers["content-type"].startswith("application/json"))
            data = json.loads(body)
            self.assertEqual(data["format"], "tessera.assistant.conversation")
            self.assertEqual(data["conversation"]["id"], conversation)
            self.assertTrue(data["conversation"]["created_at"].endswith("+08:00"))
            roles = [message["role"] for message in data["messages"]]
            self.assertIn("user", roles)
            self.assertIn("tool", roles)
            self.assertIn("assistant", roles)
            self.assertFalse(any("model_content" in message for message in data["messages"]))

            status, _, _ = await self.export(user, conversation, "pdf")
            self.assertEqual(status, 400)
            audit = self.app.metadata.db.execute(
                "SELECT target, detail FROM audit_log WHERE action='assistant.conversation.export'").fetchall()
            self.assertEqual(len(audit), 2)
            self.assertNotIn("海边", "".join(str(tuple(row)) for row in audit))
        self.run_async(run())

    def test_other_users_cannot_export(self):
        async def run():
            admin, _, _ = await self.setup_assistant()
            user = await self.login()
            conversation = await self.start_conversation(user)
            status, _, _ = await self.export(admin, conversation)
            self.assertEqual(status, 404)
        self.run_async(run())

    def test_private_conversation_requires_unlock(self):
        async def run():
            admin, _, model = await self.setup_assistant()
            await self.enable_private(admin, model)
            user = await self.unlock(await self.login())
            conversation = await self.private_conversation(user)
            self.model.replies = [answer("私密相册已整理。")]
            status, data = await self.send(user, conversation, "整理私密相册")
            self.assertEqual(status, 201, data)
            status, _, body = await self.export(user, conversation)
            self.assertEqual(status, 200, body)
            self.assertIn("私密相册已整理。", body.decode())
            self.assertIn("作用域：私密空间", body.decode())

            await self.lock(user)
            status, _, body = await self.export(user, conversation, "json")
            self.assertEqual(status, 423, body)
            self.assertIn(b"private_locked", body)
            self.assertNotIn("私密相册".encode(), body)
        self.run_async(run())
