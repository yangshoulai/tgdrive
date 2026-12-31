import asyncio
import base64
import copy
import json
import tempfile
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from weakref import WeakValueDictionary

from tests.support import Client, MemoryHttp, ScriptedHttp
from tgdrive.app import create_app
from tgdrive.assistant.actions import DOWNLOAD_BATCH, ActionExecutor, Progress
from tgdrive.assistant.tools import TOOLS, ToolContext, ToolError
from tgdrive.assistant.web_tools import propose_downloads
from tgdrive.objects import PRIVATE_PREFIX, ObjectService, Scope
from tgdrive.offline.service import COVER_PREFIX, MAX_CREATE_ITEMS, OfflineDownloads

# ---- 大批量任务入队边界：数据库与来源均使用替身，不执行 SQL 或访问网络 ----

class QueueCapacityTests(unittest.TestCase):
    def prepare(self, pending):
        service = object.__new__(OfflineDownloads)
        service.scope = Mock(return_value=Scope(8))
        service._ticket = Mock(return_value={"request": {"url": "https://example.test/image.jpg"},
                                           "kind": "http", "size": None, "content_type": None})
        service.objects = Mock()
        service._save_source = Mock()
        service._row = lambda task_id: {"id": task_id}
        service.public = lambda row, **kwargs: row
        service._wake = asyncio.Event()
        database = Mock()
        count = [pending]

        def execute(statement, params):
            result = Mock()
            if statement.startswith("SELECT COUNT(*)"):
                result.fetchone.return_value = (count[0],)
            elif statement.startswith("SELECT key"):
                return []
            elif statement.startswith("SELECT 1") or statement.startswith("SELECT value FROM settings"):
                result.fetchone.return_value = None
            elif statement.startswith("INSERT OR REPLACE INTO settings"):
                pass  # 记住本次保存位置，不占任务名额
            elif statement.startswith("INSERT"):
                count[0] += 1
                result.lastrowid = count[0]
            else:
                raise AssertionError(statement)
            return result

        database.execute.side_effect = execute
        service.metadata = Mock()
        service.metadata.transaction.side_effect = lambda: nullcontext(database)
        return service

    @staticmethod
    def items(count):
        return [{"ticket": "fixture", "name": f"image-{index}.jpg"} for index in range(count)]

    def test_ten_thousand_queued_images_allow_another_album_batch(self):
        service = self.prepare(10_000)
        authorize = Mock()
        scope = Scope(8, PRIVATE_PREFIX, private_access=True, authorize=authorize)
        result = service.create(1, self.items(32), PRIVATE_PREFIX + "相册/", private_scope=scope)
        self.assertEqual(len(result), 32)
        authorize.assert_called()

    def test_queue_has_no_total_limit_and_does_not_scan_pending_tasks(self):
        # 排队任务总数不设上限：已有一百万个未完成任务时照常创建，也不统计或读出全部任务。
        service = self.prepare(1_000_000)
        self.assertEqual(len(service.create(1, self.items(MAX_CREATE_ITEMS), "文件/")), MAX_CREATE_ITEMS)
        statements = [call.args[0] for call in service.metadata.transaction().__enter__().execute.call_args_list]
        self.assertFalse(any(statement.startswith(("SELECT COUNT(*)", "SELECT key")) for statement in statements))

    def test_single_submission_accepts_1000_and_rejects_invalid_counts_before_writing(self):
        service = self.prepare(0)
        self.assertEqual(len(service.create(1, self.items(1000), "文件/")), 1000)
        self.assertEqual(service.metadata.transaction.call_count, 1, "单次提交保持一个事务")
        for items in ([], self.items(1001), None):
            with self.subTest(count=len(items) if items is not None else None):
                rejected = self.prepare(0)
                with self.assertRaisesRegex(ValueError, "1–1000"):
                    rejected.create(1, items, "文件/")
                rejected.metadata.transaction.assert_not_called()
                rejected._save_source.assert_not_called()

    def test_invalid_last_item_does_not_create_earlier_tasks(self):
        service = self.prepare(0)
        items = self.items(MAX_CREATE_ITEMS)
        items[-1]["name"] = "其他目录/文件.txt"
        with self.assertRaisesRegex(ValueError, "不能包含路径"):
            service.create(1, items, "文件/")
        service.metadata.transaction.assert_not_called()
        service._save_source.assert_not_called()

    def test_bulk_creation_keeps_key_scope_checks(self):
        service = self.prepare(0)
        service.objects._check_scope = ObjectService._check_scope
        with self.assertRaises(PermissionError):
            service.create(1, self.items(MAX_CREATE_ITEMS), "其他/", key_scope=Scope(8, prefix="授权/"))
        service.metadata.transaction.assert_not_called()
        service._save_source.assert_not_called()

    def test_private_destination_still_requires_its_authorization(self):
        service = self.prepare(0)
        with self.assertRaisesRegex(ValueError, "解锁"):
            service.create(1, self.items(1), PRIVATE_PREFIX + "相册/")
        service._save_source.assert_not_called()

    def test_running_filter_keeps_owner_and_uses_pagination(self):
        service = self.prepare(0)
        database = Mock()
        database.execute.return_value.fetchone.return_value = (0,)
        database.execute.return_value.fetchall.return_value = []
        service.metadata.db = database
        service.resources = Mock()
        service.resources.effective.return_value = {"x_enabled": False, "concurrency": 2}
        service.resources.pressure.return_value = None
        service._key = lambda: b"fixture"
        service._attach_files = Mock()
        result = service.list(1, status="running", limit=100)
        self.assertEqual(result["tasks"], [])
        statement, parameters = database.execute.call_args_list[1].args
        self.assertIn("user_id=? AND status=?", statement)
        self.assertEqual(parameters, (1, "running", 101))


class AssistantProposalTests(unittest.IsolatedAsyncioTestCase):
    def fixture(self, limits=None):
        return ToolContext(1, 8, "", None, SimpleNamespace(), "files", "", {}, {},
                           limits=limits or {}, conversation_id="fixture",
                           propose=AsyncMock(return_value={"action_id": "fixture", "expires_at": 4102444800}))

    def test_tool_schema_uses_effective_limits_without_changing_registry(self):
        spec = TOOLS["propose_downloads"]
        original = copy.deepcopy(spec.parameters)
        for limits, expected in (({}, 2000), ({"download_urls": 32}, 32),
                                 ({"download_urls": 5000, "action_items": 100}, 100),
                                 ({"download_urls": 1000, "action_items": 10000}, 1000)):
            with self.subTest(limits=limits):
                properties = spec.definition(limits=limits, planning=True).parameters["properties"]
                for name in ("urls", "indices", "limit"):
                    self.assertEqual(properties[name]["maxItems" if name != "limit" else "maximum"], expected)
                    self.assertIn(f"当前生效上限 {expected} 项", properties[name]["description"])
                self.assertIn("plan_step_id", properties)
        self.assertEqual(spec.parameters, original)
        self.assertNotIn("plan_step_id", spec.definition().parameters["properties"])

    async def test_confirmed_urls_are_kept_in_one_proposal(self):
        for count in (13, 77, 2000):
            with self.subTest(count=count):
                ctx = self.fixture()
                urls = [f"https://example.test/{index}.bin" for index in range(count)]
                output = await propose_downloads(ctx, {"urls": urls, "target": "/"})
                ctx.propose.assert_awaited_once()
                payload = ctx.propose.await_args.args[1]
                self.assertEqual([item["url"] for item in payload["items"]], urls)
                self.assertEqual(output.items, count)

    async def test_pagination_and_validation_share_effective_limit(self):
        ctx = self.fixture({"download_urls": 2000, "action_items": 100})
        entries = [{"url": f"https://example.test/{index}.bin"} for index in range(125)]
        ctx.trace = Mock()
        ctx.trace.collection.return_value = {"id": "collection", "conversation_id": ctx.conversation_id,
                                             "source": "https://example.test", "rule": {}, "urls": entries}
        first = await propose_downloads(ctx, {"collection_id": "collection", "target": "/", "offset": 0})
        last = await propose_downloads(ctx, {"collection_id": "collection", "target": "/", "offset": first.result["next_offset"]})
        self.assertEqual((first.items, first.result["next_offset"], last.items), (100, 100, 25))
        self.assertNotIn("next_offset", last.result)
        ctx.propose.reset_mock()
        with self.assertRaisesRegex(ToolError, "超过单次上限 100"):
            await propose_downloads(ctx, {"urls": [entry["url"] for entry in entries], "target": "/"})
        ctx.propose.assert_not_awaited()


class AssistantQueueBatchTests(unittest.IsolatedAsyncioTestCase):
    def fixture(self, count):
        executor = ActionExecutor.__new__(ActionExecutor)
        executor.offline = SimpleNamespace(direct_ticket=Mock(return_value="fixture"), create=Mock())
        payload = {"options": {"target": "文件/"}, "items": [
            {"url": f"https://example.test/{n}.bin", "name": f"{n}.bin"} for n in range(count)]}
        return executor, payload, Progress(total=count)

    async def test_large_proposal_is_automatically_split_with_progress(self):
        executor, payload, progress = self.fixture(2000)
        done = []
        await executor._downloads(1, "", payload, progress, lambda: done.append(progress.done))
        sizes = [len(call.args[1]) for call in executor.offline.create.call_args_list]
        self.assertEqual(sum(sizes), 2000)
        self.assertEqual(max(sizes), DOWNLOAD_BATCH)
        self.assertGreater(DOWNLOAD_BATCH, 32)
        self.assertLessEqual(DOWNLOAD_BATCH, MAX_CREATE_ITEMS)
        self.assertEqual(done[-1], 2000)
        self.assertEqual((progress.ok, progress.failed), (2000, 0))

    async def test_cancel_or_authorization_loss_stops_later_batches(self):
        for cancel in (True, False):
            with self.subTest(cancel=cancel):
                executor, payload, progress = self.fixture(DOWNLOAD_BATCH * 3)
                allowed = True

                def on_progress():
                    nonlocal allowed
                    if cancel:
                        progress.cancel = True
                    else:
                        allowed = False

                await executor._downloads(1, "", payload, progress, on_progress, authorized=lambda: allowed)
                executor.offline.create.assert_called_once()
                self.assertEqual(progress.done, DOWNLOAD_BATCH)
                self.assertTrue(progress.cancel)


# ---- 离线下载「更改保存位置」与「立即下载」：只改未完成任务的目录且不中断下载；插队时只暂停本账号进度最小的任务并放回排队 ----

class OfflinePriorityTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(self.temp.name, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.bob = self.app.accounts.create_user("bob@example.com", "bob password")
        self.offline = self.app.offline
        self.offline.http = ScriptedHttp([0] * 40)
        self.concurrency = 2
        effective = self.offline.resources.effective
        self.offline.resources.effective = lambda: {**effective(), "concurrency": self.concurrency}

    async def asyncTearDown(self):
        for task in self.offline._running.values():
            task.cancel()
        await asyncio.gather(*self.offline._running.values(), return_exceptions=True)
        self.offline._running.clear()
        await self.offline.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    async def create(self, user, name, destination="下载/"):
        ticket = (await self.offline.parse(user.id, f"https://pan.example.com/{name}?sign=1"))["candidates"][0]["ticket"]
        return self.offline.create(user.id, [{"ticket": ticket, "name": name}], destination)[0]["id"]

    def row(self, task_id):
        return self.offline._row(task_id)

    def fake_running(self, task_id, *, received=0, size=None, method=None):
        """模拟运行中的任务：与 _run 一样在取消时按意图写回状态。"""
        values = {"status": "running", "received": received, "size": size}
        if method:
            values["method"] = method
        self.offline._set(task_id, **values)

        async def run():
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                status, error = self.offline._intents.get(task_id, ("interrupted", "任务已中断"))
                self.offline._set(task_id, status=status, error=error)
                raise
        self.offline._running[task_id] = asyncio.create_task(run())

    # ---------- 更改保存位置 ----------

    async def test_relocate_changes_folder_keeps_name_and_running_upload(self):
        queued, running = await self.create(self.alice, "a.bin"), await self.create(self.alice, "b.bin")
        scope = Scope(self.alice.bucket_id)
        upload = await self.app.user.objects.create_multipart(scope, "下载/b.bin")
        self.offline._set(running, status="running", upload_id=upload)
        result = self.offline.relocate(self.alice.id, [queued, running], "归档/2026/")
        self.assertEqual((result["moved"], result["skipped"]), (2, 0))
        self.assertEqual(self.row(queued)["key"], "归档/2026/a.bin")
        self.assertEqual(self.row(running)["key"], "归档/2026/b.bin")
        self.assertEqual(self.row(running)["status"], "running", "正在下载的任务不中断")
        # 进行中的分段上传一起改到新位置，提交时直接保存到新目录。
        self.assertEqual(self.app.metadata.db.execute("SELECT key FROM uploads WHERE upload_id=?", (upload,)).fetchone()[0], "归档/2026/b.bin")

    async def test_relocate_skips_completed_and_renames_conflicts(self):
        done, first, second = await self.create(self.alice, "x.bin"), await self.create(self.alice, "c.bin"), await self.create(self.alice, "c.bin", "其他/")
        self.offline._set(done, status="completed")
        result = self.offline.relocate(self.alice.id, [done, first, second], "合并/")
        self.assertEqual((result["moved"], result["skipped"]), (2, 1))
        self.assertEqual(self.row(done)["key"], "下载/x.bin")
        self.assertEqual({self.row(first)["key"], self.row(second)["key"]}, {"合并/c.bin", "合并/c (1).bin"})

    async def test_relocate_rejects_other_users_area_and_system_paths(self):
        task = await self.create(self.alice, "a.bin")
        self.assertEqual(self.offline.relocate(self.bob.id, [task], "b/")["skipped"], 1)
        with self.assertRaises(ValueError):
            self.offline.relocate(self.alice.id, [task], PRIVATE_PREFIX + "x/")  # 未解锁
        private_scope = Scope(self.alice.bucket_id, PRIVATE_PREFIX, private_access=True)
        with self.assertRaisesRegex(ValueError, "我的文件与私密空间"):
            self.offline.relocate(self.alice.id, [task], PRIVATE_PREFIX + "x/", private_scope=private_scope)
        for destination in (".tgdrive/", "../up/"):
            with self.assertRaises((ValueError, PermissionError)):
                self.offline.relocate(self.alice.id, [task], destination)
        self.assertEqual(self.row(task)["key"], "下载/a.bin")

    # ---------- 立即下载 ----------

    async def test_now_pauses_own_task_with_least_progress_and_requeues_it(self):
        slow, fast, target = await self.create(self.alice, "slow.bin"), await self.create(self.alice, "fast.bin"), await self.create(self.alice, "t.bin")
        self.fake_running(slow, received=10, size=100)
        self.fake_running(fast, received=90, size=100)
        plan = await self.offline.prioritize(self.alice.id, target, preview=True)
        self.assertEqual(plan["victim"]["id"], slow)
        self.assertEqual(self.row(slow)["status"], "running", "预览不改变任何任务")
        result = await self.offline.prioritize(self.alice.id, target)
        self.assertEqual(result["victim"]["id"], slow)
        self.assertEqual(self.row(slow)["status"], "queued", "让出的任务回到排队，稍后自动继续")
        self.assertEqual(self.row(fast)["status"], "running")
        self.assertGreater(self.row(target)["priority"], 0)
        self.assertEqual(self.row(target)["status"], "queued")

    async def test_now_never_pauses_other_users_or_post_tasks(self):
        other, post, target = await self.create(self.bob, "bob.bin"), await self.create(self.alice, "post.bin"), await self.create(self.alice, "t.bin")
        self.fake_running(other, received=1, size=100)
        self.fake_running(post, received=1, size=100, method="POST")
        result = await self.offline.prioritize(self.alice.id, target)
        self.assertEqual((result["victim"], result["waiting"]), (None, True))
        self.assertEqual((self.row(other)["status"], self.row(post)["status"]), ("running", "running"))
        self.assertGreater(self.row(target)["priority"], 0)

    async def test_now_with_free_slot_does_not_pause_and_resumes_stopped_task(self):
        busy, target = await self.create(self.alice, "busy.bin"), await self.create(self.alice, "t.bin")
        self.fake_running(busy, received=1, size=100)
        self.offline._set(target, status="failed", error="boom")
        result = await self.offline.prioritize(self.alice.id, target)
        self.assertEqual((result["victim"], result["waiting"]), (None, False))
        self.assertEqual((self.row(target)["status"], self.row(target)["error"]), ("queued", None))
        self.offline._set(target, status="completed")
        with self.assertRaises(ValueError):
            await self.offline.prioritize(self.alice.id, target)

    async def test_scheduler_starts_prioritized_task_first_and_stop_clears_priority(self):
        ids = [await self.create(self.alice, f"{n}.bin") for n in range(3)]
        await self.offline.prioritize(self.alice.id, ids[2])
        await self.offline.control(self.alice.id, ids[1], "stop")
        self.assertEqual(self.row(ids[1])["priority"], 0)
        await self.offline.prioritize(self.alice.id, ids[1])
        self.assertGreater(self.row(ids[1])["priority"], self.row(ids[2])["priority"])
        started = []

        async def run(task_id):
            started.append(task_id)
            await asyncio.sleep(3600)
        self.concurrency = 1
        self.offline._run = run
        self.offline.resources.pressure = lambda: None
        self.offline.start()
        for _ in range(100):
            if started:
                break
            await asyncio.sleep(0.01)
        self.assertEqual(started, [ids[1]], "最近一次插队的任务最先开始")


    async def test_leftover_m3u8_tasks_fail_with_desktop_hint(self):
        # 2.0 之前创建的 M3U8 任务：服务端不再封装，调度时标为失败并提示改用桌面版，普通任务照常开始。
        video = await self.create(self.alice, "v.mp4")
        plain = await self.create(self.alice, "plain.bin")
        self.offline._set(video, kind="hls")
        started = []

        async def run(task_id):
            started.append(task_id)
            await asyncio.sleep(3600)
        self.concurrency = 4
        self.offline._run = run
        self.offline.resources.pressure = lambda: None
        self.offline.start()
        for _ in range(100):
            if started and self.offline._row(video)["status"] == "failed":
                break
            await asyncio.sleep(0.01)
        self.assertEqual(started, [plain])
        self.assertIn("桌面版的下载任务", self.offline._row(video)["error"])


# ---- 离线任务条目的子目录（folder）：网盘文件夹里的文件按原结构保存在所选位置下；不能越出保存位置或进入系统区 ----

class OfflineFolderTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(self.temp.name, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.offline = self.app.offline
        self.offline.http = ScriptedHttp([0] * 20)

    async def asyncTearDown(self):
        await self.offline.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    async def ticket(self):
        return (await self.offline.parse(self.alice.id, "https://pan.example.com/file?sign=1"))["candidates"][0]["ticket"]

    async def test_folder_is_kept_under_destination(self):
        items = [{"ticket": await self.ticket(), "name": "song.flac", "folder": "专辑/2024/"},
                 {"ticket": await self.ticket(), "name": "song.flac", "folder": "专辑"},
                 {"ticket": await self.ticket(), "name": "song.flac"}]
        tasks = self.offline.create(self.alice.id, items, "下载/")
        self.assertEqual([task["key"] for task in tasks], ["下载/专辑/2024/song.flac", "下载/专辑/song.flac", "下载/song.flac"])
        # 记住的保存位置仍是所选目录，不是子目录。
        self.assertEqual(self.offline.last_destination(self.alice.id)["normal"], "下载/")

    async def test_same_name_as_pending_task_is_renamed(self):
        first = self.offline.create(self.alice.id, [{"ticket": await self.ticket(), "name": "a.bin"}], "下载/")
        second = self.offline.create(self.alice.id, [{"ticket": await self.ticket(), "name": "a.bin"}, {"ticket": await self.ticket(), "name": "a.bin"}], "下载/")
        self.assertEqual([task["key"] for task in first + second], ["下载/a.bin", "下载/a (1).bin", "下载/a (2).bin"])

    async def test_folder_cannot_escape_or_enter_system_area(self):
        for folder in ("../x/", "/abs/", "a/../b/", ".tgdrive/private/", "a//b/", 3):
            with self.assertRaises((ValueError, PermissionError), msg=folder):
                self.offline.create(self.alice.id, [{"ticket": await self.ticket(), "name": "a.bin", "folder": folder}], "下载/")


# ---- 离线任务附带的缩略图（封面）与记住的保存位置。下载来源与图片处理均为替身，不访问网络 ----

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
WEBP = b"RIFF\x1a\x00\x00\x00WEBPVP8 " + b"\x00" * 14


def encoded(**images):
    return {variant: base64.b64encode(data).decode() for variant, data in images.items()}


class CoverRaceTests(unittest.IsolatedAsyncioTestCase):
    async def test_download_finishes_during_cover_staging(self):
        task = {"id": 1, "key": "file.mp4", "bucket_id": 2, "status": "running"}
        first_put = asyncio.Event()
        continue_put = asyncio.Event()
        staged = {}

        async def put(_scope, key, data, *_args, **_kwargs):
            staged[key] = data
            if len(staged) == 1:
                first_put.set()
                await continue_put.wait()

        async def get(_scope, key):
            async def stream():
                yield staged[key]
            return None, stream()

        cover = OfflineDownloads.__new__(OfflineDownloads)
        cover.scope = Mock()
        cover._row = Mock(side_effect=lambda *_args: dict(task))
        cover._source = Mock(return_value={})
        cover._covers = set()
        cover._cover_locks = WeakValueDictionary()
        cover._apply_images = AsyncMock()
        cover.metadata = SimpleNamespace(db=SimpleNamespace(execute=lambda *_args: [{"key": key} for key in staged]))
        cover.objects = SimpleNamespace(delete_prefix=AsyncMock(side_effect=lambda *_args: staged.clear()),
                                        put_object=put, get_object=get, _thumbnail_mime=Mock(return_value="image/jpeg"))

        setting = asyncio.create_task(cover.set_cover(1, task["id"], encoded(thumb=JPEG, grid=WEBP, poster=WEBP)))
        try:
            await asyncio.wait_for(first_put.wait(), 1)
            task["status"] = "completed"
            cover._schedule_cover(task["id"])
            await asyncio.sleep(0)
            cover._apply_images.assert_not_awaited()
        finally:
            continue_put.set()
            await asyncio.gather(setting, *cover._covers)
        self.assertEqual(setting.result(), {"applied": True})
        cover._apply_images.assert_awaited_once_with(task, {"thumb": JPEG, "grid": WEBP, "poster": WEBP})
        self.assertEqual(staged, {})


class OfflineCoverTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(self.temp.name, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.offline = self.app.offline
        self.offline.http = MemoryHttp()
        self.scope = Scope(self.alice.bucket_id)

    async def asyncTearDown(self):
        await self.offline.stop()
        await asyncio.gather(*self.offline._covers, return_exceptions=True)
        self.app.metadata.close()
        self.temp.cleanup()

    async def make(self, name="clip.bin", destination="downloads/", cover=None, private_scope=None):
        parsed = await self.offline.parse(self.alice.id, f"https://example.com/{name}")
        item = {"ticket": parsed["candidates"][0]["ticket"], "name": name, **({"cover": cover} if cover else {})}
        return self.offline.create(self.alice.id, [item], destination, private_scope=private_scope)[0]

    async def finish(self, task_id):
        self.offline.start()
        async with asyncio.timeout(15):
            while self.offline._row(task_id)["status"] != "completed" or self.offline._covers:
                await asyncio.sleep(0.01)

    def thumbnails(self, key, scope=None):
        info = self.app.objects.head_object(scope or self.scope, key)
        return set(self.app.objects.file_thumbnail_versions([info])[(info.bucket_id, info.key)])

    def staged(self, task_id):
        prefix = f"{COVER_PREFIX}{task_id}/"
        return [row["key"] for row in self.app.metadata.db.execute(
            "SELECT key FROM objects WHERE bucket_id=? AND key>=? AND key<?", (self.alice.bucket_id, prefix, prefix + "\U0010ffff"))]

    async def test_staged_cover_becomes_thumbnail_after_download(self):
        task = await self.make()
        result = await self.offline.set_cover(self.alice.id, task["id"], encoded(thumb=JPEG, grid=WEBP))
        self.assertEqual(result, {"applied": False})
        self.assertEqual(len(self.staged(task["id"])), 2)
        await self.finish(task["id"])
        self.assertEqual(self.thumbnails("downloads/clip.bin"), {"thumb", "grid"})
        self.assertEqual(self.staged(task["id"]), [], "暂存的封面在使用后删除")

    async def test_cover_for_completed_task_applies_immediately(self):
        task = await self.make()
        await self.finish(task["id"])
        self.assertEqual(await self.offline.set_cover(self.alice.id, task["id"], encoded(thumb=JPEG)), {"applied": True})
        self.assertEqual(self.thumbnails("downloads/clip.bin"), {"thumb"})
        self.assertEqual(self.staged(task["id"]), [])

    async def test_image_url_cover_is_used_unscaled_on_completion(self):
        # 服务端不缩放图片：在各规格大小上限内的原图直接使用。
        service = self.app.objects.thumbnail_service
        service.fetch_image = AsyncMock(return_value=(JPEG, "image/jpeg"))
        task = await self.make(cover={"url": "https://img.example.com/cover.jpg"})
        await self.finish(task["id"])
        service.fetch_image.assert_awaited_once_with("https://img.example.com/cover.jpg")
        self.assertEqual(self.thumbnails("downloads/clip.bin"), {"thumb", "grid", "poster"})
        self.assertNotIn("cover", self.offline._source(self.offline._row(task["id"])), "封面只使用一次")

    async def test_cover_failure_keeps_download_result(self):
        service = self.app.objects.thumbnail_service
        service.fetch_image = AsyncMock(side_effect=ValueError("图片地址无法访问（HTTP 404）"))
        task = await self.make(cover="https://img.example.com/missing.jpg")
        await self.finish(task["id"])
        # 指定的封面没能使用时没有封面，由客户端浏览到该文件时补上。
        self.assertEqual(self.offline._row(task["id"])["status"], "completed")
        self.assertEqual(self.thumbnails("downloads/clip.bin"), set())

    async def test_specified_cover_skips_automatic_generation_on_commit(self):
        service = self.app.objects.thumbnail_service
        service.fetch_image = AsyncMock(return_value=(JPEG, "image/jpeg"))
        committed = self.app.objects.on_commit = Mock(wraps=self.app.objects.on_commit)
        task = await self.make("clip.mp4", cover={"url": "https://img.example.com/cover.jpg"})
        await self.finish(task["id"])
        commits = [call for call in committed.call_args_list if call.args[0].key == "downloads/clip.mp4"]
        self.assertTrue(commits and all(call.args[1].custom_cover for call in commits), "提交时带上已指定封面的标记")
        self.assertEqual(self.thumbnails("downloads/clip.mp4"), {"thumb", "grid", "poster"})
        plain = await self.make("plain.mp4")
        await self.finish(plain["id"])
        commits = [call for call in committed.call_args_list if call.args[0].key == "downloads/plain.mp4"]
        self.assertTrue(commits and not any(call.args[1].custom_cover for call in commits), "没有指定封面时照常自动生成")

    async def test_invalid_covers_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "图片地址"):
            await self.make(cover={"url": "file:///etc/passwd"})
        task = await self.make()
        for images in ({"grid": base64.b64encode(JPEG).decode()}, encoded(thumb=b"<svg/>"), encoded(thumb=JPEG + b"\x00" * 100 * 1024),
                       {"thumb": "not base64!"}, encoded(thumb=JPEG, extra=JPEG)):
            with self.subTest(images=list(images)), self.assertRaises(ValueError):
                await self.offline.set_cover(self.alice.id, task["id"], images)

    async def test_deleting_task_removes_staged_cover_and_private_requires_unlock(self):
        task = await self.make()
        await self.offline.set_cover(self.alice.id, task["id"], encoded(thumb=JPEG))
        await self.offline.control(self.alice.id, task["id"], "delete")
        self.assertEqual(self.staged(task["id"]), [])
        unlocked = Scope(self.alice.bucket_id, private_access=True)
        hidden = await self.make(destination=PRIVATE_PREFIX, private_scope=unlocked)
        with self.assertRaisesRegex(ValueError, "解锁"):
            await self.offline.set_cover(self.alice.id, hidden["id"], encoded(thumb=JPEG))
        await self.offline.set_cover(self.alice.id, hidden["id"], encoded(thumb=JPEG), private_scope=unlocked)
        await self.finish(hidden["id"])
        self.assertEqual(self.thumbnails(PRIVATE_PREFIX + "clip.bin", unlocked), {"thumb"})

    async def test_last_destination_is_remembered_per_area(self):
        self.assertEqual(self.offline.last_destination(self.alice.id), {"area": "normal", "normal": "", "private": None})
        await self.make(destination="videos/2026/")
        unlocked = Scope(self.alice.bucket_id, private_access=True)
        await self.make(destination=PRIVATE_PREFIX + "相册/", private_scope=unlocked)
        self.assertEqual(self.offline.last_destination(self.alice.id),
                         {"area": "private", "normal": "videos/2026/", "private": None}, "未解锁时不返回私密路径")
        self.assertEqual(self.offline.last_destination(self.alice.id, private_scope=unlocked)["private"], PRIVATE_PREFIX + "相册/")
        await self.make(destination="videos/")
        self.assertEqual(self.offline.last_destination(self.alice.id)["area"], "normal")

    async def test_web_routes(self):
        client = Client(self.app)
        headers = await client.login("user", "alice@example.com", "alice password")
        task = await self.make(destination="music/")
        status, _, body = await client.request("GET", "/api/user/v1/downloads/destination", headers=headers)
        self.assertEqual((status, json.loads(body)["normal"]), (200, "music/"))
        payload = json.dumps({"images": encoded(thumb=JPEG)}).encode()
        status, _, body = await client.request("POST", f"/api/user/v1/downloads/{task['id']}/cover", payload, headers)
        self.assertEqual((status, json.loads(body)), (200, {"applied": False}))
        status, _, _ = await client.request("POST", f"/api/user/v1/downloads/{task['id']}/cover", payload, {"cookie": headers["cookie"]})
        self.assertEqual(status, 403, "提交封面需要 CSRF")
        status, _, body = await client.request("GET", "/api/user/v1/private/downloads/destination", headers=headers)
        self.assertEqual(status, 423, "私密位置需要解锁")


class AssistantCoverTests(unittest.IsolatedAsyncioTestCase):
    async def test_executor_passes_cover_url_to_tasks(self):
        executor = ActionExecutor.__new__(ActionExecutor)
        executor.offline = type("Offline", (), {})()
        created = []
        executor.offline.direct_ticket = lambda user_id, url, **kwargs: "ticket"
        executor.offline.create = lambda user_id, items, destination, **kwargs: created.extend(items) or []
        progress = type("Progress", (), {"cancel": False, "ok": 0, "done": 0, "fail": lambda *args: None})()
        progress.download_ids = []
        payload = {"options": {"target": "videos/"}, "items": [
            {"url": "https://example.com/a.mp4", "name": "a.mp4", "cover": "https://img.example.com/a.jpg"},
            {"url": "https://example.com/b.mp4", "name": "b.mp4"}]}
        await executor._downloads(1, "", payload, progress, None)
        self.assertEqual(created[0]["cover"], {"url": "https://img.example.com/a.jpg"})
        self.assertNotIn("cover", created[1])
