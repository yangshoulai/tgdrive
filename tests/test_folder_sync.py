"""文件夹同步的服务器接口（docs/folder-sync-design.md §9）：清单、变更、按版本删除与带条件的写入。"""
import asyncio
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from urllib.parse import quote

from tests.test_public_links import Client
from tgdrive.app import create_app
from tgdrive.fingerprint import BlockHasher, combine
from tgdrive.metadata import Metadata
from tgdrive.objects import Scope

API = "/api/user/v1"


def fingerprint(data):
    hasher = BlockHasher()
    hasher.update(data)
    return combine(len(data), hasher.finish())


class FolderSyncTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.client = Client(self.app)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.app.accounts.create_user("bob@example.com", "bob password")
        self.user = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        self.bob = asyncio.run(self.client.login("user", "bob@example.com", "bob password"))
        self.scope = Scope(self.alice.bucket_id)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def call(self, path, payload=None, *, method="POST", body=None, headers=None, user=None):
        data = body if body is not None else json.dumps(payload).encode()
        status, _, raw = asyncio.run(self.client.request(method, API + path, data, {**(user or self.user), **(headers or {})}))
        return status, json.loads(raw) if raw else None

    def put(self, key, data=b"content", **headers):
        return self.call(f"/files?path={quote(key)}", method="PUT", body=data,
                         headers={name.replace("_", "-"): value for name, value in headers.items()})

    def folder(self, path):
        self.assertEqual(self.call("/folders", {"path": path})[0], 201)

    def listing(self, root="工作/"):
        entries, cursor, journal = [], "", None
        while True:
            status, page = self.call("/sync/list", {"root": root, "cursor": cursor})
            self.assertEqual(status, 200, page)
            entries += page["entries"]
            journal = page.get("journal", journal)
            cursor = page["cursor"]
            if not cursor:
                return entries, journal

    def changes(self, journal, root="工作/"):
        status, page = self.call("/sync/changes", {"root": root, "journal": journal})
        self.assertEqual(status, 200, page)
        return page

    def trash(self):
        return self.call("/trash", method="GET", body=b"")[1]

    def test_listing_pages_and_reports_fingerprints_and_folders(self):
        self.folder("工作/空")
        self.put("工作/a.txt", b"hello")
        self.put("工作之外/b.txt", b"x")
        entries, journal = self.listing()
        self.assertEqual([entry["key"] for entry in entries], ["工作/a.txt", "工作/空/"])
        self.assertEqual(entries[0]["fingerprint"], fingerprint(b"hello"))
        self.assertEqual(entries[0]["size"], 5)
        self.assertRegex(journal, r"^[1-9]\d*\.[0-9a-f]{16}$")
        with self.app.metadata.transaction() as db:
            db.executemany("INSERT INTO objects(bucket_id,key,size,etag,user_meta,modified_at) VALUES(?,?,0,'e','{}',1)",
                           [(self.alice.bucket_id, f"工作/批量/{i:04}/") for i in range(1200)])
        keys = [entry["key"] for entry in self.listing()[0]]
        self.assertEqual((len(keys), len(set(keys))), (1202, 1202))

    def test_changes_return_current_state_including_empty_folders(self):
        self.put("工作/a.txt", b"1")
        journal = self.listing()[1]
        self.assertEqual(self.changes(journal)["entries"], [])
        self.put("工作/a.txt", b"22")
        self.put("别处/x.txt", b"22")
        self.folder("工作/新建")
        page = self.changes(journal)
        self.assertEqual({entry["key"] for entry in page["entries"]}, {"工作/a.txt", "工作/新建/"})
        self.assertEqual(next(entry["size"] for entry in page["entries"] if entry["key"] == "工作/a.txt"), 2)
        self.assertEqual(page["gone"], [])
        self.assertEqual(self.call("/trash", {"paths": ["工作/新建/", "工作/a.txt"]})[0], 200)
        after = self.changes(page["journal"])
        self.assertEqual((after["entries"], after["gone"]), ([], ["工作/a.txt", "工作/新建/"]))
        # 移动文件夹：两边的路径都要核对。
        self.put("工作/甲/c.txt", b"3")
        mark = self.changes(after["journal"])["journal"]
        self.app.objects.move(self.scope, "工作/甲/", "工作/乙/")
        moved = self.changes(mark)
        self.assertEqual(([entry["key"] for entry in moved["entries"]], moved["gone"]), (["工作/乙/c.txt"], ["工作/甲/", "工作/甲/c.txt"]))

    def test_smart_index_does_not_see_folder_markers(self):
        self.put("工作/a.txt")
        mark = self.listing()[1]
        self.folder("工作/空")
        page = self.call("/cache/index-files", {"root": "", "journal": mark})[1]
        self.assertEqual(page["changes"], [])
        self.assertNotEqual(page["journal"], mark, "游标照常前进")

    def test_changes_distinguish_trimmed_history_from_restored_backup(self):
        self.put("工作/a.txt")
        self.put("工作/b.txt")
        first = self.app.metadata.db.execute("SELECT seq,nonce FROM index_changes ORDER BY seq LIMIT 1").fetchone()
        old, now = f"{first['seq']}.{first['nonce']}", self.listing()[1]
        with self.app.metadata.transaction() as db:
            db.execute("DELETE FROM index_changes WHERE seq=1")
        self.assertEqual({k: self.changes(old)[k] for k in ("reset", "rewound")}, {"reset": True, "rewound": False})
        # 序号相同但随机数不同，或游标比最新一条还新：数据库恢复到了过去。
        self.assertTrue(self.changes(now.split(".")[0] + "." + "0" * 16)["rewound"])
        self.assertTrue(self.changes("99999." + "0" * 16)["rewound"])
        self.assertEqual(self.call("/sync/changes", {"root": "工作/", "journal": "x"})[0], 400)

    def test_trash_requires_matching_versions(self):
        self.put("工作/a.txt", b"1")
        self.put("工作/b.txt", b"1")
        entries = {entry["key"]: entry["etag"] for entry in self.listing()[0]}
        self.put("工作/b.txt", b"other computer")
        status, result = self.call("/sync/trash", {"items": [
            {"path": "工作/a.txt", "etag": entries["工作/a.txt"]}, {"path": "工作/b.txt", "etag": entries["工作/b.txt"]},
            {"path": "工作/c.txt", "etag": "x"}]})
        self.assertEqual(status, 200)
        self.assertEqual([item["status"] for item in result["results"]], ["trashed", "conflict", "gone"])
        self.assertEqual([entry["key"] for entry in self.listing()[0]], ["工作/b.txt"])
        # 回复丢失后重发：已删除的报告为 gone，不会再出现一个回收站条目。
        self.call("/sync/trash", {"items": [{"path": "工作/a.txt", "etag": entries["工作/a.txt"]}]})
        self.assertEqual([item["path"] for item in self.trash()["items"]], ["工作/a.txt"])

    def test_trash_moves_whole_folder_only_when_nothing_changed(self):
        self.folder("工作/旧")
        self.folder("工作/旧/空")
        for name in "ab":
            self.put(f"工作/旧/{name}.txt", name.encode())
        items = [{"path": entry["key"], "etag": entry["etag"]} for entry in self.listing()[0] if "etag" in entry]
        self.put("工作/旧/c.txt", b"new")
        kept = self.call("/sync/trash", {"folder": "工作/旧", "items": items})[1]
        self.assertEqual((kept["folder"], [item["status"] for item in kept["results"]]), ("kept", ["trashed", "trashed"]))
        self.assertIn("工作/旧/c.txt", [entry["key"] for entry in self.listing()[0]])
        items = [{"path": entry["key"], "etag": entry["etag"]} for entry in self.listing()[0] if "etag" in entry]
        self.assertEqual(self.call("/sync/trash", {"folder": "工作/旧", "items": items})[1]["folder"], "trashed")
        self.assertEqual(self.listing()[0], [])
        entry = next(item for item in self.trash()["items"] if item["is_folder"])
        self.assertEqual(self.call("/trash/restore", {"ids": [entry["id"]]})[0], 200)
        self.assertEqual({item["key"] for item in self.listing()[0]}, {"工作/旧/", "工作/旧/空/", "工作/旧/c.txt"})
        self.assertEqual(self.call("/sync/trash", {"folder": "工作/旧/空", "items": []})[1]["folder"], "trashed")
        self.assertEqual(self.call("/sync/trash", {"folder": "工作/旧/空", "items": []})[1]["folder"], "gone")

    def test_trash_validates_input_and_account(self):
        self.put("工作/a.txt")
        etag = self.listing()[0][0]["etag"]
        for payload in ({}, {"items": []}, {"items": [{"path": "工作/a.txt"}]}, {"folder": "别处", "items": [{"path": "工作/a.txt", "etag": etag}]},
                        {"items": [{"path": "工作/a.txt", "etag": etag}] * 2}):
            self.assertEqual(self.call("/sync/trash", payload)[0], 400, payload)
        for path in ("/sync/list", "/sync/changes"):
            self.assertEqual(self.call(path, {"root": ".tgdrive/private", "journal": "0"})[0], 403)
        self.assertEqual(self.call("/sync/trash", {"items": [{"path": ".tgdrive/private/a", "etag": "x"}]})[0], 403)
        self.assertEqual(self.call("/sync/list", {"root": "工作"}, user=self.bob)[1]["entries"], [])
        self.assertEqual(self.call("/sync/trash", {"items": [{"path": "工作/a.txt", "etag": etag}]}, user=self.bob)[1]["results"][0]["status"], "gone")
        self.assertEqual(self.call("/sync/trash", {"items": [{"path": "工作/a.txt", "etag": etag}]}, user={"cookie": self.user["cookie"]})[0], 403)

    def test_create_only_writes_never_overwrite(self):
        self.assertEqual(self.put("工作/a.txt", b"first", if_none_match="*")[0], 200)
        self.assertEqual(self.put("工作/a.txt", b"second", if_none_match="*")[0], 409)
        self.assertEqual(self.call("/files/instant", {"path": "工作/a.txt", "size": 5, "fingerprint": fingerprint(b"first"), "if_absent": True})[0], 409)
        self.assertTrue(self.call("/files/instant", {"path": "工作/b.txt", "size": 5, "fingerprint": fingerprint(b"first"), "if_absent": True})[1]["hit"])
        upload = self.call("/uploads", {"path": "工作/a.txt"})[1]["upload_id"]
        part = self.call(f"/uploads/{upload}/parts/1", method="PUT", body=b"third")[1]["etag"]
        self.assertEqual(self.call(f"/uploads/{upload}/complete", {"parts": [[1, part]], "if_absent": True})[0], 409)
        self.assertEqual(self.listing()[0][0]["fingerprint"], fingerprint(b"first"))

    def test_overwriting_another_computer_always_keeps_its_version(self):
        etag = self.put("工作/a.txt", b"v1")[1]["etag"]
        etag = self.put("工作/a.txt", b"v2", if_match=etag)[1]["etag"]
        etag = self.put("工作/a.txt", b"v3", if_match=etag)[1]["etag"]
        self.assertEqual(self.trash()["total"] if "total" in self.trash() else len(self.trash()["items"]), 1, "连续保存只留一份")
        etag = self.put("工作/a.txt", b"v4", if_match=etag, x_keep_version="always")[1]["etag"]
        self.assertEqual(len(self.trash()["items"]), 2)
        # 秒传也核对版本；没有命中时不留下多余的旧版本。
        self.put("工作/源.txt", b"same content")
        request = {"path": "工作/a.txt", "size": 12, "if_match": etag, "keep_version": "always"}
        self.assertFalse(self.call("/files/instant", {**request, "fingerprint": fingerprint(b"other")})[1]["hit"])
        self.assertEqual(len(self.trash()["items"]), 2)
        self.assertTrue(self.call("/files/instant", {**request, "fingerprint": fingerprint(b"same content")})[1]["hit"])
        self.assertEqual(len(self.trash()["items"]), 3)
        self.assertEqual(self.call("/files/instant", {**request, "fingerprint": fingerprint(b"same content")})[0], 409)
        self.assertEqual(len(self.trash()["items"]), 3)

    def test_migration_from_53_adds_folder_triggers(self):
        path = Path(self.temp.name) / "old.sqlite3"
        Metadata(path).close()
        db = sqlite3.connect(path)
        for name in ("insert", "delete", "before_move", "update"):
            db.execute(f"DROP TRIGGER index_folders_{name}")
        db.execute("PRAGMA user_version = 53")
        db.commit()
        db.close()
        migrated = Metadata(path)
        try:
            self.assertEqual(migrated.db.execute("PRAGMA user_version").fetchone()[0], Metadata.SCHEMA_VERSION)
            self.assertEqual(migrated.db.execute("SELECT count(*) FROM sqlite_master WHERE name LIKE 'index_folders_%'").fetchone()[0], 4)
        finally:
            migrated.close()

    def test_events_only_report_own_changes_and_end_with_the_session(self):
        """事件流只通知有变化，不含路径；别的账号的变化不通知；退出登录或服务停止后结束。"""
        sync = self.app.folder_sync
        token = lambda headers: headers["cookie"].split("tg_session=", 1)[1].split(";")[0]

        async def run():
            sync.EVENT_IDLE, sync.EVENT_MERGE = 0.2, 0.01
            events = sync.events(token(self.user))
            self.assertEqual(await anext(events), {"type": "ready"})
            self.assertEqual(await anext(events), {"type": "ping"})
            pending = asyncio.ensure_future(anext(events))
            await asyncio.sleep(0.02)
            await self.client.request(
                "PUT", API + "/files?path=" + quote("工作/a.txt"), b"1", self.user)
            self.assertEqual(await asyncio.wait_for(pending, 1), {"type": "change"})
            await self.client.request("PUT", API + "/files?path=" + quote("工作/b.txt"), b"1", self.bob)
            self.assertEqual(await anext(events), {"type": "ping"})
            other = sync.events(token(self.bob))
            await anext(other)
            await self.client.request("POST", API + "/logout", b"{}", self.user)
            with self.assertRaises(StopAsyncIteration):
                await asyncio.wait_for(anext(events), 1)
            sync.EVENT_IDLE = 60
            waiting = asyncio.ensure_future(anext(other))
            await asyncio.sleep(0.02)
            sync.close()
            with self.assertRaises(StopAsyncIteration):
                while True:
                    await asyncio.wait_for(waiting, 1)
                    waiting = asyncio.ensure_future(anext(other))
            self.assertEqual(sync._waiters, {})
        asyncio.run(run())

if __name__ == "__main__":
    unittest.main()
