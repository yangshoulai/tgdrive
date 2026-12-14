"""下载位置与轮询回归。模拟页面、队列、模型和时钟，不访问外网或数据库。"""
import json
import shlex
import unittest
from unittest.mock import AsyncMock, Mock, patch

from tests import test_assistant_continuation as runs
from tests.test_assistant_planning import call
from tgdrive.assistant.download_progress import STATUS, wait_for_batch
from tgdrive.assistant.providers import Reply
from tgdrive.assistant.tools import TOOLS, ToolContext, ToolError
from tgdrive.assistant.web_tools import propose_downloads
from tgdrive.objects import PRIVATE_PREFIX

DESKTOP = {"client": "desktop", "capabilities": ["fetch", "transfers", "fetch_batch"]}


def gallery(cid):
    return {"conversation_id": cid, "rule": {}, "source": "https://gallery.example.com",
            "urls": [{"url": f"https://cdn.example.com/{i}.jpg?x=a'b&n=1", "referer": "https://gallery.example.com/p",
                      "album": "照片"} for i in range(87)]}


def parse(text):
    result = []
    for line in text.splitlines():
        command, flag, url, header, referer = shlex.split(line)
        assert (command, flag, header, referer) == ("curl", "--url", "--referer", "https://gallery.example.com/p")
        assert url.endswith("?x=a'b&n=1")
        name = url.split("/")[-1].split("?")[0]
        result.append({"ticket": "ticket_" + name, "kind": "http", "name": name})
    return {"candidates": result}


class DownloadRoutingTests(unittest.IsolatedAsyncioTestCase):
    def context(self):
        trace = Mock()
        trace.collection.return_value = gallery("chat")
        return ToolContext(1, 2, "", None, Mock(), "files", "", {}, {}, environment=DESKTOP, conversation_id="chat",
                           trace=trace, download_allowed=lambda name: True, client=AsyncMock(),
                           propose=AsyncMock(return_value={"action_id": "a", "auto": True, "outcome": {"ok": 87}}))

    async def test_gallery_for_private_destination_has_one_local_card_and_preserves_folders(self):
        ctx = self.context()
        ctx.base = ctx.scope_root = PRIVATE_PREFIX
        ctx.client.side_effect = lambda op, args: parse(args["text"])
        out = await propose_downloads(ctx, {"collection_id": "album", "target": "/相册/", "by_album": True,
                                            "name_template": "{n:03}{ext}"})
        self.assertEqual([len(c.args[1]["text"].splitlines()) for c in ctx.client.await_args_list], [32, 32, 23])
        self.assertEqual(out.event["target"], PRIVATE_PREFIX + "相册/")
        self.assertEqual(out.event["action"], "local_fetch")
        self.assertEqual(len(out.event["items"]), 87)
        self.assertEqual(out.event["items"][-1]["folder"], "照片")
        self.assertEqual(out.event["items"][-1]["name"], "087.jpg")
        self.assertNotIn("ticket", json.dumps(out.result))
        with self.assertRaisesRegex(ToolError, "重复提交"):
            await propose_downloads(ctx, {"collection_id": "album", "target": "/相册/", "by_album": True,
                                          "name_template": "{n:03}{ext}", "execution": "server"})
        ctx.propose.assert_not_awaited()

    async def test_fallback_only_before_enqueue_and_respects_local_only(self):
        ctx = self.context()
        args = {"collection_id": "album", "target": "/"}
        ctx.client.return_value = {"error": "不可用"}
        with self.assertRaisesRegex(ToolError, "未切换服务器"):
            await propose_downloads(ctx, {**args, "execution": "local"})
        ctx.propose.assert_not_awaited()
        out = await propose_downloads(ctx, args)
        self.assertEqual(out.result["execution"], "server")
        self.assertEqual(out.result["result"]["ok"], 87)
        ctx.propose.assert_awaited_once()
        ctx.client.reset_mock()
        await propose_downloads(ctx, {**args, "execution": "server"})
        ctx.client.assert_not_awaited()
        ctx.download_allowed = lambda name: name == "propose_downloads"
        await propose_downloads(ctx, args)
        ctx.client.assert_not_awaited()

    async def test_model_no_longer_receives_queue_tools_after_auto_enqueue(self):
        service, state = runs.ContinuationTests().fixture([
            Reply(tool_calls=[call("propose_downloads", {"collection_id": "album", "target": "/"})]),
            Reply(text="已提交 87 项本机任务。")], "请下载这个相册")
        service.search = None
        service._require_owner = Mock()
        service._full_access = Mock(return_value=True)
        service.trace.collection.return_value = gallery(state.conversation_id)
        state.environment = DESKTOP
        service._user_tools.return_value.update({k: TOOLS[k] for k in STATUS | {"local_parse_download", "local_propose_downloads", "propose_downloads"}})

        def client(state, call_id, op, args):
            if op == "local_fetch_parse":
                return parse(args["text"])
            self.assertEqual(op, "local_fetch_add")
            self.assertEqual(len(args["items"]), 87)
            return {"ok": 87, "skipped": 0}
        service._client_call = AsyncMock(side_effect=client)
        await runs.ContinuationTests().run_service(service, state)
        self.assertEqual(service._client_call.await_count, 4)
        self.assertEqual(service._model_call.await_count, 2)
        self.assertTrue(state.download_submitted)
        self.assertFalse(STATUS & {t.name for t in service._model_call.await_args.args[5]})
        self.assertFalse(service.trace.actions(state.conversation_id))

    async def test_server_fallback_honours_mode_and_does_not_poll(self):
        for mode in ("full", "approval"):
            with self.subTest(mode=mode):
                service, state = runs.ContinuationTests().fixture([
                    Reply(tool_calls=[call("propose_downloads", {"collection_id": "album", "target": "/"})]),
                    Reply(text="已提交服务器下载。" if mode == "full" else "请确认。")])
                service.search = None
                service.offline = Mock()
                service._full_access = Mock(return_value=True)
                service._require_owner = Mock()
                service.trace.conversation.return_value["access_mode"] = mode
                service.trace.collection.return_value = gallery(state.conversation_id)
                service.trace.action.return_value = {"id": "a1", "expires_at": 4102444800}
                service._launch_action = AsyncMock(return_value={"status": "done", "ok": 87})
                state.environment = DESKTOP
                service._user_tools.return_value.update({k: TOOLS[k] for k in STATUS | {"local_parse_download", "local_propose_downloads", "propose_downloads"}})
                service._client_call = AsyncMock(return_value={"error": "本机解析不可用"})
                await runs.ContinuationTests().run_service(service, state)
                self.assertEqual(service._launch_action.await_count, int(mode == "full"))
                service.offline.list.assert_not_called()
                service.offline.status_of.assert_not_called()
                rows = [m for m in service.trace.messages(state.conversation_id) if m["role"] == "tool"]
                self.assertEqual(rows[0]["result"]["execution"], "server")
                self.assertIn("fallback", rows[0]["result"])

    async def test_summary_query_skips_task_details(self):
        ctx = self.context()
        ctx.offline.counts.return_value = {"queued": 30, "completed": 57}
        result = await TOOLS["list_downloads"].handler(ctx, {"summary_only": True})
        self.assertEqual(result.result, {"counts": ctx.offline.counts.return_value})
        ctx.offline.list.assert_not_called()
        ctx.client.return_value = {"counts": {"done": 57, "running": 30}}
        result = await TOOLS["local_fetch_status"].handler(ctx, {"summary_only": True})
        self.assertEqual(result.result, {"recent_counts": {"done": 57, "running": 30}})

    async def test_explicit_wait_is_bounded_and_scoped_to_the_submitted_ids(self):
        ctx = self.context()
        ctx.offline.status_of.return_value = [{"id": 11, "status": "running"}]
        with patch("tgdrive.assistant.download_progress.asyncio.sleep", new_callable=AsyncMock) as sleep:
            result = await wait_for_batch(ctx, [11], local=False)
            self.assertFalse(result["all_completed"])
            self.assertEqual([c.args[0] for c in sleep.await_args_list], [15, 30, 45])
            self.assertEqual(ctx.offline.status_of.call_args.args[:2], (1, [11]))
            ctx.offline.list.assert_not_called()
            await wait_for_batch(ctx, [12], local=False)
            self.assertEqual(sleep.await_count, 3)
            ctx = self.context()
            ctx.client.return_value = {"counts": {"done": 2}}
            result = await wait_for_batch(ctx, ["a", "b"], local=True)
            self.assertTrue(result["all_completed"])
            self.assertEqual(ctx.client.await_args.args[1]["ids"], ["a", "b"])
            self.assertEqual(sleep.await_count, 4)
