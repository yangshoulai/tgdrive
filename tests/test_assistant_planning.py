import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from tests.assistant_support import HttpFixture, plan_step, real_trace, tool_call, tool_result
from tgdrive.assistant import prompts
from tgdrive.assistant.actions import Progress
from tgdrive.assistant.config import LIMITS
from tgdrive.assistant.http_tools import HttpGuard, http_request
from tgdrive.assistant.planning import Plan, display_plan
from tgdrive.assistant.providers import Reply, ToolCall
from tgdrive.assistant.service import AssistantService, RunState, _run_clock
from tgdrive.assistant.tools import TOOLS, ToolContext, ToolError, ToolOutput, ToolSpec, ask_user
from tgdrive.assistant.web_tools import collect_gallery
from tgdrive.offline.http import DownloadError

# ---- 计划状态与执行循环的定向回归；使用临时数据目录里的留痕与工具替身 ----

class PlanTests(unittest.TestCase):
    def test_completion_requires_actual_result_and_stable_ids(self):
        plan = Plan("run")
        first = plan.update({"items": [plan_step()]})
        with self.assertRaisesRegex(ValueError, "成功"):
            plan.update({"items": [plan_step("completed")]})
        plan.begin("c1", "search_files", "one")
        with self.assertRaisesRegex(ValueError, "进行中"):
            plan.update({"items": [plan_step("completed")]})
        plan.observe(tool_result())
        final = plan.update({"items": [plan_step("completed")]})
        self.assertEqual(final["id"], first["id"])
        self.assertEqual(final["status"], "completed")
        plan.begin("c2", "search_files", "one")
        self.assertEqual(plan.data["status"], "in_progress")
        with self.assertRaisesRegex(ValueError, "进行中"):
            plan.update({"items": [plan_step("completed")]})
        plan.observe(tool_result("c2"))
        plan.update({"items": [plan_step("completed")]})
        plan.update({"items": [plan_step("pending", content="重新核对并分类")]})
        self.assertEqual(plan.data["items"][0].get("evidence", []), [])
        with self.assertRaisesRegex(ValueError, "成功"):
            plan.update({"items": [plan_step("completed", content="重新核对并分类")]})

    def test_confirmation_and_partial_action_results_are_not_completion(self):
        plan = Plan()
        plan.update({"items": [plan_step()]})
        plan.begin("c1", "propose_move", "one")
        plan.observe(tool_result(event={"type": "action", "action_id": "a1"}))
        self.assertEqual(plan.data["status"], "waiting_user")
        with self.assertRaisesRegex(ValueError, "待确认"):
            plan.update({"items": [plan_step("completed")]})
        plan.reconcile([{"id": "a1", "status": "running"}])
        self.assertEqual(plan.data["status"], "in_progress")
        plan.reconcile([{"id": "a1", "status": "partial"}])
        self.assertEqual(plan.data["status"], "failed")
        plan.begin("c2", "propose_move", "one")
        plan.observe(tool_result("c2", event={"type": "action", "action_id": "a2"}))
        plan.reconcile([{"id": "a1", "status": "partial"}, {"id": "a2", "status": "done"}])
        self.assertEqual(plan.data["status"], "in_progress", "操作完成后还需核对计划的全部范围")
        plan.update({"items": [plan_step("completed")]})
        self.assertEqual(plan.data["status"], "completed")

    def test_reasoning_needs_summary_and_tool_use_prevents_bypass(self):
        plan = Plan()
        with self.assertRaisesRegex(ValueError, "detail"):
            plan.update({"items": [plan_step("completed", kind="reasoning")]})
        plan.update({"items": [plan_step(kind="reasoning")]})
        plan.begin("c1", "search_files", "one")
        plan.observe(tool_result(status="error"))
        with self.assertRaisesRegex(ValueError, "纯分析"):
            plan.update({"items": [plan_step("completed", kind="reasoning", detail="已分析")]})

    def test_explicit_plan_waits_for_all_calls_and_preserves_failure(self):
        plan = Plan("run")
        plan.update({"items": [plan_step()]})
        calls = [tool_call("search_files", ident=f"c{i}") for i in range(3)]
        for entry in calls:
            plan.begin(entry.id, entry.name, "one")
        plan.observe(tool_result("c0", status="error"))
        plan.observe(tool_result("c1"))
        plan.observe(tool_result("c2"))
        self.assertEqual(plan.data["status"], "failed")
        retry = tool_call("search_files", ident="retry")
        plan.begin(retry.id, retry.name, "one")
        plan.observe(tool_result("retry"))
        plan.update({"items": [plan_step("completed")]})
        self.assertEqual(plan.data["status"], "completed")

    def test_plan_can_be_edited_reordered_and_reopened_after_action_completion(self):
        plan = Plan("run")
        plan.update({"items": [plan_step()]})
        plan.begin("c1", "propose_move", "one")
        plan.observe(tool_result(event={"type": "action", "action_id": "a1"}))
        plan.reconcile([{"id": "a1", "status": "done"}])
        plan.update({"items": [plan_step("completed")]})
        snapshot = plan.snapshot()
        resumed = Plan("next", snapshot)
        updated = resumed.update({"plan_id": snapshot["id"], "items": [
            {"id": "two", "content": "检查新规则", "status": "pending"}, plan_step(content="按新要求整理")]})
        self.assertEqual(updated["id"], snapshot["id"])
        self.assertEqual(updated["status"], "in_progress")
        resumed.reconcile([{"id": "a1", "status": "done"}])
        self.assertEqual(resumed.data["items"][1]["status"], "in_progress", "旧操作不能完成重开的步骤")
        self.assertNotIn("actions", resumed.data["items"][1])
        resumed.begin("c2", "search_files", "no-longer-exists")
        self.assertNotIn("c2", resumed.calls, "过期的计划编号不阻止业务工具")

    def test_pending_steps_cannot_be_removed_and_metadata_does_not_block_reads(self):
        plan = Plan()
        plan.update({"items": [plan_step()]})
        plan.begin("c1", "propose_move", "one")
        plan.observe(tool_result(event={"type": "action", "action_id": "a1"}))
        with self.assertRaisesRegex(ValueError, "等待确认"):
            plan.update({"items": [{"id": "two", "content": "替换", "status": "pending"}]})
        plan.begin("c2", "search_files", "one")
        plan.observe(tool_result("c2"))
        plan.reconcile([{"id": "a1", "status": "pending"}])
        self.assertEqual(plan.data["status"], "waiting_user")

    def test_resume_and_restart_keep_completed_steps(self):
        plan = Plan("run")
        plan.update({"items": [plan_step("completed", kind="reasoning", detail="已确认范围"),
                               {"id": "two", "content": "执行整理", "status": "in_progress"}]})
        snapshot = display_plan(plan.snapshot(), [], active=False)
        self.assertEqual([item["status"] for item in snapshot["items"]], ["completed", "paused"])
        resumed = Plan("next-run", snapshot)
        event = resumed.update({"plan_id": snapshot["id"], "items": [snapshot["items"][0],
                                  {"id": "two", "content": "执行整理", "status": "in_progress"}]})
        self.assertEqual(event["id"], snapshot["id"])
        self.assertEqual(event["run_id"], "run")
        resumed.finish("stopped", "stopped")
        self.assertEqual([item["status"] for item in resumed.data["items"]], ["completed", "cancelled"])
        with self.assertRaisesRegex(ValueError, "当前对话"):
            Plan(candidate=snapshot).update({"plan_id": "other", "items": [plan_step()]})

    def test_private_conversation_keeps_plan_in_trace(self):
        trace, _ = real_trace(self)
        cid = trace.create_conversation(1, "", 1, keep=1, private=True)
        rid = trace.start_run(cid, 1, "test")
        plan = Plan(rid)
        event = plan.update({"items": [plan_step()]})
        trace.append(cid, rid, "event", {"type": "plan", "event": event}, tool_name="update_plan")
        self.assertEqual(trace.latest_plan(cid), event)
        trace.latest_plan(cid)["items"].clear()
        self.assertEqual(len(trace.latest_plan(cid)["items"]), 1)

    def test_tool_metadata_does_not_mutate_business_schema(self):
        spec = TOOLS["http_request"]
        self.assertIn("plan_step_id", spec.definition(planning=True).parameters["properties"])
        self.assertNotIn("plan_step_id", spec.parameters["properties"])
        self.assertNotIn("plan_step_id", spec.definition().parameters["properties"])

    def test_stopping_or_restarting_http_confirmation_is_resumable(self):
        plan = Plan()
        plan.update({"items": [plan_step()]})
        plan.begin("http", "http_request", "one")
        plan.wait("http", "等待确认 HTTP 请求")
        snapshot = plan.snapshot()
        plan.finish("stopped", "stopped")
        self.assertEqual(plan.data["status"], "cancelled")
        self.assertEqual(display_plan(snapshot, [], active=False)["status"], "paused")

    def test_missing_confirmation_request_does_not_leave_plan_waiting(self):
        plan = Plan()
        plan.update({"items": [plan_step("waiting_user")]})
        plan.finish("failed", "missing_review")
        self.assertEqual(plan.snapshot()["status"], "failed")
        self.assertIn("没有生成可确认", plan.snapshot()["items"][0]["detail"])

    def test_partial_tool_results_cannot_be_completed_by_changing_status(self):
        plan = Plan()
        plan.update({"items": [plan_step()]})
        plan.begin("c1", "search_files", "one")
        plan.observe(tool_result(result={"stopped": "达到上限"}))
        plan.update({"items": [plan_step("paused")]})
        with self.assertRaisesRegex(ValueError, "成功"):
            plan.update({"items": [plan_step("completed")]})
        plan.update({"items": [plan_step()]})
        plan.begin("c2", "search_files", "one")
        plan.observe(tool_result("c2"))
        self.assertEqual(plan.update({"items": [plan_step("completed")]})["status"], "completed")

    def test_completion_flag_does_not_hide_failures_or_truncation(self):
        for payload in ({"complete": True, "failed": 1}, {"complete": True, "partial": True},
                        {"complete": True, "truncated": True}, {"complete": True, "body_complete": False}):
            with self.subTest(payload=payload):
                plan = Plan()
                plan.update({"items": [plan_step()]})
                plan.begin("c1", "collect_gallery", "one")
                plan.observe(tool_result(name="collect_gallery", result=payload))
                with self.assertRaisesRegex(ValueError, "成功"):
                    plan.update({"items": [plan_step("completed")]})


class PlanBasisTests(unittest.TestCase):
    def test_explicit_basis_completes_unlinked_step_and_marks_it(self):
        plan = Plan()
        plan.update({"items": [plan_step()]})
        with self.assertRaisesRegex(ValueError, "detail"):
            plan.update({"items": [plan_step("completed")]})
        done = plan.update({"items": [plan_step("completed", detail="上一步的搜索结果已列出全部 12 个文件")]})
        self.assertEqual(done["status"], "completed")
        self.assertTrue(done["items"][0]["unverified"])
        # 重新打开后旧依据清除，再完成仍需新的依据或真实结果。
        plan.update({"items": [plan_step("pending")]})
        self.assertNotIn("unverified", plan.data["items"][0])

    def test_basis_cannot_close_running_or_unconfirmed_steps(self):
        plan = Plan()
        plan.update({"items": [plan_step()]})
        plan.begin("c1", "search_files", "one")
        with self.assertRaisesRegex(ValueError, "进行中"):
            plan.update({"items": [plan_step("completed", detail="模型认为已完成")]})
        plan.observe(tool_result(event={"type": "action", "action_id": "a1"}))
        with self.assertRaisesRegex(ValueError, "待确认"):
            plan.update({"items": [plan_step("completed", detail="模型认为已完成")]})

    def test_model_view_omits_internal_records_and_allows_twenty_steps(self):
        plan = Plan()
        items = [{"id": f"s{index}", "content": f"步骤 {index}", "status": "pending"} for index in range(20)]
        plan.update({"items": items})
        plan.begin("c1", "search_files", "s0")
        plan.observe(tool_result())
        view = json.loads(plan.context())
        self.assertNotIn("evidence", view["items"][0])
        self.assertTrue(plan.actionable)
        with self.assertRaisesRegex(ValueError, "1–20"):
            plan.update({"items": items + [{"content": "多余", "status": "pending"}]})


class GalleryPlanTests(unittest.IsolatedAsyncioTestCase):
    @staticmethod
    def page(number, *, following=True):
        return {"url": f"https://photos.example/album?page={number}",
                "images": [{"path": "img.photo", "urls": {"src": "https://photos.example/a.jpg"}}],
                "links": [{"href": f"https://photos.example/album?page={number + 1}", "rel": "next",
                           "text": "下一页", "path": "a"}] if following else []}

    async def collect(self, pages, *, max_pages=50, params=None, snapshot=False):
        trace, _ = real_trace(self)
        cid = trace.create_conversation(1, "", 1, keep=1, private=True)
        rule = {"start_url": pages[0]["url"], "images": {"path": "img.photo", "attr": "src", "transform": []},
                "pagination": {"type": "next_link", "rel_next": True, "text": "下一页", "path": "a"}}
        if snapshot:
            sid = trace.create_collection(cid, 1, "snapshot", source="https://photos.example", rule=None,
                                          urls=pages, count=len(pages))
            rule.update(snapshot_id=sid, pagination={"type": "snapshot"})
        ident = trace.create_collection(cid, 1, "collection", source="https://photos.example", rule=rule, urls=[], count=0)
        ctx = ToolContext(1, 1, "", None, None, "private", "", params or {}, {}, conversation_id=cid,
                          trace=trace, base=".tgdrive/private/")
        with patch("tgdrive.assistant.web_tools._fetch_page", AsyncMock(side_effect=pages)) as fetch, \
                patch("tgdrive.assistant.web_tools.asyncio.sleep", AsyncMock()):
            output = await collect_gallery(ctx, {"collection_id": ident, "max_pages": max_pages})
        if snapshot:
            fetch.assert_not_awaited()
        self.assertEqual(len(trace.collection(1, ident)["urls"]), output.result["count"])
        plan = Plan("run")
        plan.update({"items": [plan_step()]})
        plan.begin("c1", "collect_gallery", "one")
        plan.observe(tool_result(name="collect_gallery", result=output.result))
        return output, plan

    async def test_natural_gallery_end_allows_plan_completion(self):
        for pages, snapshot in (([self.page(1), self.page(2)], False),
                                ([self.page(1, following=False)], False),
                                ([self.page(1), self.page(2)], True)):
            with self.subTest(snapshot=snapshot, pages=len(pages)):
                output, plan = await self.collect(pages, snapshot=snapshot)
                self.assertIs(output.result.get("complete"), True)
                self.assertEqual(output.result["count"], 1)
                self.assertEqual(plan.update({"items": [plan_step("completed")]})["status"], "completed")

    async def test_limits_and_failed_pages_keep_plan_incomplete(self):
        for pages, options, reason in (([self.page(1)], {"max_pages": 1}, "页数上限"),
                                       ([self.page(1)], {"params": {"max_images": 1}}, "图片数上限"),
                                       ([self.page(1), DownloadError("页面返回 HTTP 404")], {}, "HTTP 404"),
                                       ([self.page(1), self.page(2)], {"snapshot": True, "max_pages": 1}, "页数上限")):
            with self.subTest(reason=reason):
                output, plan = await self.collect(pages, **options)
                self.assertIs(output.result.get("complete"), False)
                self.assertIn(reason, output.result["stopped"])
                self.assertIn(reason, plan.snapshot()["items"][0]["detail"])
                with self.assertRaisesRegex(ValueError, "one.*成功"):
                    plan.update({"items": [plan_step("completed")]})

    async def test_runtime_limit_keeps_plan_incomplete(self):
        with patch("tgdrive.assistant.web_tools.time") as clock:
            clock.monotonic.side_effect = [0, 106]
            output, plan = await self.collect([self.page(1)])
        self.assertIs(output.result.get("complete"), False)
        self.assertIn("时间", output.result["stopped"])
        with self.assertRaisesRegex(ValueError, "成功"):
            plan.update({"items": [plan_step("completed")]})


class LoopTests(unittest.IsolatedAsyncioTestCase):
    def fixture(self, replies):
        service = object.__new__(AssistantService)
        memory, _ = real_trace(self)
        cid = memory.create_conversation(1, "", 1, keep=1)
        rid = memory.start_run(cid, 1, "test")
        service.trace = memory
        state = RunState(rid, cid, 1, 1, "test", 1, "files", "")
        service._validate = Mock()
        service._acquire, service._title, service._attach_images = AsyncMock(), AsyncMock(), AsyncMock()
        service._background = set()
        service._release, service.subtitles = Mock(), None
        service._context = AsyncMock(return_value=([], 0, 0, False))
        service._model_call = AsyncMock(side_effect=replies)
        service.channels = Mock()
        service.channels.model.return_value = {"id": 1, "channel_id": 1, "context_window": 1000000, "max_output": 1000}
        service.channels.vision.return_value = False
        service.config = Mock()
        service.config.setting.return_value = 0
        service.config.limits.return_value = {name: rule[0] for name, rule in LIMITS.items()}
        service.objects, service.guard, service.attachments, service.settings = Mock(), Mock(), Mock(), Mock()
        service.objects.metadata.db.execute.return_value.fetchone.return_value = None
        service.guard.redact.side_effect = lambda value: value
        service.guard.redact_value.side_effect = lambda value: value
        service.attachments.for_conversation.return_value = {}
        service.offline, service.http_guard = None, None
        service._tool_settings = Mock(return_value={})
        service._conversation_taint = Mock(return_value=None)
        service._availability, service.private_space = Mock(return_value=(False, "未开放")), None
        service._fit = lambda value, limit: (value, False)
        service.search = AsyncMock(return_value=ToolOutput({"count": 1}, "找到 1 项"))
        spec = ToolSpec("search_files", "搜索文件", "browse", "read", "查询", {"type": "object", "properties": {}}, service.search)
        service._user_tools = Mock(return_value={"update_plan": TOOLS["update_plan"], "search_files": spec})
        return service, state

    async def run_fixture(self, replies):
        service, state = self.fixture(replies)
        with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
            await service._run(state)
        return service, state

    async def test_plan_precedes_parallel_work_and_uses_real_evidence(self):
        service, state = await self.run_fixture([
            Reply(tool_calls=[tool_call("update_plan", {"items": [plan_step()]}, "plan1"), tool_call("search_files", {"plan_step_id": "one"})]),
            Reply(tool_calls=[tool_call("update_plan", {"items": [plan_step("completed")]}, "plan2")]), Reply(text="已核对")])
        self.assertEqual(state.status, "completed")
        self.assertEqual(service.trace.latest_plan(state.conversation_id)["status"], "completed")
        self.assertEqual(service.search.await_args.args[1], {})
        service.search.assert_awaited_once()

    async def test_final_check_has_one_retry_then_preserves_unfinished_plan(self):
        service, state = await self.run_fixture([Reply(tool_calls=[tool_call("update_plan", {"items": [plan_step()]})]),
                                                 Reply(text="已经全部完成"), Reply(text="本轮暂停")])
        messages = service.trace.messages(state.conversation_id)
        self.assertEqual(service._model_call.await_count, 3)
        self.assertEqual(sum(message.get("type") == "plan_check" for message in messages), 1)
        # 已流式显示的文字保留为过程说明，不作为最终回复。
        draft = next(message for message in messages if message.get("text") == "已经全部完成")
        self.assertTrue(draft.get("interim"))
        self.assertEqual(state.stop_reason, "plan_incomplete")
        self.assertEqual(service.trace.latest_plan(state.conversation_id)["status"], "paused")

    async def test_simple_multiple_tool_calls_do_not_create_plan(self):
        service, state = await self.run_fixture([
            Reply(tool_calls=[tool_call("search_files", ident="c1"), tool_call("search_files", {"q": "next"}, "c2")]), Reply(text="已查询")])
        self.assertEqual(service.search.await_count, 2)
        self.assertIsNone(service.trace.latest_plan(state.conversation_id))

    async def test_waiting_claim_without_request_gets_one_repair_then_clear_notice(self):
        service, state = await self.run_fixture([Reply(text="等待你的确认，我会继续处理。"), Reply(text="等待你的确认。")])
        messages = service.trace.messages(state.conversation_id)
        self.assertEqual(service._model_call.await_count, 2)
        self.assertEqual(sum(message.get("type") == "review_check" for message in messages), 1)
        self.assertEqual(state.stop_reason, "missing_review")
        # 不判为失败：保留模型原话，附上没有执行的说明。
        self.assertEqual(state.status, "completed")
        self.assertTrue(messages[0].get("interim"))
        self.assertEqual(messages[-2]["text"], "等待你的确认。")
        self.assertEqual(messages[-1]["type"], "review_missing")

    async def test_selected_knowledge_is_searched_before_answering(self):
        async def run(question, replies):
            service, state = self.fixture(replies)
            search = AsyncMock(return_value=ToolOutput({"passages": []}, "没有找到"))
            spec = ToolSpec("knowledge_search", "查找知识库", "browse", "read", "查找", {"type": "object", "properties": {}}, search)
            service._user_tools.return_value = {**service._user_tools.return_value, "knowledge_search": spec}
            service.trace.append(state.conversation_id, state.id, "user", {"text": question})
            with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
                await service._run(state)
            events = [m.get("type") for m in service.trace.messages(state.conversation_id) if m["role"] == "event"]
            return service._model_call.await_count, search.await_count, events, state.status
        ask = "获取客户端私钥的接口是什么"
        self.assertEqual(await run(ask, [Reply(text="我不能提供私钥。"), Reply(tool_calls=[tool_call("knowledge_search", {})]), Reply(text="没有找到。")]),
                         (3, 1, ["knowledge_check"], "completed"))
        # 只提醒一次；先查过、引用了已有资料、寒暄时都不提醒。
        self.assertEqual(await run(ask, [Reply(text="不能。"), Reply(text="不能。")]), (2, 0, ["knowledge_check"], "completed"))
        self.assertEqual(await run(ask, [Reply(tool_calls=[tool_call("knowledge_search", {})]), Reply(text="没有找到。")]), (2, 1, [], "completed"))
        self.assertEqual(await run("再说一遍", [Reply(text="两个月 `kb:1a2b3c4d`。")]), (1, 0, [], "completed"))
        self.assertEqual(await run("好的，谢谢！", [Reply(text="不客气。")]), (1, 0, [], "completed"))

    async def test_knowledge_only_requires_current_verified_text_and_disallows_other_tools(self):
        async def run(replies, text="租期三年", etag="current"):
            service, state = self.fixture(replies)
            state.environment = {"client": "desktop", "capabilities": ["knowledge"], "knowledge_only": True}
            service.objects.head_object.return_value.etag = etag
            service.search.configured = Mock(return_value=False)
            output = ToolOutput({"passages": [{"cite": "kb:1234abcd", "text": text}]}, "命中",
                                event={"type": "citations", "items": [{"id": "kb:1234abcd", "path": "资料/合同.pdf", "etag": "current"}]})
            spec = ToolSpec("knowledge_search", "查找知识库", "browse", "read", "查找",
                            {"type": "object", "properties": {}}, AsyncMock(return_value=output))
            service._user_tools.return_value["knowledge_search"] = spec
            self.assertEqual(set(service._terminal_tools(state)), {"knowledge_search"})
            service.trace.append(state.conversation_id, state.id, "user", {"text": "租期多久？"})
            with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
                await service._run(state)
            self.assertEqual(state.status, "completed")
            service.search.assert_not_awaited()
            messages = [m["text"] for m in service.trace.messages(state.conversation_id) if m["role"] == "assistant"]
            self.assertEqual([e["knowledge_verified"] for e in state.events if "knowledge_verified" in e],
                             [not any(word in messages[-1] for word in ("没有足够", "没有显示"))], "补查不能重复统计，缺少依据时应标记为未通过")
            return messages

        search = Reply(tool_calls=[tool_call("knowledge_search", {})])
        valid = "租期三年 `kb:1234abcd`"
        self.assertEqual((await run([search, Reply(text=valid)]))[-1], valid)
        for text, etag in (("", "current"), ("正文", "stale")):
            messages = await run([search, Reply(text=valid), Reply(text=valid)], text, etag)
            self.assertNotIn(valid, messages)
            self.assertIn("没有足够" if not text else "有改动", messages[-1])
        messages = await run([Reply(tool_calls=[tool_call("search_files", {})]), Reply(text="猜测 kb:deadbeef"), Reply(text="编造")])
        self.assertNotIn("猜测", "".join(messages))
        self.assertIn("没有足够", messages[-1])

    async def test_knowledge_only_fixes_citations_without_searching_again(self):
        """查到了资料、只是引用没写对：说清楚错在哪里，不重新查；写对的部分不受个别错误编号影响（§58）。"""
        async def run(replies, passages=("kb:1234abcd",), selected=False):
            service, state = self.fixture(replies)
            state.environment = {"client": "desktop", "capabilities": ["knowledge"], "knowledge_only": True}
            service.objects.head_object.return_value.etag = "current"
            output = ToolOutput({"passages": [{"cite": cite, "text": "租期三年", "page": 3, **({"selected": True} if selected else {})} for cite in passages]}, "命中",
                                event={"type": "citations", "items": [{"id": cite, "path": f"资料/{cite[3:5]}.pdf", "etag": "current"} for cite in passages]})
            handler = AsyncMock(return_value=output)
            service._user_tools.return_value["knowledge_search"] = ToolSpec(
                "knowledge_search", "查找知识库", "browse", "read", "查找", {"type": "object", "properties": {}}, handler)
            service.trace.append(state.conversation_id, state.id, "user", {"text": "租期多久？"})
            with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
                await service._run(state)
            messages = service.trace.messages(state.conversation_id)
            events = [m for m in messages if m["role"] == "event" and m["type"].startswith("knowledge_")]
            return ([m["text"] for m in messages if m["role"] == "assistant"][-1], events, handler.await_count,
                    [e["knowledge_verified"] for e in state.events if "knowledge_verified" in e])

        search = Reply(tool_calls=[tool_call("knowledge_search", {})])
        valid = "租期三年 `kb:1234abcd`"
        # 漏写：提醒里列出可用编号，改对后显示，只查过一次。
        text, events, searched, verified = await run([search, Reply(text="租期三年"), Reply(text=valid)])
        self.assertEqual((text, searched, verified), (valid, 1, [True]))
        self.assertEqual([e["type"] for e in events], ["knowledge_cite"])
        self.assertIn("没有写任何编号", events[0]["model_text"])
        self.assertIn("- `kb:1234abcd` /资料/12.pdf（第 3 页）", events[0]["model_text"])
        self.assertNotIn("你还没有查找", events[0]["model_text"])
        # 全写错：说明错了几处；仍然没改对时列出找到的文件，不显示未核验的回答。
        text, events, searched, verified = await run([search, Reply(text="租期五年 `kb:deadbeef`"), Reply(text="租期五年 `kb:deadbeef`")])
        self.assertIn("1 处编号不在本轮资料里", events[0]["model_text"])
        self.assertEqual((len(events), searched, verified), (1, 1, [False]))
        self.assertIn("没有正确标注来源", text)
        self.assertIn("`/资料/12.pdf`", text)
        self.assertNotIn("五年", text)
        # 个别写错：去掉错的，保留其余并注明；漏写前缀或大小写不同时补全。
        text, events, _, verified = await run([search, Reply(text="租期三年 `kb:1234abcd`，押金两月（kb:deadbeef）。")])
        self.assertEqual((events, verified), ([], [True]))
        self.assertTrue(text.startswith("租期三年 `kb:1234abcd`，押金两月。\n\n（有 1 处引用编号不正确"), text)
        for written in ("`1234abcd`", "[KB:1234ABCD]", "kb：1234abcd"):
            text, events, _, verified = await run([search, Reply(text="租期三年 " + written)])
            self.assertEqual((events, verified), ([], [True]), written)
            self.assertIn("kb:1234abcd", text)
        # 用户指定的两份资料都要引用。
        both = ("kb:1234abcd", "kb:99998888")
        _, events, _, verified = await run([search, Reply(text=valid), Reply(text=valid + "，另一份相同 `kb:99998888`")], both, True)
        self.assertIn("必须引用这些资料：/资料/99.pdf", events[0]["model_text"])
        self.assertEqual(verified, [True])
        # 一次没查就回答，查过之后又漏写：各提醒一次。
        _, events, searched, verified = await run([Reply(text="三年"), search, Reply(text="三年"), Reply(text=valid)])
        self.assertEqual(([e["type"] for e in events], searched, verified), (["knowledge_check", "knowledge_cite"], 1, [True]))

    async def test_knowledge_only_explains_requests_beyond_the_knowledge_base(self):
        mark = prompts.BEYOND_MARK

        async def run(replies):
            service, state = self.fixture(replies)
            state.environment = {"client": "desktop", "capabilities": ["knowledge"], "knowledge_only": True}
            service.objects.head_object.return_value.etag = "current"
            output = ToolOutput({"passages": [{"cite": "kb:1234abcd", "text": "租期三年"}]}, "命中",
                                event={"type": "citations", "items": [{"id": "kb:1234abcd", "path": "资料/合同.pdf", "etag": "current"}]})
            service._user_tools.return_value["knowledge_search"] = ToolSpec(
                "knowledge_search", "查找知识库", "browse", "read", "查找", {"type": "object", "properties": {}}, AsyncMock(return_value=output))
            service.trace.append(state.conversation_id, state.id, "user", {"text": "画四张图"})
            with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
                await service._run(state)
            self.assertEqual(state.status, "completed")
            messages = service.trace.messages(state.conversation_id)
            self.assertNotIn(mark, json.dumps(messages, ensure_ascii=False), "标记只给程序看")
            return (service._model_call.await_count, [m["text"] for m in messages if m["role"] == "assistant"][-1],
                    [m["text"] for m in messages if m["role"] == "event" and m["type"] == "knowledge_only"],
                    [e["knowledge_verified"] for e in state.events if "knowledge_verified" in e])

        # 只要求操作：不催它去查资料，不说成资料不足，也不计入核验统计。
        self.assertEqual(await run([Reply(text=f"`{mark}`\n")]), (1, prompts.BEYOND_ONLY, [prompts.BEYOND_NOTICE], []))
        # 同时问了资料：回答照常核验，再说明没做的部分。
        search = Reply(tool_calls=[tool_call("knowledge_search", {})])
        self.assertEqual(await run([search, Reply(text=f"租期三年 `kb:1234abcd`。\n\n{mark}")]),
                         (2, "租期三年 `kb:1234abcd`。", [prompts.BEYOND_NOTICE], [True]))
        # 带标记也不能绕过核验。
        count, text, notices, verified = await run([search, Reply(text=f"租期五年\n{mark}"), Reply(text="租期五年")])
        self.assertEqual((count, notices, verified), (3, [prompts.BEYOND_NOTICE], [False]))
        self.assertIn("没有正确标注来源", text)
        # 没有标记时不出现提示。
        self.assertEqual((await run([search, Reply(text="租期三年 `kb:1234abcd`")]))[2], [])

    async def test_truncated_reply_is_marked_and_not_rechecked(self):
        service, state = await self.run_fixture([Reply(text="我会继续处理剩下的", finish="length")])
        messages = service.trace.messages(state.conversation_id)
        self.assertEqual(service._model_call.await_count, 1)
        self.assertTrue(messages[0].get("truncated"))
        self.assertEqual(messages[-1]["type"], "truncated")

    async def test_truncated_tool_arguments_explain_the_cause(self):
        service, state = await self.run_fixture([Reply(tool_calls=[ToolCall("c1", "search_files", '{"q": "abc')], finish="length"),
                                                 Reply(text="已改为分批处理")])
        tool = next(message for message in service.trace.messages(state.conversation_id) if message["role"] == "tool")
        self.assertIn("长度上限", tool["summary"])

    async def test_promise_to_continue_gets_one_nudge_then_real_work(self):
        service, state = await self.run_fixture([Reply(text="已分析相册，我会自动继续处理剩下的页面。"),
                                                 Reply(tool_calls=[tool_call("search_files", {})]), Reply(text="12 页都已处理完成。")])
        messages = service.trace.messages(state.conversation_id)
        self.assertEqual(service._model_call.await_count, 3)
        self.assertEqual([m.get("type") for m in messages if m["role"] == "event"], ["continue_check"])
        service.search.assert_awaited_once()
        self.assertEqual(state.status, "completed")
        self.assertEqual(messages[-1]["text"], "12 页都已处理完成。")
        # 只提醒一次：再次承诺时按普通回复结束，不会循环。
        service, state = await self.run_fixture([Reply(text="我会继续处理。"), Reply(text="我会继续处理。")])
        self.assertEqual(service._model_call.await_count, 2)
        self.assertEqual(state.status, "completed")
        # 普通的结束语不触发。
        service, state = await self.run_fixture([Reply(text="已完成。如果需要，我可以继续整理其他目录。")])
        self.assertEqual(service._model_call.await_count, 1)

    async def test_action_finishing_during_model_response_gets_consumed(self):
        service, state = self.fixture([])
        replies = iter(["旧的处理中回复", "已根据实际操作结果继续处理"])
        async def model(*args, **kwargs):
            if state.action_revision == 0:
                state.action_revision = 1
            return Reply(text=next(replies))
        service._model_call.side_effect = model
        with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
            await service._run(state)
        self.assertEqual(service._model_call.await_count, 2)
        self.assertEqual(state.seen_action_revision, 1)
        self.assertEqual(state.status, "completed")

    async def test_already_confirmed_running_action_is_not_a_missing_review(self):
        service, state = self.fixture([Reply(text="等待你的确认，我会继续处理。")])
        aid = service.trace.create_action(state.conversation_id, state.id, 1, "session", "move", "propose_move", {}, count=1)
        service.trace.start_action(aid)
        with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
            await service._run(state)
        self.assertEqual(state.stop_reason, "waiting_user")
        self.assertEqual(service._model_call.await_count, 1)
        self.assertIn("操作已确认，正在执行", service.trace.messages(state.conversation_id)[-1]["text"])

    async def test_run_finishes_before_slow_title_generation(self):
        service, state = self.fixture([Reply(text="空间里没有文件")])
        release = asyncio.Event()

        async def slow_title(_state):
            await release.wait()
        service._title = AsyncMock(side_effect=slow_title)
        events = []
        state.emit = AsyncMock(side_effect=lambda event: events.append(event))
        with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
            await asyncio.wait_for(service._run(state), 5)
        # 回复写完即结束这一轮：不用等标题，停止请求也不会落在收尾的模型调用上。
        self.assertEqual(state.status, "completed")
        self.assertEqual(events[-1]["type"], "run_finished")
        self.assertEqual(len(service._background), 1)
        release.set()
        await asyncio.gather(*service._background)
        service._title.assert_awaited_once()

    async def test_cancellation_keeps_explicit_plan_progress(self):
        service, state = await self.run_fixture([Reply(tool_calls=[tool_call("update_plan", {"items": [plan_step()]})]), asyncio.CancelledError()])
        self.assertEqual(state.status, "stopped")
        self.assertEqual(service.trace.latest_plan(state.conversation_id)["status"], "cancelled")

    async def test_budget_limit_keeps_limit_reason_and_plan_progress(self):
        service, state = self.fixture([Reply(tool_calls=[tool_call("update_plan", {"items": [plan_step()]})]), Reply(text="预算已用完")])
        service.config.limits.return_value["max_steps"] = 1
        with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
            await service._run(state)
        self.assertEqual(state.stop_reason, "limit")
        self.assertEqual(service.trace.latest_plan(state.conversation_id)["status"], "paused")

    def segmented(self, extra_replies, auto_continue=3):
        two = [plan_step(), {"id": "two", "content": "整理结果", "status": "pending", "kind": "reasoning"}]
        replies = [Reply(tool_calls=[tool_call("update_plan", {"items": two}, "p1")] + [tool_call("search_files", {"plan_step_id": "one", "n": n}, f"s{n}")
                                                                                   for n in range(3)])] + extra_replies
        service, state = self.fixture(replies)
        service.config.limits.return_value.update(max_steps=1, auto_continue=auto_continue)
        return service, state

    async def test_budget_with_progress_continues_in_new_segment(self):
        done = [plan_step("completed"), {"id": "two", "content": "整理结果", "status": "completed", "kind": "reasoning", "detail": "已汇总"}]
        service, state = self.segmented([Reply(tool_calls=[tool_call("update_plan", {"items": done}, "p2")]), Reply(text="全部完成")])
        with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
            await service._run(state)
        types = [message.get("type") for message in service.trace.messages(state.conversation_id)]
        # 第二段完成了全部步骤，随后只做最终回复，不再续跑也不提示上限。
        self.assertEqual(types.count("continued"), 1)
        self.assertNotIn("limit", types)
        self.assertEqual(state.stop_reason, "completed")
        self.assertEqual(service.trace.latest_plan(state.conversation_id)["status"], "completed")

    async def test_continuation_disabled_or_without_progress_stops_at_limit(self):
        for auto, extra in ((0, [Reply(text="预算已用完")]),
                            (3, [Reply(tool_calls=[tool_call("update_plan", {"items": [plan_step(), {"id": "two", "content": "整理结果", "status": "pending"}]}, "p2")]),
                                 Reply(text="预算已用完")])):
            with self.subTest(auto=auto):
                service, state = self.segmented(extra, auto_continue=auto)
                with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
                    await service._run(state)
                types = [message.get("type") for message in service.trace.messages(state.conversation_id)]
                self.assertEqual(types.count("continued"), 0 if auto == 0 else 1)
                self.assertEqual(state.stop_reason, "limit")

    async def test_next_run_resumes_same_plan_without_repeating_completed_step(self):
        first = {"id": "scope", "content": "确认范围", "kind": "reasoning", "status": "completed", "detail": "已确认"}
        pending = plan_step("paused")
        service, state = await self.run_fixture([Reply(tool_calls=[tool_call("update_plan", {"items": [first, pending]})]),
                                                 Reply(text="稍后继续"), Reply(text="本轮暂停")])
        previous = service.trace.latest_plan(state.conversation_id)
        rid = service.trace.start_run(state.conversation_id, 1, "test")
        resumed = RunState(rid, state.conversation_id, 1, 1, "test", 1, "files", "")
        service._model_call.side_effect = [
            Reply(tool_calls=[tool_call("update_plan", {"plan_id": previous["id"], "items": [first, plan_step()]}, "resume"),
                              tool_call("search_files", {"plan_step_id": "one"})]),
            Reply(tool_calls=[tool_call("update_plan", {"items": [first, plan_step("completed")]}, "finish")]), Reply(text="核对完成")]
        with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
            await service._run(resumed)
        latest = service.trace.latest_plan(state.conversation_id)
        self.assertEqual((latest["id"], latest["status"]), (previous["id"], "completed"))
        self.assertEqual(latest["items"][0]["status"], "completed")
        service.search.assert_awaited_once()
        self.assertIn(previous["id"], service._model_call.call_args_list[-3].args[4][-1]["content"])


class PromisePhraseTests(unittest.TestCase):
    """结束前检查识别的说法（service._REVIEW_PROMISE／_CONTINUE_PROMISE）：正例都要命中，反例都不能命中。"""

    REVIEW = (["等待你的确认，我会继续处理。", "请确认后我再执行。", "你确认后我就开始移动。", "待你批准后执行。",
               "确认后我会立即删除这些文件。", "请点击确认按钮。", "需要你确认一下再继续。", "我将等待您的审批。"],
              ["已完成，共移动 12 个文件。", "这些操作已经确认并执行完毕。", "如果需要，可以告诉我继续整理。",
               "已确认 12 个文件都在目标目录。", "文件名已确认无误。",
               "请房东书面确认同意你把哪间房分租给这位朋友。拿到同意后，再和朋友写清租金。", "取得明确的书面同意后，再让朋友入住并收取租金。",
               "主管审批后会转给人事部。", "在弹出的窗口里点「确认」即可完成绑定。"])
    CONTINUE = (["我会自动继续处理剩下的页面。", "接下来我会继续下载剩余文件。", "稍后我会继续整理。", "我马上继续处理。",
                 "我这就继续执行下一步。", "剩下的我稍后再处理。", "我将在后台继续处理。"],
                ["已完成。如果需要，我可以继续整理其他目录。", "下载会在后台继续，可在下载任务页查看进度。",
                 "系统会自动继续下载。", "你可以让我继续处理其他文件夹。", "12 页都已处理完成。"])

    REDO = (["请先不要确认；我会按 app-编号.log 重新生成。", "我这就重新生成改名方案。", "我会改用正确的模板重新提交。"],
            ["已重新生成封面。", "你可以让我重新生成。", "确认后我会继续处理。"])

    def test_phrases(self):
        from tgdrive.assistant.service import _CONTINUE_PROMISE, _REDO_PROMISE, _REVIEW_PROMISE
        for text in self.REDO[0]:
            self.assertRegex(text, _REDO_PROMISE)
        for text in self.REDO[1]:
            self.assertNotRegex(text, _REDO_PROMISE)
        for pattern, (positive, negative) in ((_REVIEW_PROMISE, self.REVIEW), (_CONTINUE_PROMISE, self.CONTINUE)):
            for text in positive:
                self.assertRegex(text, pattern)
            for text in negative:
                self.assertNotRegex(text, pattern)


class BatchSizeTests(unittest.TestCase):
    """批次切分由 ToolSpec.alone／after 声明（tools.batch_size）。"""

    def test_alone_and_after(self):
        from tgdrive.assistant.tools import batch_size
        calls = lambda *names: [ToolCall(f"c{i}", name, "{}") for i, name in enumerate(names)]
        self.assertEqual(batch_size(calls("search_files", "list_folder")), 2)
        self.assertEqual(batch_size(calls("update_plan", "search_files")), 1)
        self.assertEqual(batch_size(calls("search_files", "update_plan", "list_folder")), 1)
        self.assertEqual(batch_size(calls("propose_downloads", "list_downloads")), 1)
        self.assertEqual(batch_size(calls("list_folder", "search_files", "propose_downloads")), 2)
        self.assertEqual(batch_size(calls("image_generation", "propose_save_attachment")), 1)
        self.assertEqual(batch_size(calls("propose_save_attachment", "image_generation")), 2)
        self.assertEqual(batch_size(calls("unknown_tool")), 1)


# ---- 确认等待与有效期回归：使用临时数据目录里的留痕和替身，不访问外网 ----

class ReviewTests(unittest.IsolatedAsyncioTestCase):
    def continuation_fixture(self):
        memory, _ = real_trace(self)
        cid = memory.create_conversation(1, "", 1, keep=1, private=True)
        rid = memory.start_run(cid, 1, "test")
        memory.finish_run(rid, status="completed", stop_reason="waiting_user", steps=1, tool_calls=1, input_tokens=0, output_tokens=0)
        service = object.__new__(AssistantService)
        service.memory = service.trace = memory
        origin = RunState(rid, cid, 1, 1, "session", 1, "private", "", status="completed", finished_at=1,
                          private=True, access="grant")
        service.runs = {rid: origin}
        service._private_actions = {}
        service._execution_tasks, service.executions, service.private_space, service.on_audit = {}, {}, None, None
        service._session = Mock(return_value=(None, SimpleNamespace(id=1, bucket_id=1)))
        service._check_private, service._require_available, service._admit = Mock(), Mock(), Mock()
        service._choose_model = Mock(return_value=1)
        service.config = SimpleNamespace(setting=lambda key: 0)
        service._start = Mock(side_effect=lambda run_id, *args, **kwargs: SimpleNamespace(id=run_id))
        aid = memory.create_action(cid, rid, 1, "session", "move", "propose_move", {}, count=1)
        memory.start_action(aid)
        return service, origin, memory.action(1, aid)

    async def test_confirmation_result_continues_once_after_all_actions_settle(self):
        service, origin, row = self.continuation_fixture()
        async def execute(**kwargs):
            kwargs["progress"].ok = 1
        service.executor = SimpleNamespace(execute=execute)
        extra = service.memory.create_action(origin.conversation_id, origin.id, 1, "session", "move", "propose_move", {}, count=1)
        outcome = await service._run_action(row, SimpleNamespace(id=1, bucket_id=1), {}, Progress(total=1), "session",
                                          service.trace.action_recorder(row["id"], origin.conversation_id), private=True, access="grant")
        self.assertEqual(outcome["status"], "done")
        service._start.assert_not_called()
        service.memory.start_action(extra)
        second = service.memory.action(1, extra)
        await service._run_action(second, SimpleNamespace(id=1, bucket_id=1), {}, Progress(total=1), "session",
                                  service.trace.action_recorder(extra, origin.conversation_id), private=True, access="grant")
        results = await asyncio.gather(service._continue_action(row, "session"), service._continue_action(row, "session"))
        self.assertEqual(results, [None, None])
        service._start.assert_called_once()

    async def test_switching_mode_preserves_current_run_and_pending_request(self):
        service, origin, row = self.continuation_fixture()
        origin.status, origin.finished_at = "running", None
        origin.task = asyncio.get_running_loop().create_future()
        service._access_mode = Mock(return_value="full")
        result = service.update_conversation("session", "csrf", origin.conversation_id, {"access_mode": "full"})
        self.assertEqual(result["access_mode"], "full")
        self.assertFalse(origin.task.done())
        self.assertEqual(service.memory.action(1, row["id"])["status"], "running")
        service._start.assert_not_called()
        origin.task.set_result(None)

    async def test_mode_event_follows_full_access_settings(self):
        service, origin, _ = self.continuation_fixture()
        origin.task = asyncio.get_running_loop().create_future()
        service._access_mode = Mock(return_value="full")
        service.config = SimpleNamespace(setting=lambda key: 1 if key == "full_auto_share" else 0)
        append, events = service.trace.append, []
        service.trace.append = lambda cid, run_id, kind, payload: (events.append(payload), append(cid, run_id, kind, payload))[1]
        service.update_conversation("session", "csrf", origin.conversation_id, {"access_mode": "full"})
        origin.task.set_result(None)
        text = events[-1]["model_text"]
        self.assertIn("完全访问模式", text)
        self.assertNotIn("公开分享", text)
        self.assertNotIn("彻底删除", text)
        self.assertNotIn("HTTP", text)
        from tgdrive.assistant import prompts
        confirms = prompts.full_access_confirms(auto_share=True, auto_purge=False, can_http=False)
        self.assertNotIn("公开分享", confirms)
        self.assertIn("需要访问密码的分享", confirms)
        self.assertNotIn("HTTP DELETE", confirms)
        prompt = prompts.system_prompt(date="2026-12-21", timezone="UTC", scope_root="/", can_write=True, can_read_text=True, access_mode="full")
        self.assertNotIn("http_request", prompt)
        self.assertNotIn("HTTP DELETE", prompt)
        readonly = prompts.system_prompt(date="2026-12-21", timezone="UTC", scope_root="/", can_write=False,
                                         can_read_text=False, access_mode="full", tool_names=set(), auto_share=True, auto_purge=True)
        for claim in ("普通文件修改自动执行", "公开分享（需要访问密码的除外）", "彻底删除也会自动执行"):
            self.assertNotIn(claim, readonly)

    async def test_old_stopped_or_unauthorized_task_cannot_resume(self):
        for reason in ("new_task", "stopped", "revoked", "rejected"):
            with self.subTest(reason=reason):
                service, origin, row = self.continuation_fixture()
                service.memory.action_recorder(row["id"], origin.conversation_id)("done", {}, None, {})
                if reason == "new_task":
                    service.memory.start_run(origin.conversation_id, 1, "new")
                elif reason == "stopped":
                    service.memory.finish_run(origin.id, status="stopped", stop_reason="stopped", steps=1, tool_calls=1,
                                              input_tokens=0, output_tokens=0)
                elif reason == "rejected":
                    aid = service.memory.create_action(origin.conversation_id, origin.id, 1, "session", "move", "propose_move", {}, count=1)
                    service.memory.decide_action(aid, "rejected")
                else:
                    service._check_private.side_effect = PermissionError("已锁定")
                self.assertIsNone(await service._continue_action(row, "session"))
                service._start.assert_not_called()

    async def test_result_arriving_after_final_response_is_not_lost(self):
        for seen in (False, True):
            with self.subTest(seen=seen):
                service, origin, row = self.continuation_fixture()
                service.memory.action_recorder(row["id"], origin.conversation_id)("done", {}, None, {})
                service.memory.finish_run(origin.id, status="completed", stop_reason="completed", steps=1, tool_calls=1,
                                          input_tokens=0, output_tokens=0)
                origin.action_revision, origin.seen_action_revision = 1, int(seen)
                continued = await service._continue_action(row, "session")
                self.assertEqual(continued is not None, not seen)

    async def test_private_keepalive_uses_real_work_and_same_binding(self):
        service, origin, row = self.continuation_fixture()
        blocker = asyncio.get_running_loop().create_future()
        origin.status, origin.finished_at, origin.task = "running", None, blocker
        self.assertTrue(service.private_busy("session", "grant"))
        self.assertFalse(service.private_busy("other", "grant"))
        origin.approval_waiters = 1
        self.assertFalse(service.private_busy("session", "grant"))
        service._execution_tasks[row["id"]] = blocker
        self.assertFalse(service.private_busy("session", "grant"))  # 不涉及私密的操作不续期
        service._private_actions[row["id"]] = "grant"
        self.assertTrue(service.private_busy("session", "grant"))
        blocker.set_result(None)
        self.assertFalse(service.private_busy("session", "grant"))

    async def test_new_requests_preserve_existing_confirmation_queue(self):
        memory, _ = real_trace(self)
        cid = memory.create_conversation(1, "", 1, keep=1)
        rid = memory.start_run(cid, 1, "test")
        ids = [memory.create_action(cid, rid, 1, "s", "move", "propose_move", {}, count=1) for _ in range(128)]
        self.assertEqual(len(memory.pending_actions(cid)), 128)
        with self.assertRaisesRegex(ValueError, "原有请求已保留"):
            memory.create_action(cid, rid, 1, "s", "move", "propose_move", {}, count=1)
        self.assertTrue(all(memory.action(1, aid)["status"] == "pending" for aid in ids))

    async def test_action_lifetime_is_one_day(self):
        memory, _ = real_trace(self)
        cid = memory.create_conversation(1, "", 1, keep=1, private=True)
        rid = memory.start_run(cid, 1, "test")
        with patch("tgdrive.assistant.trace.time.time", return_value=1000):
            aid = memory.create_action(cid, rid, 1, "session", "move", "propose_move", {}, count=1)
        row = memory.action(1, aid)
        self.assertEqual(row["expires_at"] - row["created_at"], 86400)
        with patch("tgdrive.assistant.trace.time.time", return_value=4600):
            self.assertEqual(memory.action_json(row)["status"], "pending")
        with patch("tgdrive.assistant.trace.time.time", return_value=87401):
            self.assertEqual(memory.action_json(row)["status"], "expired")
            self.assertFalse(memory.decide_action(aid, "confirmed"))

    async def test_parallel_approvals_pause_run_clock_once(self):
        events, clock = [], [100.0]
        async def emit(event):
            events.append(event)
        state = SimpleNamespace(listeners=1, client_waiters={}, emit=emit)
        fake_time = SimpleNamespace(monotonic=lambda: clock[0], time=lambda: 1000)
        with patch("tgdrive.assistant.service.time", fake_time):
            first = asyncio.create_task(AssistantService._client_call(None, state, "one", "http_request_approval", {}))
            await asyncio.sleep(0)
            clock[0] = 110
            second = asyncio.create_task(AssistantService._client_call(None, state, "two", "http_request_approval", {}))
            await asyncio.sleep(0)
            self.assertEqual(_run_clock(state), 100)
            self.assertTrue(all(event["expires_at"] == 2800 for event in events))
            clock[0] = 120
            state.client_waiters[events[0]["call_id"]].set_result({"approved": False})
            await first
            self.assertEqual(state.approval_waiters, 1)
            clock[0] = 140
            state.client_waiters[events[1]["call_id"]].set_result({"approved": True})
            await second
            self.assertEqual(state.approval_seconds, 40)
            self.assertEqual(state.approval_waiters, 0)
            clock[0] = 145
            self.assertEqual(_run_clock(state), 105)

    async def test_human_wait_outlives_run_budget_but_work_still_times_out(self):
        state = RunState("run", "chat", 1, 1, "session", 1, "files", "", listeners=1)
        call = ToolCall("one", "http_request", "{}")
        async def execute(*args):
            task = asyncio.create_task(AssistantService._client_call(None, state, "one", "http_request_approval", {}))
            await asyncio.sleep(0)
            future = next(iter(state.client_waiters.values()))
            asyncio.get_running_loop().call_later(0.15, future.set_result, {"approved": False})
            return await task
        service = SimpleNamespace(_execute=execute, _skipped_tool=AssistantService._skipped_tool)
        result = await AssistantService._tool_batch(service, state, [call], {}, {}, {}, _run_clock(state) + 0.05)
        self.assertEqual(result, [{"approved": False}])
        async def slow(*args):
            await asyncio.sleep(0.15)
        service._execute = slow
        result = await AssistantService._tool_batch(service, state, [call], {}, {}, {}, _run_clock(state) + 0.02)
        self.assertEqual(result[0]["status"], "limited")

    async def test_http_review_does_not_consume_tool_timeout(self):
        service = Mock()
        service._knowledge_only.return_value = False
        service._user_tools.return_value = {"http_request": SimpleNamespace(handler=http_request, parameters=TOOLS["http_request"].parameters, level="meta", timeout=0, area=None, area_skip=(), private="allow", private_note="")}
        service._tool_settings.return_value = {}
        service._conversation_taint.return_value = None
        service.trace.conversation.return_value = {"scope_root": "", "access_mode": "approval"}
        service.objects.metadata.db.execute.return_value.fetchone.return_value = None
        service.guard.redact.side_effect = lambda value: value
        service.guard.redact_value.side_effect = lambda value: value
        service._fit.side_effect = lambda value, limit: (value, False)
        async def reject(*args, review):
            review.update(id="review", requested_at=1)
            await asyncio.sleep(0.06)
            return {"approved": False}
        service._client_call = AsyncMock(side_effect=reject)
        service.offline, service.http_guard = SimpleNamespace(http=HttpFixture()), HttpGuard()
        state = SimpleNamespace(id="r", user_id=1, bucket_id=1, conversation_id="c", private=False, view="files", location="",
                                environment={}, model_id=1, tainted=None, emit=AsyncMock())
        call = ToolCall("one", "http_request", json.dumps({"url": "https://public.example/api", "method": "POST", "max_bytes": 100000}))
        with patch("tgdrive.assistant.service.knowledge.public_config", return_value={}):
            result = await AssistantService._execute(service, state, call, {}, {"tool_seconds": 0.02, "tool_result_bytes": 65536}, {})
        self.assertEqual(result["event"]["decision"], "rejected")
        self.assertNotIn("max_bytes", result["arguments"])
        self.assertEqual(service.offline.http.requests, [])

    async def test_open_questions_accept_text_without_options(self):
        result = await ask_user(None, {"question": "希望按什么规则命名？"})
        self.assertEqual(result.event["options"], [])
        self.assertTrue(result.ends_turn)
        with self.assertRaises(ToolError):
            await ask_user(None, {"question": "规则？", "options": ["x"] * 7})
