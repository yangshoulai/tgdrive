"""双频道副本：复制、读取切换、巡检修复、删除、按文件夹、接口与转交分片。"""
import asyncio
import json
import re
import tempfile
import unittest
from pathlib import Path

from tests.test_public_links import Client
from tgdrive.app import create_app
from tgdrive.errors import NotFoundError
from tgdrive.objects import Scope
from tgdrive.telegram.client import SentDocument, TelegramAuthError, TelegramClient, TelegramError, HttpResponse
from tgdrive.telegram.pool import BotPool, PoolBot
from tgdrive.telegram.store import TelegramBlobStore, TelegramRef

TOKENS = ("111111111:" + "A" * 35, "222222222:" + "B" * 35, "333333333:" + "C" * 35)
CHANNELS = ("-1001111111", "-1002222222", "-1003333333")


class Channel:
    """假 Telegram：每个频道各有自己的消息；bots 里的 Bot 可以单独设为失效。"""

    def __init__(self):
        self.files, self.dead, self.next, self.reads = {}, set(), 0, []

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
                return await self.send_document(chat_id, source[2])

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
        self.store._telegram.RETRY_PAUSE = 0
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

    def request(self, method, path, payload=None):
        if path.endswith("/login"):
            status, headers, data = asyncio.run(self.client.request(method, path, json.dumps(
                {"username": "admin@example.com", "password": "admin password"}).encode(), {}))
            self.csrf, self.cookie = json.loads(data)["csrf_token"], re.match(r"[^;]+", headers["set-cookie"])[0]
            return status, None
        status, _, data = asyncio.run(self.client.request(method, path, json.dumps(payload).encode() if payload is not None else b"",
                                                          {"cookie": self.cookie, "x-csrf-token": self.csrf}))
        return status, json.loads(data) if data else None


if __name__ == "__main__":
    unittest.main()
