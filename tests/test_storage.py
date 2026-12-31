import asyncio
import dataclasses
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from unittest.mock import AsyncMock, MagicMock, Mock, patch

from tests.support import Client
from tgdrive.app import create_app
from tgdrive.audit import AuditLog
from tgdrive.backup_remote import RemoteBackup
from tgdrive.blobengine import BlobEngine
from tgdrive.blobstore import LocalDiskBlobStore
from tgdrive.crypto import FileKey, cipher_size, decrypt_range, encrypt_chunk, new_dek
from tgdrive.errors import IntegrityError, StorageAccessError, WrongPassphrase
from tgdrive.keystore import KeyStore
from tgdrive.maintenance import BackupService, EncryptedSnapshotStore, GarbageCollector, MaintenanceService, restore_backup
from tgdrive.metadata import Metadata
from tgdrive.objects import ObjectService, Scope
from tgdrive.telegram import TelegramError
from tgdrive.telegram.client import HttpResponse, SentDocument
from tgdrive.telegram.pool import BotPool, PoolBot
from tgdrive.telegram.reclaim import BotReclaimer
from tgdrive.telegram.store import TelegramBlobStore, TelegramRef
from tgdrive.work import TransferSlots, WorkBusyError, background_limit

# ---- crypto ----

class CryptoTests(unittest.TestCase):
    def test_frame_round_trip_and_tamper_detection(self):
        fk = FileKey(new_dek(), b"blob-1", 96)
        plain = bytes(range(251)) * 3
        encrypted, salt = encrypt_chunk(fk, plain)
        self.assertEqual(len(encrypted), cipher_size(len(plain), 96))
        for lo, hi in ((0, 0), (1, 95), (96, 200), (len(plain) - 10, len(plain) - 1)):
            start = 17 + (lo // 96) * 112
            end = min(17 + ((hi // 96) + 1) * 112, len(encrypted))
            self.assertEqual(decrypt_range(fk, salt, len(plain), encrypted[start:end], lo, hi), plain[lo:hi + 1])
        damaged = bytearray(encrypted)
        damaged[-1] ^= 1
        with self.assertRaises(IntegrityError):
            decrypt_range(fk, salt, len(plain), bytes(damaged[17:]), 0, len(plain) - 1)


class M1Tests(unittest.IsolatedAsyncioTestCase):
    async def test_out_of_order_parts_range_scrub_and_rotation(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            metadata = Metadata(root / "meta.db")
            keys = KeyStore(metadata)
            keys.initialize("old pass")
            keys.lock()
            with self.assertRaises(WrongPassphrase):
                keys.unlock("wrong")
            keys.unlock("old pass")
            engine = BlobEngine(metadata, LocalDiskBlobStore(root / "blobs"), keys.require_kek(),
                                 chunk_size=1000, frame_size=96)
            source = bytes(range(256)) * 21 + b"tail"
            blob = engine.begin_blob()
            await engine.put_part(blob, 2, source[1200:])
            await engine.put_part(blob, 1, source[:1200])
            self.assertEqual(engine.finalize(blob, [1, 2]), len(source))
            self.assertEqual(await engine.read(blob), source)
            self.assertEqual(await engine.read(blob, 37, 1700), source[37:1700])
            self.assertEqual(await engine.scrub(blob, deep=True), [])

            report = keys.rotate("old pass", "new pass")
            self.assertEqual(report.blob_count, 1)
            keys.lock()
            keys.unlock("new pass")
            engine.kek = keys.require_kek()
            self.assertEqual(await engine.read(blob), source)

    async def test_part_retry_replaces_old_ciphertext(self):
        with tempfile.TemporaryDirectory() as temp:
            metadata = Metadata(Path(temp) / "meta.db")
            keys = KeyStore(metadata)
            keys.initialize("pass")
            engine = BlobEngine(metadata, LocalDiskBlobStore(Path(temp) / "blobs"), keys.require_kek(),
                                 chunk_size=32, frame_size=8)
            blob = engine.begin_blob()
            await engine.put_part(blob, 1, b"old")
            await engine.put_part(blob, 1, b"new")
            engine.finalize(blob, [1])
            self.assertEqual(await engine.read(blob), b"new")
            self.assertEqual(len(metadata.db.execute("SELECT * FROM gc_queue").fetchall()), 1)


# ---- 下载预读流水线：顺序正确、并行度受限、中断时取消预读 ----

class SlowStore(LocalDiskBlobStore):
    """每次读取都有固定延迟，并记录同时进行的读取数。"""

    def __init__(self, root, delay: float) -> None:
        super().__init__(root)
        self.delay, self.active, self.peak, self.calls = delay, 0, 0, 0

    async def get(self, ref, start=None, end=None):
        self.calls += 1
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            await asyncio.sleep(self.delay)
            return await super().get(ref, start, end)
        finally:
            self.active -= 1


class DownloadPipelineTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.metadata = Metadata(root / "meta.db")
        keys = KeyStore(self.metadata)
        keys.initialize("pass")
        self.store = SlowStore(root / "blobs", 0.02)
        self.engine = BlobEngine(self.metadata, self.store, keys.require_kek(), chunk_size=256, frame_size=16)
        self.data = os.urandom(256 * 6 + 37)
        blob = self.engine.begin_blob()
        await self.engine.put_part(blob, 1, self.data)
        self.engine.finalize(blob, [1])
        self.blob = blob

    async def asyncTearDown(self):
        self.metadata.close()
        self.temp.cleanup()

    async def test_ranges_are_ordered_and_correct_with_read_ahead(self):
        for start, end in ((0, None), (5, 1000), (255, 257), (256 * 3, None), (len(self.data) - 1, None)):
            got = b"".join([piece async for piece in self.engine.stream(self.blob, start, end, window=64)])
            self.assertEqual(got, self.data[start:end], (start, end))

    async def test_read_ahead_overlaps_requests_but_is_bounded(self):
        self.engine.read_ahead = 2
        [piece async for piece in self.engine.stream(self.blob, window=64)]
        self.assertGreater(self.store.peak, 1)
        self.assertLessEqual(self.store.peak, 3)

    async def test_no_read_ahead_is_sequential(self):
        self.engine.read_ahead = 0
        [piece async for piece in self.engine.stream(self.blob, window=64)]
        self.assertEqual(self.store.peak, 1)

    async def test_remote_long_read_starts_small_and_short_range_stays_single(self):
        self.store.read_window = lambda ref: 128
        self.engine.read_ahead = 0
        stream = self.engine.stream(self.blob, window=64)
        try:
            self.assertEqual(await anext(stream), self.data[:64])
            self.assertEqual(await anext(stream), self.data[64:192])
        finally:
            await stream.aclose()
        calls = self.store.calls
        pieces = [piece async for piece in self.engine.stream(self.blob, 5, 105, window=64)]
        self.assertEqual(pieces, [self.data[5:105]])
        self.assertEqual(self.store.calls - calls, 1)

    async def test_aborted_remote_read_does_not_prefetch_large_windows(self):
        # 浏览器播放视频时会连发开放式 Range 并很快中断：只读了首段就中断的请求不应触发预读。
        self.store.read_window = lambda ref: 1024
        self.engine.read_ahead = 2
        stream = self.engine.stream(self.blob, window=16)
        self.assertEqual(await anext(stream), self.data[:16])
        await stream.aclose()
        self.assertEqual(self.store.calls, 1)
        # 持续读取时窗口按 4 倍放大、预读逐步加深，最终结果不变。
        calls = self.store.calls
        self.assertEqual(b"".join([piece async for piece in self.engine.stream(self.blob, window=16)]), self.data)
        self.assertGreater(self.store.peak, 1)
        self.assertLess(self.store.calls - calls, len(self.data) // 16)

    def test_telegram_transport_stops_reading_when_cancelled(self):
        import io
        import threading

        from tgdrive.telegram.client import PooledTransport
        transport = PooledTransport()
        cancel = threading.Event()
        class Response(io.BytesIO):
            def read(self, size=-1):
                cancel.set()   # 读到第一段后调用方取消
                return super().read(size)
        self.assertIsNone(transport._read_body(Response(b"x" * (PooledTransport.READ_PIECE * 4)), cancel))
        self.assertEqual(transport._read_body(io.BytesIO(b"abc"), threading.Event()), b"abc")

    async def test_global_and_bucket_limits_survive_cancellation(self):
        slots = TransferSlots(total=2, per_bucket=1, wait_seconds=0.03)
        async with slots.slot(1):
            async with slots.slot(2):
                with self.assertRaises(WorkBusyError):
                    async with slots.slot(3):
                        self.fail("超过全局上限")
                with self.assertRaises(WorkBusyError):
                    async with slots.slot(1):
                        self.fail("超过账号上限")
                async def waiting():
                    async with slots.slot(1):
                        pass
                pending = asyncio.create_task(waiting())
                await asyncio.sleep(0)
                pending.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await pending
        self.assertEqual(slots._buckets, {})
        async with slots.slot(1):
            pass

    async def test_background_reads_leave_a_slot_for_playback(self):
        # 本机缓存（后台读取）最多占「名额 - 1」路，播放和预览总能拿到剩下的一路；只有一路时不限制后台。
        slots = TransferSlots(total=3, per_bucket=3, wait_seconds=0.03)
        async with slots.slot(1, background=True), slots.slot(1, background=True):
            with self.assertRaises(WorkBusyError):
                async with slots.slot(1, background=True):
                    self.fail("后台读取占用了为播放保留的名额")
            async with slots.slot(1):
                pass
        single = TransferSlots(total=1, per_bucket=1, wait_seconds=0.03)
        async with single.slot(1, background=True):
            pass

    async def test_background_reads_keep_a_third_for_foreground_and_yield_to_waiters(self):
        # 本机缓存最多用三分之二（至少给前台留一路）；有前台读取在排队时，空出的名额先给前台，后台不能插队。
        self.assertEqual([background_limit(value) for value in (1, 2, 3, 6, 12, 16)], [1, 1, 2, 4, 8, 11])
        slots = TransferSlots(total=6, per_bucket=6, wait_seconds=0.2)
        holders = [slots.slot(1, background=True) for _ in range(4)]
        for holder in holders:
            await holder.__aenter__()
        foreground = [slots.slot(1) for _ in range(3)]
        await foreground[0].__aenter__(); await foreground[1].__aenter__()
        order = []
        async def take(background: bool):
            async with slots.slot(1, background=background):
                order.append("background" if background else "foreground")
                await asyncio.sleep(0.01)
        waiting_background = asyncio.create_task(take(True))
        await asyncio.sleep(0.01)
        waiting_foreground = asyncio.create_task(take(False))
        await asyncio.sleep(0.01)
        await holders[0].__aexit__(None, None, None)
        await waiting_foreground
        self.assertEqual(order, ["foreground"])
        for holder in holders[1:]:
            await holder.__aexit__(None, None, None)
        await waiting_background
        self.assertEqual(order, ["foreground", "background"])
        await foreground[0].__aexit__(None, None, None); await foreground[1].__aexit__(None, None, None)
        self.assertEqual(slots._buckets, {})

    async def test_uploads_do_not_take_read_slots(self):
        # 大批网页上传只受上传名额约束：读取名额被播放占满时上传照常写入，上传也不会把读取名额占满。
        self.engine.transfers = TransferSlots(total=1, per_bucket=1, wait_seconds=0.05)
        async with self.engine.transfers.slot(1):
            blob = self.engine.begin_blob()
            await self.engine.put_part(blob, 1, b"x" * 300, bucket_id=1)
            self.engine.finalize(blob, [1])
        self.engine.upload_requests.set_limit(1)
        self.engine.transfers = TransferSlots(total=1, per_bucket=1, wait_seconds=0.05)
        async with self.engine.upload_requests.slot():
            with self.assertRaises(WorkBusyError):
                await self.engine.put_part(self.engine.begin_blob(), 1, b"y", bucket_id=1)

    async def test_background_reads_skip_the_small_window_ramp(self):
        class WindowStore(SlowStore):
            def read_window(self, ref):
                return 64 * 1024
        root = Path(self.temp.name)
        store = WindowStore(root / "window-blobs", 0)
        engine = BlobEngine(self.metadata, store, self.engine.kek, chunk_size=128 * 1024, frame_size=4096)
        data = os.urandom(300 * 1024)
        blob = engine.begin_blob()
        await engine.put_part(blob, 1, data)
        engine.finalize(blob, [1])
        sizes = []
        original = store.get
        async def recording(ref, start=None, end=None):
            sizes.append((end or 0) - (start or 0))
            return await original(ref, start, end)
        store.get = recording
        # 前台（播放）从小窗口起步、逐步放大；后台整段读取（本机缓存）从 1 MiB 起步（这里后端窗口更小，直接用后端窗口）。
        self.assertEqual(b"".join([piece async for piece in engine.stream(blob, window=1024)]), data)
        foreground = sizes[:]
        sizes.clear()
        self.assertEqual(b"".join([piece async for piece in engine.stream(blob, window=1024, background=True)]), data)
        self.assertLess(foreground[0], 8 * 1024)
        self.assertGreaterEqual(sizes[0], 64 * 1024)
        self.assertLess(len(sizes), len(foreground))

    async def test_closing_stream_cancels_pending_reads(self):
        stream = self.engine.stream(self.blob, window=64)
        await anext(stream)
        await stream.aclose()
        await asyncio.sleep(0.1)
        self.assertEqual(self.store.active, 0)
        self.assertEqual(self.engine.transfers._buckets, {})
        self.assertLess(self.store.calls, len(self.data) // 64)


# ---- 存储可靠性：分段并发重传的 GC、系统小对象上限、按字节预算的巡检、凭据错误与分片缺失的区分、 ----

class FakeClient:
    def __init__(self):
        self.sent, self.deleted, self.forwarded = [], [], []
        self.next_id = 100

    async def send_document(self, chat, data, *, filename="blob.bin"):
        self.next_id += 1
        self.sent.append((chat, filename, len(data)))
        return SentDocument(self.next_id, f"fid-{self.next_id}", f"uid-{self.next_id}")

    async def delete_message(self, chat, message):
        self.deleted.append((chat, message))

    async def forward_message(self, chat, from_chat, message):
        self.next_id += 1
        self.forwarded.append((chat, from_chat, message))
        return SentDocument(self.next_id, f"new-fid-{self.next_id}", f"uid-{message}")


class Base(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, data):
        return asyncio.run(self.app.objects.put_object(self.scope, key, data))

    def gc_refs(self):
        return [row[0] for row in self.app.metadata.db.execute("SELECT blob_ref FROM gc_queue ORDER BY id")]


class ReplacePartTests(Base):
    def test_concurrent_retries_enqueue_every_replaced_ref(self):
        info = self.put("a.bin", b"payload")
        md = self.app.metadata
        chunk = md.list_chunks(info.blob_uuid)[0]
        original = chunk.blob_ref
        # 两个请求都在开始时看到 original；先完成的写入 B，后完成的写入 C。B 必须进 GC。
        md.replace_part(chunk.blob_uuid, chunk.part_no, [dataclasses.replace(chunk, blob_ref="ref-B")], [original], time.time())
        md.replace_part(chunk.blob_uuid, chunk.part_no, [dataclasses.replace(chunk, blob_ref="ref-C")], [original], time.time())
        self.assertEqual(self.gc_refs(), [original, "ref-B"])
        self.assertEqual([c.blob_ref for c in md.list_chunks(info.blob_uuid)], ["ref-C"])


class SmallObjectTests(Base):
    def test_text_assets_between_1_and_2_mib_are_stored_and_read(self):
        data = ("歌" * 600_000).encode()  # 约 1.7 MiB
        asyncio.run(self.app.objects.put_object(self.scope, "big.lrc", data, len(data), "text/plain", small=True))
        info = self.app.objects.head_object(self.scope, "big.lrc")
        self.assertEqual(asyncio.run(self.app.engine.read_small(info.blob_uuid)), data)


class ScrubBudgetTests(Base):
    def test_budget_limits_bytes_and_always_checks_one(self):
        for index in range(4):
            self.put(f"f{index}", bytes([index]) * 1000)
        scrub = self.app.maintenance.scrub
        report = asyncio.run(scrub.run_once(limit=100, budget=2500))
        self.assertEqual((report.checked, report.bytes, report.wrapped), (2, 2000, False))
        report = asyncio.run(scrub.run_once(limit=100, budget=10))
        self.assertEqual(report.checked, 1)
        report = asyncio.run(scrub.run_once(limit=100, budget=10_000))
        self.assertEqual((report.checked, report.wrapped), (1, True))

    def test_budget_comes_from_resource_settings(self):
        # 每日读取量是「下载与资源」的系统配置：0 关闭自动校验，超出范围拒绝保存。
        resources = self.app.offline.resources
        scrub = self.app.maintenance.scrub
        self.assertEqual(scrub.budget(), 2048 * 1024 ** 2)
        resources.update({"scrub_daily_mib": 256})
        self.assertEqual(scrub.budget(), 256 * 1024 ** 2)
        with self.assertRaises(ValueError):
            resources.update({"scrub_daily_mib": -1})
        resources.update({"scrub_daily_mib": 0})
        from tgdrive.maintenance import MaintenanceScheduler
        done = asyncio.run(MaintenanceScheduler(self.app.maintenance).tick())
        self.assertNotIn("scrub", done, "0 表示关闭自动校验")


class AccessErrorTests(unittest.TestCase):
    def test_403_is_access_error_not_missing_blob(self):
        class Client:
            async def get_file(self, file_id):
                from tgdrive.telegram.client import FileInfo
                return FileInfo(file_id, None, "doc/x")

            async def download_file(self, path, start=None, end=None):
                return HttpResponse(403, {}, b"")
        store = TelegramBlobStore(BotPool([PoolBot("1", Client(), -100)]))
        ref = TelegramRef("1", -100, 5, "fid").encode()
        with self.assertRaises(StorageAccessError):
            asyncio.run(store.get(ref))


class BackupBotClient(FakeClient):
    """备份 Bot 的替身：按场景返回 getMe／getChatMember。"""
    member = {"status": "administrator", "can_post_messages": True}
    bad_token = False
    missing_chat = False

    def __init__(self, token, **_):
        super().__init__()
        self.token = token

    async def get_me(self):
        from tgdrive.telegram.client import TelegramAuthError
        if self.bad_token:
            raise TelegramAuthError("Unauthorized", method="getMe", error_code=401)
        return {"id": int(self.token.split(":")[0]), "username": "my_backup_bot"}

    async def get_chat_member(self, chat, user):
        from tgdrive.telegram.client import TelegramError
        if self.missing_chat:
            raise TelegramError("Bad Request: chat not found", method="getChatMember", error_code=400)
        return dict(self.member)


TOKEN = "777000111:" + "A" * 35


class RemoteBackupTests(Base):
    def remote(self, storage=()):
        clients = []
        def factory(token, **options):
            client = BackupBotClient(token)
            clients.append(client)
            return client
        return RemoteBackup(self.app.metadata, self.app.keystore, storage_bot_ids=lambda: list(storage), client_factory=factory, part_size=1024), clients

    def test_dedicated_bot_is_checked_and_token_hidden(self):
        remote, _ = self.remote(storage=["123456"])
        with self.assertRaisesRegex(ValueError, "-100"):
            asyncio.run(remote.configure({"enabled": True, "channel": "1234567890", "keep": 3, "token": TOKEN}))
        with self.assertRaisesRegex(ValueError, "存储通道"):
            asyncio.run(remote.configure({"enabled": True, "channel": "-1001234567890", "keep": 3, "token": "123456:" + "B" * 35}))
        with self.assertRaisesRegex(ValueError, "token"):
            asyncio.run(remote.configure({"enabled": True, "channel": "-1001234567890", "keep": 3}))
        cases = [("bad_token", True, "无效"), ("missing_chat", True, "找不到频道"),
                 ("member", {"status": "member"}, "不是频道"), ("member", {"status": "administrator", "can_post_messages": False}, "发布消息")]
        for attribute, value, message in cases:
            with self.subTest(attribute=attribute), patch.object(BackupBotClient, attribute, value):
                with self.assertRaisesRegex(ValueError, message):
                    asyncio.run(remote.configure({"enabled": True, "channel": "-1001234567890", "keep": 3, "token": TOKEN}))
        status = asyncio.run(remote.configure({"enabled": True, "channel": "-1001234567890", "keep": 3, "token": TOKEN}))
        self.assertEqual((status["bot"], status["has_token"]), ("my_backup_bot", True))
        self.assertNotIn(TOKEN, json.dumps(status))
        stored = self.app.metadata.db.execute("SELECT value FROM settings WHERE key='backup.remote'").fetchone()["value"]
        self.assertNotIn("A" * 35, stored, "token 加密保存")
        # token 留空沿用已保存的；更换口令后仍能解开（keystore.rotate 重新加密）。
        asyncio.run(remote.configure({"enabled": True, "channel": "-1001234567890", "keep": 5}))
        self.app.keystore.rotate("encryption passphrase", "another passphrase 2026")
        self.assertEqual(remote._token(), TOKEN)

    def test_split_upload_and_rotation_use_backup_bot(self):
        remote, clients = self.remote()
        self.assertIsNone(asyncio.run(remote.upload(Path(self.temp.name) / "missing")))  # 未启用
        asyncio.run(remote.configure({"enabled": True, "channel": "-1002000000001", "keep": 1, "token": TOKEN}))
        backup = Path(self.temp.name) / "tgdrive-20261110-030000-1.tgdbak"
        backup.write_bytes(b"x" * 2500)
        result = asyncio.run(remote.upload(backup))
        self.assertEqual(result["parts"], 3)
        sender = clients[-1]
        self.assertEqual([name for _, name, _ in sender.sent], [f"{backup.name}.00{i}" for i in (1, 2, 3)])
        self.assertTrue(all(chat == "-1002000000001" for chat, _, _ in sender.sent))
        self.assertTrue(all(client.token == TOKEN for client in clients), "只使用备份 Bot")
        asyncio.run(remote.upload(backup))
        self.assertEqual(len(clients[-1].deleted), 3)  # 只保留 1 份：上一组分卷由备份 Bot 删除
        self.assertEqual(len(remote.items()), 1)

    def test_search_key_survives_passphrase_rotation(self):
        search = self.app.assistant.search
        search.configure({"provider": "brave", "api_key": "BSA-secret-key-123"})
        self.app.keystore.rotate("encryption passphrase", "another passphrase 2026")
        self.assertEqual(search._secret(search._stored()), "BSA-secret-key-123")


class ReclaimTests(Base):
    def test_other_bot_takes_over_chunks_and_old_message_deletion(self):
        info = self.put("a.bin", b"data")
        md = self.app.metadata
        dead = TelegramRef("1", -100, 42, "dead-fid", "uid-42").encode()
        with md.transaction() as db:
            db.execute("UPDATE chunks SET blob_ref=? WHERE blob_uuid=?", (dead, info.blob_uuid))
            db.execute("INSERT INTO gc_queue(blob_ref,enqueued_at,attempts) VALUES(?,?,8)",
                       (TelegramRef("1", -100, 7, "x").encode(), 0))
        client = FakeClient()
        pool = BotPool([PoolBot("1", FakeClient(), -100), PoolBot("2", client, -200)], min_interval=0)
        pool.set_state("1", "disabled")
        reclaimer = BotReclaimer(md, lambda: pool)
        self.assertEqual(reclaimer.pending("1"), {"chunks": 1, "gc": 1, "replicas": 0})
        result = asyncio.run(reclaimer.run_once("1"))
        self.assertEqual((result["reclaimed"], result["failed"], result["rebound_gc"], result["remaining"]), (1, 0, 1, 0))
        self.assertEqual(client.forwarded, [(-200, -100, 42)])
        new = TelegramRef.decode(md.list_chunks(info.blob_uuid)[0].blob_ref)
        self.assertEqual((new.bot, new.chat, new.file_id), ("2", -200, f"new-fid-{client.next_id}"))
        gc = [TelegramRef.decode(ref) for ref in self.gc_refs()]
        self.assertEqual(sorted((ref.bot, ref.message) for ref in gc), [("2", 7), ("2", 42)])
        attempts = md.db.execute("SELECT MAX(attempts) FROM gc_queue").fetchone()[0]
        self.assertEqual(attempts, 0)

    def test_requires_another_enabled_bot(self):
        pool = BotPool([PoolBot("1", FakeClient(), -100)])
        with self.assertRaises(ValueError):
            asyncio.run(BotReclaimer(self.app.metadata, lambda: pool).run_once("1"))


# ---- GC 失败的保留与脱敏摘要；只使用替身，不连接或创建数据库 ----

class GcFailureTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_deletion_stays_queued_while_acknowledged_deletion_leaves(self):
        metadata = SimpleNamespace(db=Mock(), transaction=MagicMock())
        metadata.db.execute.return_value.fetchall.return_value = [
            {"id": 1, "blob_ref": "already-removed"}, {"id": 2, "blob_ref": "telegram-delete-forbidden"},
            {"id": 3, "blob_ref": "permission-denied"}]
        telegram_error = "Bad Request: MESSAGE_DELETE_FORBIDDEN"
        store = SimpleNamespace(delete=AsyncMock(side_effect=[
            None, TelegramError(telegram_error, error_code=400), PermissionError("cannot delete")]))
        collector = GarbageCollector(metadata, store)
        collector.dead_count = Mock(return_value=0)
        report = await collector.run_once(limit=3)
        self.assertEqual((report.processed, report.deleted, report.failed, report.delete_forbidden), (3, 1, 2, 1))
        writes = metadata.transaction.return_value.__enter__.return_value.execute.call_args_list
        self.assertEqual(len(writes), 3)
        self.assertTrue(writes[0].args[0].startswith("DELETE FROM gc_queue"))
        self.assertEqual(writes[0].args[1], (1,))
        self.assertTrue(writes[1].args[0].startswith("UPDATE gc_queue"))
        self.assertEqual(writes[1].args[1], (telegram_error, 2))
        self.assertTrue(writes[2].args[0].startswith("UPDATE gc_queue"))
        self.assertEqual(writes[2].args[1], ("cannot delete", 3))

    async def test_summary_returns_only_fixed_reason_labels_and_counts(self):
        metadata = SimpleNamespace(db=Mock())
        metadata.db.execute.return_value.fetchall.return_value = [
            {"reason": "delete_forbidden", "count": 600, "dead": 600, "last_error": "do-not-expose-this-token"},
            {"reason": "message_missing", "count": 20, "dead": 10, "blob_ref": "private-file-reference"}]
        summary = GarbageCollector(metadata, SimpleNamespace()).failure_summary()
        self.assertEqual(sum(item["count"] for item in summary), 620)
        self.assertEqual([item["dead"] for item in summary], [600, 10])
        self.assertIn("48 小时", summary[0]["hint"])
        serialized = json.dumps(summary)
        self.assertNotIn("do-not-expose-this-token", serialized)
        self.assertNotIn("private-file-reference", serialized)
        sql, params = metadata.db.execute.call_args.args
        self.assertEqual(sql.count("?"), len(params))
        self.assertIn("GROUP BY reason", sql)
        self.assertIn("WHERE attempts>0", sql)
        self.assertIn("SUM(CASE WHEN attempts>=?", sql)
        self.assertEqual(params[-1], GarbageCollector.MAX_ATTEMPTS)


# ---- M17：维护（scrub 游标、GC 死信、清理）、加密备份与恢复、后台调度、账号与口令管理 ----

class MaintenanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.app = create_app(self.root / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.m = self.app.maintenance

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, data=b"x"):
        return asyncio.run(self.app.objects.put_object(self.scope, key, data))

    def request(self, method, path, payload=None, headers=None):
        status, response_headers, data = asyncio.run(self.client.request(
            method, path, json.dumps(payload).encode() if payload is not None else b"", headers or {}))
        return status, (json.loads(data) if data and response_headers.get("content-type", "").startswith("application/json") else data)

    def test_scrub_progresses_through_all_blobs_and_wraps(self):
        for index in range(7):
            self.put(f"f{index}", f"x{index}".encode())  # 内容不同：相同内容写入后会合并成一个 Blob
        checked = []
        for _ in range(4):
            report = asyncio.run(self.m.scrub.run_once(limit=3))
            checked.append((report.checked, report.wrapped))
        self.assertEqual(checked, [(3, False), (3, False), (1, True), (3, False)])

    def test_scrub_network_interruption_keeps_progress(self):
        from tgdrive.maintenance import ScrubInterrupted
        from tgdrive.telegram import TelegramTransientError
        for index in range(4):
            self.put(f"n{index}", f"n{index}".encode())
        order = [row["uuid"] for row in self.app.metadata.db.execute(
            "SELECT uuid FROM blobs WHERE status='complete' ORDER BY created_at, uuid")]
        real = self.app.engine.scrub
        seen = []
        down = {order[2]}

        async def flaky(uuid, deep=False):
            seen.append(uuid)
            if uuid in down:
                raise TelegramTransientError("Remote end closed connection without response")
            return await real(uuid, deep=deep)

        with mock.patch.object(self.m.scrub, "NETWORK_RETRY_DELAYS", (0, 0)), \
                mock.patch.object(self.app.engine, "scrub", side_effect=flaky):
            with self.assertRaises(ScrubInterrupted) as caught:
                asyncio.run(self.m.scrub.run_once(limit=10))
            self.assertIn("已检查 2 个文件", str(caught.exception))
            self.assertIn("Remote end closed", str(caught.exception))
            self.assertEqual(seen.count(order[2]), 3)  # 首次 + 两次等待后重试
            # 网络恢复后从中断的文件继续，不再重读前两个。
            down.clear(); seen.clear()
            report = asyncio.run(self.m.scrub.run_once(limit=10))
            self.assertEqual(seen, order[2:])
            self.assertEqual((report.checked, report.wrapped, report.bad), (2, True, []))
            # 短暂断网在重试内恢复时不算失败。
            blips = {order[0]: 1}

            async def blip(uuid, deep=False):
                if blips.get(uuid):
                    blips[uuid] -= 1
                    raise TelegramTransientError("timed out")
                return await real(uuid, deep=deep)

            with mock.patch.object(self.app.engine, "scrub", side_effect=blip):
                self.assertEqual(asyncio.run(self.m.scrub.run_once(limit=10)).checked, 4)

    def test_gc_skips_dead_entries_and_can_retry(self):
        db = self.app.metadata.db
        with self.app.metadata.transaction() as tx:
            tx.executemany("INSERT INTO gc_queue(blob_ref,enqueued_at,attempts) VALUES(?,?,?)",
                           [(f"dead-{i}", 0, GarbageCollector.MAX_ATTEMPTS) for i in range(5)])
        self.put("doomed.txt")
        asyncio.run(self.app.objects.delete_objects(self.scope, ["doomed.txt"]))
        report = asyncio.run(self.m.gc.run_once(limit=2))
        self.assertEqual((report.deleted, report.dead), (1, 5))
        self.assertEqual(db.execute("SELECT COUNT(*) FROM gc_queue WHERE blob_ref NOT LIKE 'dead-%'").fetchone()[0], 0)
        self.assertEqual(self.m.gc.retry_dead(), 5)
        self.assertEqual(self.m.gc.dead_count(), 0)

    def test_cleanup_aborts_stale_uploads_and_orphan_blobs(self):
        async def run():
            upload = await self.app.objects.create_multipart(self.scope, "big.bin")
            await self.app.objects.upload_part(self.scope, upload, 1, b"part")
            orphan = self.app.engine.begin_blob()
            await self.app.engine.put_part(orphan, 1, b"orphan")
            return upload
        upload = asyncio.run(run())
        future = time.time() + 8 * 86400
        report = self.m.cleaner.run_once(now=future)
        self.assertEqual((report.aborted_uploads, report.stale_blobs), (1, 1))
        db = self.app.metadata.db
        self.assertIsNone(db.execute("SELECT 1 FROM uploads WHERE upload_id=?", (upload,)).fetchone())
        self.assertEqual(db.execute("SELECT COUNT(*) FROM blobs WHERE status='uploading'").fetchone()[0], 0)
        self.assertGreaterEqual(db.execute("SELECT COUNT(*) FROM gc_queue").fetchone()[0], 2)
        # 新的上传不受影响。
        self.assertEqual(self.m.cleaner.run_once().aborted_uploads, 0)

    def test_backup_restore_with_passphrase_only(self):
        self.put("docs/keep.txt", b"precious")
        backup = self.m.backups.create()
        self.assertEqual([item["name"] for item in self.m.backups.list()], [backup["name"]])
        path = self.m.backups.path(str(backup["name"]))
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        with self.assertRaises(ValueError):
            EncryptedSnapshotStore.open_with_passphrase(path, "wrong passphrase!!")
        # 在全新的数据目录中恢复，然后用口令解锁并读取原文件（分片仍在原 BlobStore 中）。
        restored_dir = self.root / "restored"
        (restored_dir / "blobs").parent.mkdir(parents=True, exist_ok=True)
        import shutil
        shutil.copytree(self.root / "data" / "blobs", restored_dir / "blobs")
        restore_backup(path, "encryption passphrase", restored_dir)
        restored = create_app(restored_dir, secure_cookies=False)
        try:
            restored.keystore.unlock("encryption passphrase")
            async def read():
                _, stream = await restored.objects.get_object(self.scope, "docs/keep.txt")
                return b"".join([chunk async for chunk in stream])
            self.assertEqual(asyncio.run(read()), b"precious")
        finally:
            restored.metadata.close()
        # 再次恢复会把现有数据库移到旁边，而不是覆盖。
        restore_backup(path, "encryption passphrase", restored_dir)
        self.assertTrue(list(restored_dir.glob("meta.db.before-restore-*")))

    def test_scheduler_tick_runs_tasks_and_skips_when_locked(self):
        scheduler = self.app.scheduler
        done = asyncio.run(scheduler.tick())
        self.assertTrue({"cleanup", "gc", "scrub", "backup"} <= set(done))
        status = self.m.status()
        self.assertIn("at", status["backup"])
        # 一天内不会重复备份与 scrub。
        again = asyncio.run(scheduler.tick())
        self.assertFalse({"scrub", "backup"} & set(again))
        self.app.keystore.lock()
        self.assertEqual(asyncio.run(scheduler.tick()), {})

    def test_admin_endpoints_and_passphrase_rotation(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        self.put("a.txt", b"before rotation")
        status, body = self.request("POST", "/api/admin/v1/backups", headers=admin)
        self.assertEqual(status, 201)
        status, data = self.request("GET", f"/api/admin/v1/backups/{body['name']}", headers=admin)
        self.assertTrue(data.startswith(EncryptedSnapshotStore.MAGIC_V2))
        self.assertEqual(self.request("GET", "/api/admin/v1/backups/../meta.db", headers=admin)[0], 404)
        # 错误口令返回 400 而不是 401（401 会让前端登出）。
        status, body = self.request("POST", "/api/admin/v1/unlock", {"passphrase": "nope"}, admin)
        self.assertEqual((status, body["error"]["code"]), (400, "wrong_passphrase"))
        status, body = self.request("POST", "/api/admin/v1/passphrase",
                                    {"old_passphrase": "encryption passphrase", "new_passphrase": "a brand new passphrase"}, admin)
        self.assertEqual(status, 200, body)
        self.app.keystore.lock()
        self.app.keystore.unlock("a brand new passphrase")
        async def read():
            _, stream = await self.app.objects.get_object(self.scope, "a.txt")
            return b"".join([chunk async for chunk in stream])
        self.assertEqual(asyncio.run(read()), b"before rotation")
        # 旧备份仍需旧口令恢复。
        old_backup = self.m.backups.path(self.m.backups.list()[0]["name"])
        self.assertTrue(EncryptedSnapshotStore.open_with_passphrase(old_backup, "encryption passphrase"))

    def test_backup_keeps_pinned_version_during_rotation(self):
        entered, release = threading.Event(), threading.Event()
        connect = sqlite3.connect
        class PinnedSource:
            def __init__(self, connection):
                object.__setattr__(self, "connection", connection)
            def __getattr__(self, name):
                return getattr(self.connection, name)
            def __setattr__(self, name, value):
                setattr(self.connection, name, value)
            def backup(self, target, **options):
                entered.set()
                if not release.wait(5):
                    raise RuntimeError("备份等待超时")
                return self.connection.backup(target, **options)
        def wrapped_connect(path, *args, **kwargs):
            connection = connect(path, *args, **kwargs)
            return PinnedSource(connection) if str(path) == self.app.metadata.path else connection
        with mock.patch("tgdrive.maintenance.sqlite3.connect", side_effect=wrapped_connect), ThreadPoolExecutor() as executor:
            pending = executor.submit(self.m.backups.create)
            try:
                self.assertTrue(entered.wait(5))
                self.app.keystore.rotate("encryption passphrase", "new encryption passphrase")
            finally:
                release.set()
            backup = pending.result(timeout=5)
        path = self.m.backups.path(backup["name"])
        header, _, _ = EncryptedSnapshotStore._parse(path.read_bytes())
        plaintext = EncryptedSnapshotStore.open_with_passphrase(path, "encryption passphrase")
        restored = self.root / "pinned.db"
        restored.write_bytes(plaintext)
        database = connect(restored)
        try:
            self.assertEqual(header["key_version"], database.execute("SELECT version FROM keys").fetchone()[0])
            self.assertEqual(header["key_version"], 1)
        finally:
            database.close()

    def test_backup_streams_and_names_do_not_collide(self):
        with mock.patch.object(Path, "read_bytes", side_effect=AssertionError("不应全量读取快照")):
            first = self.m.backups.create()
            second = self.m.backups.create()
        self.assertNotEqual(first["name"], second["name"])
        self.assertEqual(len(self.m.backups.list()), 2)

    def test_backup_settings_persist_and_apply_after_successful_backup(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        self.assertEqual(self.request("GET", "/api/admin/v1/backups/settings", headers=admin), (200, {"keep": 14}))
        first, second = self.m.backups.create(), self.m.backups.create()
        self.assertEqual(self.request("POST", "/api/admin/v1/backups/settings", {"keep": 1}, admin), (200, {"keep": 1}))
        self.assertEqual(len(self.m.backups.list()), 2)
        reloaded = BackupService(self.m.snapshots, self.m.backups.directory)
        self.assertEqual(reloaded.settings(), {"keep": 1})
        with mock.patch.object(self.m.snapshots, "create", side_effect=OSError("模拟备份失败")):
            with self.assertRaises(OSError):
                self.m.backups.create()
        self.assertEqual(len(self.m.backups.list()), 2)
        status, latest = self.request("POST", "/api/admin/v1/backups", headers=admin)
        self.assertEqual(status, 201)
        self.assertEqual([item["name"] for item in self.m.backups.list()], [latest["name"]])
        for item in (first, second):
            self.assertFalse((self.m.backups.directory / item["name"]).exists())
        for value in (0, 1001, True, 1.5, "2", None):
            with self.subTest(keep=value):
                self.assertEqual(self.request("POST", "/api/admin/v1/backups/settings", {"keep": value}, admin)[0], 400)
                self.assertEqual(self.m.backups.keep, 1)
        self.assertEqual(self.request("POST", "/api/admin/v1/backups/settings", {"keep": 1000}, admin), (200, {"keep": 1000}))

    def test_backup_delete_checks_permissions_and_stays_in_backup_directory(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        user = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        backup, other = self.m.backups.create(), self.m.backups.create()
        self.assertEqual(self.request("GET", "/api/admin/v1/backups/settings", headers=user)[0], 403)
        for route, payload in (("/backups/settings", {"keep": 1}), ("/backups/delete", {"name": backup["name"]})):
            path = "/api/admin/v1" + route
            self.assertEqual(self.request("POST", path, payload, user)[0], 403)
            self.assertEqual(self.request("POST", path, payload, {"cookie": admin["cookie"]})[0], 403)
            self.assertEqual(self.request("POST", path, payload)[0], 401)
        self.assertEqual(self.m.backups.keep, 14)
        self.assertEqual(len(self.m.backups.list()), 2)
        for name in ("../meta.db", str(self.root / "data" / "meta.db"), "tgdrive-20000101-000000.tgdbak"):
            self.assertEqual(self.request("POST", "/api/admin/v1/backups/delete", {"name": name}, admin)[0], 404)
        linked = self.m.backups.directory / "tgdrive-20000101-000001.tgdbak"
        linked.symlink_to(self.root / "data" / "meta.db")
        self.assertEqual(self.request("POST", "/api/admin/v1/backups/delete", {"name": linked.name}, admin)[0], 404)
        self.assertEqual(len(self.m.backups.list()), 2)
        self.assertEqual(self.request("POST", "/api/admin/v1/backups/delete", {"name": backup["name"]}, admin),
                         (200, {"name": backup["name"]}))
        self.assertEqual(self.request("GET", f"/api/admin/v1/backups/{backup['name']}", headers=admin)[0], 404)
        self.assertEqual([item["name"] for item in self.m.backups.list()], [other["name"]])
        self.assertTrue((self.root / "data" / "meta.db").is_file())
        event = self.request("GET", "/api/admin/v1/audit?action=backup.delete", headers=admin)[1]["events"][0]
        self.assertEqual((event["target"], event["actor"], event["ok"]), (backup["name"], "admin@example.com", True))

    def test_deleting_backup_does_not_interrupt_open_download(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        backup = self.m.backups.create()
        expected = self.m.backups.path(backup["name"]).read_bytes()
        sent = []
        async def send(message):
            sent.append(message)
            if message["type"] == "http.response.start":
                status, _, _ = await self.client.request("POST", "/api/admin/v1/backups/delete",
                    json.dumps({"name": backup["name"]}).encode(), admin)
                self.assertEqual(status, 200)
        asyncio.run(self.app._backup_download(send, admin["cookie"].split("=", 1)[1], backup["name"]))
        self.assertEqual(sent[0]["status"], 200)
        self.assertEqual(b"".join(message.get("body", b"") for message in sent[1:]), expected)
        self.assertEqual(self.m.backups.list(), [])

    def test_cleanup_is_batched_and_audit_archive_is_recoverable(self):
        for _ in range(3):
            self.app.engine.begin_blob()
        future = time.time() + 8 * 86400
        self.assertEqual(self.m.cleaner.run_once(now=future, limit=2).stale_blobs, 2)
        self.assertEqual(self.m.cleaner.run_once(now=future, limit=2).stale_blobs, 1)
        audit = AuditLog(self.app.metadata)
        for _ in range(3):
            audit.record("admin.login", actor_type="admin", actor="admin", ok=True)
        result = audit.archive(self.root / "archives", self.app.keystore, days=1, now=future, limit=2)
        self.assertEqual(result["archived"], 2)
        output = self.root / "export.jsonl"
        EncryptedSnapshotStore.decrypt_to(self.root / "archives" / result["name"], output,
                                          "encryption passphrase", kind="audit-jsonl")
        self.assertEqual(len(output.read_text().splitlines()), 2)
        self.assertEqual(len(audit.list()["events"]), 1)
        with mock.patch("tgdrive.audit.os.replace", side_effect=OSError("模拟落盘失败")):
            with self.assertRaises(OSError):
                audit.archive(self.root / "archives", self.app.keystore, days=1, now=future)
        self.assertEqual(len(audit.list()["events"]), 1)

    def test_password_management(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        user = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        self.assertEqual(self.request("POST", f"/api/admin/v1/users/{self.alice.id}/password", {"password": "short"}, admin)[0], 400)
        self.assertEqual(self.request("POST", f"/api/admin/v1/users/{self.alice.id}/password", {"password": "reset by admin"}, admin)[0], 204)
        self.assertEqual(self.request("GET", "/api/user/v1/me", headers=user)[0], 401, "existing sessions must be revoked")
        asyncio.run(self.client.login("user", "alice@example.com", "reset by admin"))
        admin_id = self.app.metadata.db.execute("SELECT id FROM users WHERE role='admin'").fetchone()[0]
        self.assertEqual(self.request("POST", f"/api/admin/v1/users/{admin_id}/password", {"password": "whatever123"}, admin)[0], 403)
        status, body = self.request("POST", "/api/admin/v1/password", {"old_password": "wrong", "new_password": "new admin pass"}, admin)
        self.assertEqual(status, 400)
        self.assertEqual(self.request("POST", "/api/admin/v1/password", {"old_password": "admin password", "new_password": "new admin pass"}, admin)[0], 204)
        asyncio.run(self.client.login("admin", "admin@example.com", "new admin pass"))


# ---- maintenance_basic ----

class M7Tests(unittest.TestCase):
    def test_gc_scrub_and_encrypted_snapshot(self):
        async def run():
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                metadata = Metadata(root / "meta.db")
                keys = KeyStore(metadata)
                keys.initialize("snapshot passphrase")
                store = LocalDiskBlobStore(root / "blobs")
                engine = BlobEngine(metadata, store, keystore=keys, chunk_size=32, frame_size=8)
                objects = ObjectService(metadata, engine)
                bucket_id = objects.create_bucket("maintenance")
                maintenance = MaintenanceService(metadata, engine, store, keys)

                item = await objects.put_object(Scope(bucket_id), "healthy.txt", b"healthy")
                scrub = await maintenance.scrub.run_once(deep=True)
                self.assertEqual((scrub.checked, scrub.bad), (1, []))
                await objects.delete_objects(Scope(bucket_id), [item.key])
                gc = await maintenance.gc.run_once()
                self.assertEqual((gc.processed, gc.deleted, gc.failed), (1, 1, 0))
                self.assertEqual(metadata.db.execute("SELECT COUNT(*) FROM gc_queue").fetchone()[0], 0)

                snapshot_path = maintenance.snapshots.create(root / "backup.tgd")
                self.assertTrue(snapshot_path.is_file())
                plaintext = maintenance.snapshots.open(snapshot_path)
                self.assertTrue(plaintext.startswith(b"SQLite format 3"))
                metadata.close()

        asyncio.run(run())

    def test_asgi_maintenance_route(self):
        async def run():
            with tempfile.TemporaryDirectory() as temp:
                app = create_app(temp)
                account = app.accounts.setup("maintenance passphrase", "admin@example.com", "admin password")
                item = await app.objects.put_object(Scope(account.bucket_id), "orphan.txt", b"orphan")
                await app.objects.delete_objects(Scope(account.bucket_id), [item.key])
                session = app.accounts.login("admin@example.com", "admin password", role="admin")
                sent = []
                body = b'{"limit":10}'
                queue = [{"type": "http.request", "body": body, "more_body": False}]

                async def receive():
                    return queue.pop(0)

                async def send(message):
                    sent.append(message)

                await app({"type": "http", "method": "POST", "path": "/api/admin/v1/maintenance/gc",
                           "query_string": b"", "headers": [
                               (b"cookie", f"tg_session={session.token}".encode()),
                               (b"x-csrf-token", session.csrf_token.encode()),
                               (b"content-type", b"application/json"),
                           ]}, receive, send)
                self.assertEqual(sent[0]["status"], 200)
                self.assertIn(b'"deleted": 1', sent[-1]["body"])
                app.metadata.close()

        asyncio.run(run())
