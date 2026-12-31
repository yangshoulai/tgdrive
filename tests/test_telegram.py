import asyncio
import json
import re
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from tests.support import Client, FakeTransport
from tgdrive.app import create_app
from tgdrive.blobengine import BlobEngine
from tgdrive.blobstore import LocalDiskBlobStore
from tgdrive.errors import NotFoundError
from tgdrive.keystore import KeyStore
from tgdrive.metadata import Metadata
from tgdrive.objects import ObjectService, Scope
from tgdrive.telegram import config as config_module
from tgdrive.telegram.client import HttpResponse, SentDocument, TelegramAuthError, TelegramClient, TelegramError, TelegramRateLimitError
from tgdrive.telegram.config import ConfiguredBlobStore, TelegramBotConfigStore
from tgdrive.telegram.pool import BotPool, PoolBot
from tgdrive.telegram.store import TelegramBlobStore, TelegramRef

# ---- telegram_store ----

class M2Tests(unittest.IsolatedAsyncioTestCase):
    async def test_upload_range_cache_fallback_and_delete(self):
        transport = FakeTransport(ignore_range=True)
        client = TelegramClient("123:fake", api_base="https://fake", transport=transport)
        pool = BotPool([PoolBot("b1", client, -1001)], min_interval=0)
        store = TelegramBlobStore(pool, file_path_ttl=600)
        ref = await store.put("ignored", b"0123456789")
        self.assertEqual(await store.get(ref, 2, 7), b"23456")
        self.assertEqual(transport.get_file_count, 1)
        self.assertEqual(await store.get(ref, 1, 3), b"12")
        self.assertEqual(transport.get_file_count, 1)
        await store.delete(ref)
        with self.assertRaises(Exception):
            await store.get(ref)

    async def test_range_request_and_rate_limit_classification(self):
        transport = FakeTransport()
        client = TelegramClient("123:fake", api_base="https://fake", transport=transport)
        pool = BotPool([PoolBot("b1", client, -1001)], min_interval=0)
        store = TelegramBlobStore(pool)
        ref = await store.put("ignored", b"abcdefghij")
        self.assertEqual(await store.get(ref, 3, 8), b"defgh")
        self.assertEqual(transport.get_file_count, 1)

        class RateLimited:
            async def request(self, method, url, headers, body):
                return HttpResponse(429, {}, b'{"ok":false,"error_code":429,"description":"slow","parameters":{"retry_after":2}}')

        with self.assertRaises(TelegramRateLimitError) as caught:
            await TelegramClient("123:fake", transport=RateLimited()).get_me()
        self.assertEqual(caught.exception.retry_after, 2)

    async def test_pool_reserves_each_bot_independently(self):
        clients = [TelegramClient("1:a", transport=FakeTransport()), TelegramClient("2:b", transport=FakeTransport())]
        pool = BotPool([PoolBot("a", clients[0], 1), PoolBot("b", clients[1], 2)], min_interval=0)
        selected = await asyncio.gather(pool.acquire_for_upload(), pool.acquire_for_upload())
        self.assertEqual({bot.id for bot in selected}, {"a", "b"})

    async def test_delete_recovers_when_previous_response_was_lost(self):
        class LostResponse(FakeTransport):
            async def request(self, method, url, headers, body):
                if url.endswith("/deleteMessage"):
                    if self.messages:
                        await super().request(method, url, headers, body)
                        raise OSError("删除已到达远端，但响应丢失")
                    return self._json({"ok": False, "error_code": 400,
                                       "description": "Bad Request: message to delete not found"})
                return await super().request(method, url, headers, body)
        transport = LostResponse()
        client = TelegramClient("123:fake", api_base="https://fake", transport=transport)
        store = TelegramBlobStore(BotPool([PoolBot("b1", client, -1001)], min_interval=0))
        ref = await store.put("ignored", b"data")
        with self.assertRaises(OSError):
            await store.delete(ref)
        await store.delete(ref)
        self.assertFalse(transport.messages)

    async def test_delete_preserves_permission_channel_and_endpoint_failures(self):
        for code, description in [(400, "Bad Request: message can't be deleted"),
                                  (400, "Bad Request: chat not found"), (401, "Unauthorized"),
                                  (403, "Forbidden: bot was kicked from the channel"), (404, "Not Found"),
                                  (500, "message to delete not found")]:
            with self.subTest(code=code, description=description):
                class FailingDelete(FakeTransport):
                    async def request(self, method, url, headers, body):
                        if url.endswith("/deleteMessage"):
                            return self._json({"ok": False, "error_code": code, "description": description})
                        return await super().request(method, url, headers, body)
                client = TelegramClient("123:fake", api_base="https://fake", transport=FailingDelete())
                store = TelegramBlobStore(BotPool([PoolBot("b1", client, -1001)], min_interval=0))
                ref = await store.put("ignored", b"data")
                with self.assertRaises(TelegramError):
                    await store.delete(ref)

    async def test_upload_retries_rejected_chunk_with_single_bot(self):
        # 大文件有几百个分片：Telegram 偶发的 400 类拒绝要在同一个 Bot 上稍后重试，不能让整个文件失败。
        class FlakyUpload(FakeTransport):
            rejected = 0

            async def request(self, method, url, headers, body):
                if url.endswith("/sendDocument") and not self.rejected:
                    self.rejected += 1
                    return self._json({"ok": False, "error_code": 400, "description": "Bad Request: something went wrong"})
                return await super().request(method, url, headers, body)

        transport = FlakyUpload()
        pool = BotPool([PoolBot("b1", TelegramClient("123:fake", api_base="https://fake", transport=transport), -1001)], min_interval=0)
        store = TelegramBlobStore(pool)
        store.RETRY_PAUSE = 0
        ref = await store.put("ignored", b"payload")
        self.assertEqual(transport.rejected, 1)
        self.assertEqual(await store.get(ref), b"payload")

    async def test_upload_gives_up_after_repeated_rejections(self):
        class Rejecting(FakeTransport):
            calls = 0

            async def request(self, method, url, headers, body):
                if url.endswith("/sendDocument"):
                    self.calls += 1
                    return self._json({"ok": False, "error_code": 400, "description": "Bad Request: chat not found"})
                return await super().request(method, url, headers, body)

        transport = Rejecting()
        pool = BotPool([PoolBot("b1", TelegramClient("123:fake", api_base="https://fake", transport=transport), -1001)], min_interval=0)
        pool.BASE_COOLDOWN = 0  # 连续失败后的冷却（15 秒）在测试里不等待
        store = TelegramBlobStore(pool)
        store.RETRY_PAUSE = 0
        with self.assertRaises(TelegramError) as caught:
            await store.put("ignored", b"payload")
        self.assertEqual(caught.exception.error_code, 400)
        self.assertEqual(transport.calls, store.MAX_UPLOAD_ATTEMPTS)


# ---- M15：Telegram 读写路径缓存、file_path LRU、失败退避与 Bot 健康检查 ----

TOKEN_A = "1000001:" + "a" * 30
TOKEN_B = "1000002:" + "b" * 30


class FlakyTransport(FakeTransport):
    """sendDocument 返回 5xx，用于验证换 Bot 重试与冷却。"""

    async def request(self, method, url, headers, body):
        if url.endswith("/sendDocument"):
            return HttpResponse(502, {}, json.dumps({"ok": False, "error_code": 502, "description": "bad gateway"}).encode())
        return await super().request(method, url, headers, body)


class TelegramPathTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.metadata = Metadata(root / "meta.db")
        self.keys = KeyStore(self.metadata)
        self.keys.initialize("pass")
        self.config = TelegramBotConfigStore(self.metadata, self.keys)
        self.transport = FakeTransport()
        self.built = 0

        def client_factory(token, **kwargs):
            self.built += 1
            return TelegramClient(token, transport=self.transport)
        patcher = mock.patch.object(config_module, "TelegramClient", side_effect=client_factory)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.store = ConfiguredBlobStore(self.metadata, self.keys, LocalDiskBlobStore(root / "blobs"), self.config)

    async def asyncTearDown(self):
        self.metadata.close()
        self.temp.cleanup()

    async def test_reads_reuse_one_store_and_file_path_cache(self):
        bot = self.config.create("main", TOKEN_A, "-1001234567")
        ref = await self.store.put("k", b"hello world")
        for _ in range(5):
            self.assertEqual(await self.store.get(ref, 0, 5), b"hello")
        self.assertEqual(self.built, 1, "token must be decrypted and client built once")
        self.assertEqual(self.transport.get_file_count, 1, "file_path cache must survive across reads")
        # 停用的 Bot 不再上传，但旧数据仍可读取；配置变化时只重建一次。
        self.config.set_status(int(bot["id"]), "disabled")
        self.assertEqual(await self.store.get(ref), b"hello world")
        local_ref = await self.store.put("k2", b"local")
        self.assertIsNone(ConfiguredBlobStore._telegram_bot_id(local_ref))
        self.assertEqual(self.built, 2)
        # 锁定后丢弃内存中的客户端（含 token）。
        self.keys.lock()
        self.assertIsNone(self.store._build())
        self.assertIsNone(self.store._telegram)

    async def test_file_path_cache_is_bounded(self):
        pool = BotPool([PoolBot("1", TelegramClient("1:x", transport=self.transport), -1001)], min_interval=0)
        store = TelegramBlobStore(pool, max_cached_paths=3)
        refs = [await store.put(f"k{index}", f"data{index}".encode()) for index in range(6)]
        for ref in refs:
            await store.get(ref)
        self.assertEqual(len(store._file_cache), 3)
        self.assertEqual([key[1] for key in store._file_cache], [TelegramRef.decode(ref).file_id for ref in refs[-3:]])

    async def test_channel_usage_counts_encrypted_chunks_without_duplicate_copies(self):
        first = self.config.create("first", TOKEN_A, "-1001234567")
        engine = BlobEngine(self.metadata, self.store, keystore=self.keys, chunk_size=8, frame_size=4)
        objects = ObjectService(self.metadata, engine)
        scope = Scope(objects.create_bucket("usage-test"))
        item = await objects.put_object(scope, "a.bin", b"0123456789")
        chunks = self.metadata.list_chunks(item.blob_uuid)
        expected = {"chunk_count": 2, "stored_bytes": sum(chunk.cipher_size for chunk in chunks)}
        self.assertEqual(self.config.storage_usage(), {str(first["id"]): expected})
        self.assertGreater(expected["stored_bytes"], item.size)
        await objects.copy_object(scope, "a.bin", scope, "copy.bin")
        self.assertEqual(self.config.storage_usage()[str(first["id"])], expected)
        self.config.set_status(int(first["id"]), "disabled")
        second = self.config.create("second", TOKEN_B, "-1007654321")
        second_item = await objects.put_object(scope, "b.bin", b"new")
        second_size = sum(chunk.cipher_size for chunk in self.metadata.list_chunks(second_item.blob_uuid))
        self.assertEqual(self.config.storage_usage()[str(second["id"])], {"chunk_count": 1, "stored_bytes": second_size})
        self.assertEqual(self.config.storage_usage()[str(first["id"])], expected)
        self.config.set_status(int(second["id"]), "disabled")
        await objects.put_object(scope, "local.bin", b"local")
        self.assertEqual(sum(value["chunk_count"] for value in self.config.storage_usage().values()), 3)
        await objects.trash(scope, ["a.bin"])
        self.assertEqual(self.config.storage_usage()[str(first["id"])], expected)
        await objects.delete_objects(scope, ["copy.bin"])
        self.assertEqual(self.config.storage_usage()[str(first["id"])], expected)

    async def test_failed_bot_is_retried_on_another_and_cooled_down(self):
        flaky = PoolBot("bad", TelegramClient("1:x", transport=FlakyTransport()), -1001)
        good = PoolBot("good", TelegramClient("2:y", transport=self.transport), -1002)
        pool = BotPool([flaky, good], min_interval=0)
        store = TelegramBlobStore(pool)
        for index in range(6):
            ref = await store.put(f"k{index}", b"x")
            self.assertEqual(TelegramRef.decode(ref).bot, "good")
        self.assertGreaterEqual(flaky.failures, BotPool.FAILURE_THRESHOLD)
        self.assertGreater(flaky.cooldown_until, 0)
        self.assertEqual(good.failures, 0)

    async def test_all_bots_cooling_waits_until_available(self):
        bot = PoolBot("cooling", TelegramClient(TOKEN_A, transport=self.transport), "-1001", cooldown_until=130)
        pool = BotPool([bot], min_interval=1)
        with mock.patch("tgdrive.telegram.pool.time.monotonic", return_value=100), mock.patch("tgdrive.telegram.pool.asyncio.sleep", new_callable=mock.AsyncMock) as sleep:
            self.assertIs(await pool.acquire_for_upload(), bot)
            sleep.assert_awaited_once_with(30)

    async def test_download_retries_transient_failure(self):
        client = TelegramClient(TOKEN_A, transport=self.transport)
        store = TelegramBlobStore(BotPool([PoolBot("main", client, "-1001")], min_interval=0))
        ref = await store.put("file", b"keep range")
        download = client.download_file
        calls = 0
        async def flaky(*args):
            nonlocal calls
            calls += 1
            if calls < 3:
                return HttpResponse(502, {}, b"")
            return await download(*args)
        with mock.patch.object(client, "download_file", side_effect=flaky), mock.patch("tgdrive.telegram.store.asyncio.sleep", new_callable=mock.AsyncMock) as sleep:
            self.assertEqual(await store.get(ref, 0, 4), b"keep")
            self.assertEqual(calls, 3)
            self.assertEqual(sleep.await_count, 2)

    async def test_health_check_records_status(self):
        bot = self.config.create("main", TOKEN_A, "-1001234567")

        def responder(member):
            async def request(method, url, headers, body):
                if url.endswith("/getMe"):
                    return FakeTransport._json({"ok": True, "result": {"id": 42}})
                if url.endswith("/getChatMember"):
                    return FakeTransport._json({"ok": True, "result": member})
                if url.endswith("/getChat"):
                    return FakeTransport._json({"ok": True, "result": {"id": -1001234567}})
                raise AssertionError(url)
            return mock.Mock(request=request)

        cases = [({"status": "administrator", "can_post_messages": True}, True, "ok"),
                 ({"status": "member"}, False, "管理员"),
                 ({"status": "administrator", "can_post_messages": False}, False, "发布消息")]
        for member, ok, text in cases:
            result = await self.config.check(int(bot["id"]), TelegramClient(TOKEN_A, transport=responder(member)))
            self.assertEqual(result["ok"], ok)
            self.assertIn(text, result["status"])
            row = self.config.list()[0]
            self.assertEqual(row["last_check_status"], result["status"])
            self.assertIsNotNone(row["last_check_at"])

        async def unauthorized(method, url, headers, body):
            return HttpResponse(401, {}, json.dumps({"ok": False, "error_code": 401, "description": "Unauthorized"}).encode())
        result = await self.config.check(int(bot["id"]), TelegramClient(TOKEN_A, transport=mock.Mock(request=unauthorized)))
        self.assertIn("token", result["status"])


# ---- 双频道副本：复制、读取切换、巡检修复、删除、按文件夹、接口与转交分片 ----

TOKENS = ("111111111:" + "A" * 35, "222222222:" + "B" * 35, "333333333:" + "C" * 35)
CHANNELS = ("-1001111111", "-1002222222", "-1003333333")


class Channel:
    """假 Telegram：每个频道各有自己的消息；bots 里的 Bot 可以单独设为失效。"""

    def __init__(self):
        self.files, self.dead, self.next, self.reads = {}, set(), 0, []
        self.chats = {}  # 用户名 → 数字频道 ID
        self.refuse = set()  # 能读、但不能往频道里写的 Bot

    def client(self, bot):
        world = self

        class Fake(TelegramClient):
            def __init__(self):
                self.bot = bot

            def check(self):
                if self.bot in world.dead:
                    raise TelegramAuthError("Unauthorized", error_code=401)

            async def send_document(self, chat_id, data, *, filename="x"):
                self.check()
                if self.bot in world.refuse:
                    raise TelegramError("Bad Request: not enough rights to send documents", error_code=400)
                world.next += 1
                world.files[f"{self.bot}/{world.next}"] = (str(chat_id), world.next, bytes(data))
                return SentDocument(world.next, f"{self.bot}/{world.next}", f"u{world.next}")

            async def get_file(self, file_id):
                self.check()
                if file_id not in world.files:
                    raise TelegramError("Bad Request: wrong file_id", error_code=400)
                return type("Info", (), {"file_path": file_id})()

            async def download_file(self, path, start=None, end=None):
                world.reads.append(self.bot)
                if self.bot in world.dead:
                    return HttpResponse(401, {}, b"")
                if path not in world.files:
                    return HttpResponse(404, {}, b"")
                data = world.files[path][2]
                return HttpResponse(206 if start is not None else 200, {"Content-Range": "x"}, data[start:end])

            async def forward_message(self, chat_id, from_chat_id, message_id):
                self.check()
                source = next((item for item in world.files.values() if item[1] == message_id), None)
                if source is None:
                    raise TelegramError("Bad Request: message to forward not found", error_code=400)
                sent = await self.send_document(chat_id, source[2])
                return SentDocument(sent.message_id, sent.file_id, f"u{message_id}")  # 转发后仍是同一个文件

            async def get_chat(self, chat_id):
                self.check()
                if chat_id not in world.chats:
                    raise TelegramError("Bad Request: chat not found", error_code=400)
                return {"id": world.chats[chat_id]}

            async def delete_message(self, chat_id, message_id):
                self.check()
                for key, item in list(world.files.items()):
                    if item[:2] == (str(chat_id), message_id):
                        del world.files[key]
                        return
                raise TelegramError("Bad Request: message to delete not found", error_code=400)
        return Fake()


class ReplicaTests(unittest.TestCase):
    BOTS = 2

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.admin = self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.scope, self.client = Scope(self.admin.bucket_id), Client(self.app)
        self.app.engine.chunk_size = 1000
        self.world = Channel()
        self.store = self.app.engine.store
        self.replicator = self.app.replicator
        self.replicator.YIELD_SECONDS = 0
        for index in range(self.BOTS):
            self.app.telegram_bots.create(f"b{index + 1}", TOKENS[index], CHANNELS[index])
        self.connect()

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def connect(self):
        bots = self.app.telegram_bots.list()
        self.store._telegram = TelegramBlobStore(BotPool(
            [PoolBot(str(row["id"]), self.world.client(str(row["id"])), row["channel_id"],
                     "enabled" if row["status"] == "active" else "disabled") for row in bots], min_interval=0))
        self.store._telegram.RETRY_PAUSE = self.store._telegram.pool.BASE_COOLDOWN = 0
        self.store._signature = tuple((int(row["id"]), str(row["status"]), str(row["channel_id"])) for row in bots)

    def put(self, key, data=b"x" * 2500):
        return asyncio.run(self.app.objects.put_object(self.scope, key, data))

    def read(self, key):
        async def run():
            info, stream = await self.app.objects.get_object(self.scope, key)
            return b"".join([part async for part in stream])
        return asyncio.run(run())

    def copy_all(self):
        async def run():
            copied = 0
            while True:
                result = await self.replicator.run_once()
                copied += result["copied"]
                if self.replicator._cursor is None:
                    return copied
        return asyncio.run(run())

    def refs(self, table="chunks"):
        return [TelegramRef.decode(row[0]) for row in self.app.metadata.db.execute(f"SELECT blob_ref FROM {table} ORDER BY blob_uuid,part_no,sub_idx")]

    def lose(self, refs):
        for ref in refs:
            del self.world.files[ref.file_id]
        self.store._telegram._file_cache.clear()

    def test_copies_go_to_the_other_channel_and_reads_fall_back(self):
        self.put("a.bin")
        self.replicator.configure(True, "all")
        self.assertEqual(self.copy_all(), 3)
        self.assertEqual(self.copy_all(), 0)
        for main, copy in zip(self.refs(), self.refs("chunk_replicas")):
            self.assertNotEqual(str(main.chat), str(copy.chat))
        self.lose(self.refs())
        self.assertEqual(self.read("a.bin"), b"x" * 2500)
        # 读取时发现的坏分片由后台核对后换成副本，再补一份新的。
        self.assertEqual(len(self.app.engine.suspects), 3)
        old = {ref.file_id for ref in self.refs("chunk_replicas")}
        self.assertEqual(self.copy_all(), 3)
        self.assertEqual({ref.file_id for ref in self.refs()}, old)
        self.assertEqual(len(self.refs("chunk_replicas")), 3)
        self.assertEqual(self.app.engine.suspects, {})

    def test_dead_bot_reads_replicas_without_hammering_it(self):
        info = self.put("a.bin", bytes(range(250)) * 10)
        self.replicator.configure(True, "all")
        self.copy_all()
        self.world.dead.add("1")
        self.assertEqual(self.read("a.bin"), bytes(range(250)) * 10)
        self.assertEqual(self.app.engine.suspects, {}, "整个通道失效时不逐个判为损坏")
        self.assertIn("bot:1", self.app.engine._unreadable)
        self.assertTrue(info)
        # 两份都读不到时报告原来的错误。
        self.world.dead.add("2")
        with self.assertRaises(Exception):
            self.read("a.bin")

    def test_scrub_repairs_main_copy_and_replaces_bad_replica(self):
        self.put("a.bin")
        self.replicator.configure(True, "all")
        self.copy_all()
        mains, copies = self.refs(), self.refs("chunk_replicas")
        chat, message, _ = self.world.files[mains[0].file_id]
        self.world.files[mains[0].file_id] = (chat, message, b"damaged")
        self.lose([copies[1]])
        report = asyncio.run(self.app.maintenance.scrub.run_once())
        self.assertEqual((report.bad, report.repaired), ([], 1))
        self.assertEqual(self.refs()[0].file_id, copies[0].file_id)
        self.assertEqual(len(self.refs("chunk_replicas")), 1)
        self.assertEqual(self.copy_all(), 2)
        self.assertEqual(self.read("a.bin"), b"x" * 2500)

    def test_scrub_without_replica_still_reports_damage(self):
        self.put("a.bin")
        self.lose([self.refs()[0]])
        report = asyncio.run(self.app.maintenance.scrub.run_once())
        self.assertEqual((len(report.bad), report.repaired), (1, 0))
        with self.assertRaises(NotFoundError):
            self.read("a.bin")

    def test_deleting_a_file_deletes_both_copies(self):
        self.put("a.bin")
        self.replicator.configure(True, "all")
        self.copy_all()
        self.assertEqual(len(self.world.files), 6)
        asyncio.run(self.app.objects.delete_objects(self.scope, ["a.bin"]))
        self.assertEqual(self.refs("chunk_replicas"), [])
        asyncio.run(self.app.maintenance.gc.run_once())
        self.assertEqual(self.world.files, {})

    def test_replica_written_after_the_file_is_deleted_goes_to_gc(self):
        info = self.put("a.bin", b"small")
        chunk = self.app.metadata.list_chunks(info.blob_uuid)[0]
        asyncio.run(self.app.objects.delete_objects(self.scope, ["a.bin"]))
        self.assertFalse(self.app.metadata.add_replica(chunk, "late", 1))
        self.assertIn("late", [row[0] for row in self.app.metadata.db.execute("SELECT blob_ref FROM gc_queue")])

    def test_folder_mode_follows_moves_and_skips_other_files(self):
        self.put("重要/a.bin", b"a" * 10)
        self.put("其他/b.bin", b"b" * 10)
        self.request("POST", "/api/auth/v1/login")
        self.assertEqual(self.request("POST", "/api/user/v1/replica-folders", {"path": "重要/", "enabled": True})[0], 400)
        status, value = self.request("POST", "/api/admin/v1/replicas", {"enabled": True, "mode": "folders"})
        self.assertEqual((status, value["channels"], value["mode"]), (200, 2, "folders"))
        self.assertEqual(self.copy_all(), 0)
        status, value = self.request("POST", "/api/user/v1/replica-folders", {"path": "重要/", "enabled": True})
        self.assertEqual((status, value["paths"]), (200, ["重要/"]))
        self.assertEqual(self.request("POST", "/api/user/v1/replica-folders", {"path": "重要/子/", "enabled": True})[0], 400)
        self.assertEqual(self.copy_all(), 1)
        self.assertEqual(self.request("POST", "/api/user/v1/move", {"from": "重要/", "to": "归档/重要/"})[0], 200)
        self.assertEqual(self.request("GET", "/api/user/v1/replica-folders")[1]["paths"], ["归档/重要/"])
        self.replicator._summary = None
        status, value = self.request("GET", "/api/admin/v1/replicas")
        self.assertEqual((value["total"], value["copied"], value["pending_bytes"]), (1, 1, 0))

    def test_enabling_needs_two_channels(self):
        self.app.telegram_bots.set_status(2, "disabled")
        self.connect()
        with self.assertRaisesRegex(ValueError, "两个"):
            self.replicator.configure(True, "all")

    def test_local_files_are_copied_to_telegram(self):
        self.app.telegram_bots.set_status(1, "disabled"); self.app.telegram_bots.set_status(2, "disabled"); self.connect()
        self.put("local.bin", b"local")
        self.app.telegram_bots.set_status(1, "active"); self.app.telegram_bots.set_status(2, "active"); self.connect()
        self.replicator.configure(True, "all")
        self.assertEqual(self.copy_all(), 1)
        for path in (Path(self.temp.name) / "data" / "blobs").rglob("*"):
            if path.is_file():
                path.unlink()
        self.assertEqual(self.read("local.bin"), b"local")

    def test_reclaim_uses_replica_when_no_third_channel(self):
        self.put("a.bin")
        self.replicator.configure(True, "all")
        self.copy_all()
        self.world.dead.add("1")
        self.app.telegram_bots.set_status(1, "disabled")
        self.connect()
        self.request("POST", "/api/auth/v1/login")
        status, pending = self.request("GET", "/api/admin/v1/bots/1/reclaim")
        self.assertEqual((status, pending["chunks"] + pending["replicas"]), (200, 3))
        status, result = self.request("POST", "/api/admin/v1/bots/1/reclaim", {})
        self.assertEqual((status, result["failed"], result["remaining"]), (200, 0, 0))
        self.assertEqual({ref.bot for ref in self.refs()}, {"2"})
        self.assertEqual(self.read("a.bin"), b"x" * 2500)

    def add_bot(self, channel):
        index = len(self.app.telegram_bots.list()) + 1
        bot = self.app.telegram_bots.create(f"b{index}", f"{index}" * 9 + ":" + "Z" * 35, channel)
        self.connect()
        return str(bot["id"])

    def only(self, *active):
        """只启用这几个 Bot。"""
        for row in self.app.telegram_bots.list():
            self.app.telegram_bots.set_status(row["id"], "active" if str(row["id"]) in active else "disabled")
        self.connect()

    def places(self):
        known = self.store.places()
        return [(known[main.bot], known[copy.bot]) for main, copy in zip(self.refs(), self.refs("chunk_replicas"))]

    def test_one_dead_channel_does_not_block_the_others(self):
        third = self.add_bot(CHANNELS[2])
        for bot_id in ("1", "2", third):
            self.only(bot_id)
            self.put(f"{bot_id}.bin", bot_id.encode() * 900)
        self.only("1", "2", third)
        self.replicator.configure(True, "all")
        self.world.dead.add("1")
        self.assertEqual(self.copy_all(), 2, "其他通道的分片照常复制")
        status = asyncio.run(self.replicator.status())
        self.assertEqual((status["copied"], status["total"], status["error"]), (2, 3, None))
        self.assertEqual([(item["name"], item["action"], "token" in item["reason"], item["retry_at"] > 0) for item in status["paused"]], [("b1", "both", True, True)])
        reads = len(self.world.reads)
        self.assertEqual(self.copy_all(), 0)
        self.assertEqual(len(self.world.reads), reads, "没到重试时间不再请求这个通道")
        # 通道恢复后自动补齐，失败记录清除。
        self.world.dead.clear()
        self.replicator._paused["bot:1"]["retry_at"] = 0
        self.replicator._refused.clear()
        self.assertEqual(self.copy_all(), 1)
        self.assertEqual(self.replicator._paused, {})

    def paused(self):
        return [(item["name"], item["action"]) for item in asyncio.run(self.replicator.status())["paused"]]

    def test_write_failure_pauses_the_refusing_channel_only(self):
        for bot_id in ("1", "2"):
            self.only(bot_id)
            self.put(f"{bot_id}.bin", bot_id.encode() * 900)
        self.only("1", "2")
        self.replicator.configure(True, "all")
        self.world.refuse.add("2")
        self.assertEqual(self.copy_all(), 1, "写不了的通道仍可以读，里面的分片照常复制到别处")
        self.assertEqual(self.paused(), [("b2", "write")], "故障记在拒绝写入的通道上，不是分片所在的通道")
        reads = len(self.world.reads)
        self.assertEqual(self.copy_all(), 0)
        self.assertEqual(len(self.world.reads), reads, "没有能写的通道时不反复下载")
        # 有别的通道可写时直接用它；坏的通道仍然标出来。
        self.add_bot(CHANNELS[2])
        self.assertEqual(self.copy_all(), 1)
        self.assertEqual(self.paused(), [("b2", "write")])
        self.only("1", "2")
        self.put("new.bin", b"n" * 900)
        self.world.refuse.clear()
        self.replicator._refused["2"]["retry_at"] = 0
        self.assertEqual(self.copy_all(), 1)
        self.assertEqual(self.paused(), [])

    def test_refusal_is_recorded_even_when_another_channel_accepts(self):
        self.only("1")
        self.put("a.bin", b"x" * 5000)
        self.only("1", "2")
        self.add_bot(CHANNELS[2])
        self.replicator.configure(True, "all")
        self.world.refuse.add("2")
        self.assertEqual(self.copy_all(), 5)
        self.assertEqual(self.paused(), [("b2", "write")])

    def test_dead_channel_backs_off_and_does_not_block_suspects(self):
        self.only("1")
        self.put("a.bin")
        self.only("1", "2")
        self.replicator.configure(True, "all")
        self.world.dead.add("1")
        delays = []
        for _ in range(4):
            before = time.time()
            self.copy_all()
            delays.append(round(self.replicator._paused["bot:1"]["retry_at"] - before))
            self.replicator._paused["bot:1"]["retry_at"] = 0
        self.assertEqual(delays, [30, 120, 600, 600])
        self.app.engine.suspects[next((c.blob_uuid, c.part_no, c.sub_idx) for c in self.replicator._candidates("all", None, []))] = None
        self.copy_all()
        self.assertEqual(len(self.app.engine.suspects), 1, "通道读不了时不判断分片好坏，也不中断整轮")

    def test_same_channel_written_differently_counts_once(self):
        self.only()
        first, second = self.add_bot("@SameChannel"), self.add_bot("@samechannel")
        with self.assertRaisesRegex(ValueError, "核实"):
            asyncio.run(self.replicator.aconfigure(True, "all"))
        self.world.chats = {"@SameChannel": -1001111111, "@samechannel": -1001111111}
        with self.assertRaisesRegex(ValueError, "两个"):
            asyncio.run(self.replicator.aconfigure(True, "all"))
        self.only("1", first, second)
        self.assertEqual(self.replicator.channels(), 1, "数字 ID 与用户名是同一个频道")
        self.only("1", "2", first)
        asyncio.run(self.replicator.aconfigure(True, "all"))
        self.put("a.bin")
        self.assertEqual(self.copy_all(), 3)
        self.assertTrue(all(main != copy for main, copy in self.places()), self.places())

    def test_existing_copies_in_one_channel_are_moved_apart(self):
        twin = self.add_bot(CHANNELS[0])
        self.only("1")
        self.put("a.bin")
        # 旧版本留下的：第二份写在同一个频道的另一个 Bot 名下。
        for chunk in self.app.metadata.list_chunks(self.app.metadata.db.execute("SELECT blob_uuid FROM chunks").fetchone()[0]):
            pool = self.store.pool()
            sent = asyncio.run(pool.get(twin).client.send_document(CHANNELS[0], self.world.files[TelegramRef.decode(chunk.blob_ref).file_id][2]))
            self.app.metadata.add_replica(chunk, TelegramRef(twin, CHANNELS[0], sent.message_id, sent.file_id, sent.file_unique_id).encode(), 1)
        self.only("1", "2", twin)
        self.replicator.configure(True, "all")
        status = asyncio.run(self.replicator.status())
        self.assertEqual((status["copied"], status["together"], status["total"]), (0, 3, 3))
        self.request("POST", "/api/auth/v1/login")
        asyncio.run(self.replicator._locate("all"))
        self.assertEqual(self.request("GET", "/api/admin/v1/replicas/accounts")[1]["accounts"],
                         [{"username": "admin@example.com", "files": 1, "bytes": status["bytes"], "unreadable": 0}])
        self.assertEqual(self.copy_all(), 3)
        self.assertEqual(self.places(), [(CHANNELS[0], CHANNELS[1])] * 3)
        asyncio.run(self.app.maintenance.gc.run_once())
        self.assertEqual(len(self.world.files), 6, "换掉的副本由 GC 删除")
        self.assertEqual(self.copy_all(), 0)

    def test_reclaim_avoids_every_bot_in_the_replica_channel(self):
        twin = self.add_bot(CHANNELS[1])
        third = self.add_bot(CHANNELS[2])
        self.only("1")
        self.put("a.bin")
        self.only("1", "2")
        self.replicator.configure(True, "all")
        self.copy_all()
        self.world.dead.add("1")
        self.only("2", twin, third)
        self.request("POST", "/api/auth/v1/login")
        status, result = self.request("POST", "/api/admin/v1/bots/1/reclaim", {})
        self.assertEqual((status, result["reclaimed"], result["failed"]), (200, 3, 0), result)
        self.assertEqual(self.places(), [(CHANNELS[2], CHANNELS[1])] * 3)

    def test_reclaim_keeps_the_reference_when_only_the_replica_channel_is_left(self):
        twin = self.add_bot(CHANNELS[1])
        self.only("1")
        self.put("a.bin")
        self.only("1", "2")
        self.replicator.configure(True, "all")
        self.copy_all()
        before, copies = self.refs(), self.refs("chunk_replicas")
        self.lose(copies)
        self.world.dead.add("1")
        self.only("2", twin)
        sent = len(self.world.files)
        self.request("POST", "/api/auth/v1/login")
        status, result = self.request("POST", "/api/admin/v1/bots/1/reclaim", {})
        self.assertEqual((status, result["reclaimed"], result["failed"], result["remaining"]), (200, 0, 3, 3), result)
        self.assertIn("第三个频道", result["errors"][0]["reason"])
        self.assertEqual((self.refs(), len(self.world.files)), (before, sent), "原来的记录不变，也没有转发到副本所在的频道")
        # 加上第三个频道后可以继续转交。
        third = self.add_bot(CHANNELS[2])
        self.only("2", twin, third)
        status, result = self.request("POST", "/api/admin/v1/bots/1/reclaim", {})
        self.assertEqual((result["reclaimed"], result["remaining"]), (3, 0), result)
        self.assertEqual({self.store.places()[ref.bot] for ref in self.refs()}, {CHANNELS[2]})

    def test_new_file_wakes_the_idle_loop(self):
        async def run():
            self.replicator.START_DELAY = self.replicator.MERGE_SECONDS = 0.01
            self.replicator.configure(True, "all")
            self.replicator.start()
            try:
                for _ in range(500):
                    if self.replicator.checked_at:
                        break
                    await asyncio.sleep(0.01)
                await self.app.objects.put_object(self.scope, "a.bin", b"x" * 900)
                for _ in range(500):
                    if self.refs("chunk_replicas"):
                        return True
                    await asyncio.sleep(0.01)
            finally:
                await self.replicator.stop()
        self.assertTrue(asyncio.run(run()), "不必等满 5 分钟")

    def request(self, method, path, payload=None):
        if path.endswith("/login"):
            status, headers, data = asyncio.run(self.client.request(method, path, json.dumps(
                {"username": "admin@example.com", "password": "admin password"}).encode(), {}))
            self.csrf, self.cookie = json.loads(data)["csrf_token"], re.match(r"[^;]+", headers["set-cookie"])[0]
            return status, None
        status, _, data = asyncio.run(self.client.request(method, path, json.dumps(payload).encode() if payload is not None else b"",
                                                          {"cookie": self.cookie, "x-csrf-token": self.csrf}))
        return status, json.loads(data) if data else None
