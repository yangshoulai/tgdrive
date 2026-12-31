import asyncio
import base64
import hashlib
import json
import tempfile
import time
import unittest
from pathlib import Path

from tests.support import Client
from tgdrive.app import create_app
from tgdrive.blobengine import BlobEngine
from tgdrive.blobstore import LocalDiskBlobStore
from tgdrive.errors import NotFoundError
from tgdrive.keystore import KeyStore
from tgdrive.metadata import Metadata
from tgdrive.objects import PRIVATE_PREFIX, MoveResult, ObjectService, Scope

# ---- objects ----

class M3Tests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.metadata = Metadata(root / "meta.db")
        keys = KeyStore(self.metadata)
        keys.initialize("pass")
        self.engine = BlobEngine(self.metadata, LocalDiskBlobStore(root / "blobs"), keys.require_kek(),
                                 chunk_size=32, frame_size=8)
        self.service = ObjectService(self.metadata, self.engine)
        bucket = self.service.create_bucket("user-a")
        self.scope = Scope(bucket)

    async def asyncTearDown(self):
        self.metadata.close()
        self.temp.cleanup()

    async def test_object_copy_delete_move_and_scope(self):
        info = await self.service.put_object(self.scope, "docs/a.txt", b"hello", 5, "text/plain")
        self.assertEqual(info.etag, hashlib.md5(b"hello").hexdigest())
        copied = await self.service.copy_object(self.scope, "docs/a.txt", self.scope, "docs/b.txt")
        self.assertEqual(copied.blob_uuid, info.blob_uuid)
        await self.service.put_directory_marker(self.scope, "docs/sub")
        page = self.service.list_objects(self.scope, "docs/", "/", None, 100)
        self.assertEqual({x.key for x in page.objects}, {"docs/a.txt", "docs/b.txt"})
        self.assertEqual(page.common_prefixes, ["docs/sub/"])
        first = self.service.list_objects(self.scope, "docs/", None, None, 1)
        second = self.service.list_objects(self.scope, "docs/", None, first.next_cursor, 10)
        self.assertIsNotNone(first.next_cursor)
        self.assertEqual(len(first.objects) + len(second.objects), 3)
        await self.service.delete_objects(self.scope, ["docs/a.txt"])
        self.assertEqual(self.service.file_versions(self.scope, ["docs/a.txt", "docs/b.txt"]), {"docs/b.txt": (copied.etag, 5, copied.modified_at)})
        with self.assertRaises(PermissionError):
            self.service.file_versions(self.scope, ["docs/b.txt", ".tgdrive/private/合同.pdf"])
        _, stream = await self.service.get_object(self.scope, "docs/b.txt")
        self.assertEqual(b"".join([part async for part in stream]), b"hello")
        self.assertEqual(self.service.move_prefix(self.scope, "docs/", "archive/", "skip"), 2)
        self.assertEqual(self.service.head_object(self.scope, "archive/b.txt").size, 5)

    async def test_multipart_and_quota(self):
        upload = await self.service.create_multipart(self.scope, "large.bin")
        body = b"multipart body"
        part = await self.service.upload_part(self.scope, upload, 1, body, len(body))
        result = await self.service.complete_multipart(self.scope, upload, [(1, part.etag)])
        self.assertTrue(result.etag.endswith("-1"))
        self.assertEqual((await self.service.get_object(self.scope, "large.bin"))[0].size, len(body))

        limited_bucket = self.service.create_bucket("limited", quota_bytes=3)
        limited = Scope(limited_bucket)
        with self.assertRaises(Exception):
            await self.service.put_object(limited, "too-large", b"four", 4)

        await self.service.put_object(self.scope, "replace", b"old", 3)
        await self.service.put_object(self.scope, "replace", b"new", 3)
        await self.service.delete_objects(self.scope, ["replace"])

    async def test_read_only_scope_rejected(self):
        with self.assertRaises(PermissionError):
            await self.service.put_object(Scope(self.scope.bucket_id, perms="ro"), "x", b"x", 1)


# ---- M9：文件与文件夹移动语义 ----

class MoveTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.metadata = Metadata(root / "meta.db")
        engine = BlobEngine(self.metadata, LocalDiskBlobStore(root / "blobs"), b"0" * 32, chunk_size=32, frame_size=8)
        self.service = ObjectService(self.metadata, engine)
        self.scope = Scope(self.service.create_bucket("bucket"))

    async def asyncTearDown(self):
        self.metadata.close()
        self.temp.cleanup()

    async def put(self, *keys):
        for key in keys:
            if key.endswith("/"):
                await self.service.put_directory_marker(self.scope, key)
            else:
                await self.service.put_object(self.scope, key, key.encode())

    def keys(self):
        return sorted(item.key for item in self.service.list_objects(self.scope, "", None).objects)

    async def test_file_move_matches_exact_key_only(self):
        await self.put("a.txt", "a.txt.bak", "notes", "notes.txt")
        self.assertEqual(self.service.move(self.scope, "a.txt", "docs/a.txt").moved, 1)
        self.service.move(self.scope, "notes", "renamed")
        self.assertEqual(self.keys(), ["a.txt.bak", "docs/a.txt", "notes.txt", "renamed"])

    async def test_folder_move_carries_contents_and_public_links(self):
        await self.put("photos/", "photos/x.png", "photos/2026/y.png", "photoshop.psd", "archive/")
        token = self.service.set_public(self.scope, "photos/x.png", True).public_token
        result = self.service.move(self.scope, "photos/", "archive/photos/")
        self.assertEqual((result.moved, result.skipped), (3, 0))
        self.assertEqual(self.keys(), ["archive/", "archive/photos/", "archive/photos/2026/y.png", "archive/photos/x.png", "photoshop.psd"])
        self.assertEqual(self.service.resolve_public(token).key, "archive/photos/x.png")

    async def test_folder_merging_into_its_parent_with_same_names(self):
        """目标与还没移走的源同名（a/b/b/x → a/b/x，而 a/b/x 自己也要移走）时，内容不能互相覆盖。"""
        await self.put("a/b/x", "a/b/b/x", "a/b/b/b/x")
        self.assertEqual(self.service.move(self.scope, "a/b/", "a/").moved, 3)
        self.assertEqual(self.keys(), ["a/b/b/x", "a/b/x", "a/x"])
        for key, source in (("a/x", "a/b/x"), ("a/b/x", "a/b/b/x"), ("a/b/b/x", "a/b/b/b/x")):
            stream = (await self.service.get_object(self.scope, key))[1]
            self.assertEqual(b"".join([piece async for piece in stream]), source.encode())

    async def test_invalid_moves_are_rejected(self):
        await self.put("photos/", "photos/x.png", "a.txt")
        with self.assertRaises(ValueError):
            self.service.move(self.scope, "photos/", "photos/sub/")
        with self.assertRaises(ValueError):
            self.service.move(self.scope, "a.txt", "folder/")
        with self.assertRaises(NotFoundError):
            self.service.move(self.scope, "missing.txt", "b.txt")
        self.assertEqual(self.service.move(self.scope, "a.txt", "a.txt").moved, 0)

    async def test_conflicts_skip_merge_and_rename(self):
        await self.put("in/", "in/same.txt", "in/new.txt", "out/", "out/in/", "out/in/same.txt")
        result = self.service.move(self.scope, "in/", "out/in/", "skip")
        self.assertEqual((result.moved, result.skipped), (1, 1))
        # 冲突文件留在原处；同名目录标记被合并，不计入冲突。
        self.assertEqual(self.keys(), ["in/same.txt", "out/", "out/in/", "out/in/new.txt", "out/in/same.txt"])

        await self.put("x.txt", "dest/x.txt", "dest/x (1).txt")
        self.service.move(self.scope, "x.txt", "dest/x.txt", "rename")
        self.assertIn("dest/x (2).txt", self.keys())


# ---- move_batch ----

class MoveBatchTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password", quota_bytes=10**9)
        self.scope = Scope(self.alice.bucket_id)
        self.objects = self.app.user.objects

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, *keys):
        async def run():
            for key in keys:
                data = key.encode()
                await self.objects.put_object(self.scope, key, data, len(data), "text/plain")
        asyncio.run(run())

    def keys(self):
        return [row[0] for row in self.app.metadata.db.execute(
            "SELECT key FROM objects WHERE bucket_id=? AND substr(key,1,9)!='.tgdrive/' ORDER BY key", (self.alice.bucket_id,))]

    def test_moves_many_in_one_commit_and_reports_each_item(self):
        self.put("a/1.txt", "a/2.txt", "a/sub/x.txt", "b/2.txt")
        changes = []
        self.objects.on_change = changes.append
        results = self.objects.move_many(self.scope, [
            ("a/1.txt", "b/1.txt"), ("a/2.txt", "b/2.txt"), ("a/missing.txt", "b/missing.txt"),
            ("a/sub/", "a/sub/inner/"), ("a/sub/", "b/sub/")], "skip")
        self.assertEqual(results[0], MoveResult(1, 0, "b/1.txt"))
        self.assertEqual(results[1], MoveResult(0, 1))
        self.assertIsInstance(results[2], NotFoundError)
        self.assertIsInstance(results[3], ValueError)
        self.assertEqual(results[4], MoveResult(1, 0, "b/sub/"))
        self.assertEqual(self.keys(), ["a/2.txt", "b/1.txt", "b/2.txt", "b/sub/x.txt"])
        self.assertEqual(changes, [self.alice.bucket_id])

    def test_reports_actual_target_and_merge_for_undo(self):
        # 撤销移动依赖每项的实际位置：同名改名后要按新名字移回；并入已有同名文件夹的不能整体移回。
        self.put("a/1.txt", "b/1.txt", "a/pics/p.txt", "b/pics/q.txt", "a/new/n.txt")
        results = self.objects.move_many(self.scope, [
            ("a/1.txt", "b/1.txt"), ("a/pics/", "b/pics/"), ("a/new/", "b/new/")], "rename")
        self.assertEqual(results, [MoveResult(1, 0, "b/1 (1).txt"), MoveResult(1, 0, "b/pics/", True),
                                   MoveResult(1, 0, "b/new/")])
        undo = [(r.target, old) for r, (old, _) in zip(results, [("a/1.txt", 0), ("a/pics/", 0), ("a/new/", 0)]) if not r.merged]
        self.objects.move_many(self.scope, undo, "skip")
        self.assertEqual(self.keys(), ["a/1.txt", "a/new/n.txt", "b/1.txt", "b/pics/p.txt", "b/pics/q.txt"])

    def test_failed_authorization_rolls_back_whole_batch(self):
        self.put("a/1.txt", "a/2.txt")

        def deny():
            raise PermissionError("locked")
        # 前两项内部复核通过，提交前最后一次复核失败：两项都不能生效。
        state = {"n": 0}

        def authorize():
            state["n"] += 1
            if state["n"] > 2:
                deny()
        scope = Scope(self.alice.bucket_id, authorize=authorize)
        with self.assertRaises(PermissionError):
            self.objects.move_many(scope, [("a/1.txt", "b/1.txt"), ("a/2.txt", "b/2.txt")])
        self.assertEqual(self.keys(), ["a/1.txt", "a/2.txt"])

    def test_limits_and_conflict(self):
        with self.assertRaises(ValueError):
            self.objects.move_many(self.scope, [])
        with self.assertRaises(ValueError):
            self.objects.move_many(self.scope, [("a", "b")] * (self.objects.MOVE_BATCH_LIMIT + 1))
        with self.assertRaises(ValueError):
            self.objects.move_many(self.scope, [("a", "b")], "bogus")

    def test_web_api_batch(self):
        self.put("a/1.txt", "a/2.txt")
        token, csrf = self.login()
        result = asyncio.run(self.app.user.move_many(token, csrf, [{"from": "a/1.txt", "to": "c/1.txt"},
                                                                  {"from": "a/none.txt", "to": "c/none.txt"}], "rename"))
        self.assertEqual(result["moved"], 1)
        self.assertEqual(result["results"][0], {"from": "a/1.txt", "moved": 1, "skipped": 0, "to": "c/1.txt", "merged": False})
        self.assertIn("error", result["results"][1])
        with self.assertRaises(ValueError):
            asyncio.run(self.app.user.move_many(token, csrf, [{"from": "a/2.txt"}]))
        # 不能借批量接口进入系统区。
        with self.assertRaises((PermissionError, ValueError)):
            asyncio.run(self.app.user.move_many(token, csrf, [{"from": "a/2.txt", "to": ".tgdrive/x.txt"}]))

    def test_key_api_batch_requires_one_grant(self):
        from tgdrive.keyapi import KeyPrincipal
        self.put("in/1.txt", "in/2.txt", "other/3.txt")
        bucket = self.app.metadata.db.execute("SELECT name FROM buckets WHERE id=?", (self.alice.bucket_id,)).fetchone()[0]
        client_id, access_key, _ = self.app.s3.auth.create_client_with_key(
            "k", owner_user_id=self.alice.id, grants=[(self.alice.bucket_id, "in/", "rw")])
        principal = KeyPrincipal(access_key, client_id)
        from tgdrive.keyapi import KeyApi
        keys = KeyApi(self.objects, self.app.s3.auth)
        result = asyncio.run(keys.move_many(principal, bucket, [{"from": "in/1.txt", "to": "in/sub/1.txt"},
                                                                {"from": "in/2.txt", "to": "in/sub/2.txt"}], "skip"))
        self.assertEqual(result["moved"], 2)
        with self.assertRaises(PermissionError):
            asyncio.run(keys.move_many(principal, bucket, [{"from": "in/sub/1.txt", "to": "in/1.txt"},
                                                           {"from": "other/3.txt", "to": "in/3.txt"}], "skip"))
        self.assertEqual(self.keys(), ["in/sub/1.txt", "in/sub/2.txt", "other/3.txt"])

    def login(self):
        session = self.app.user.login("alice@example.com", "alice password")
        return session["session"], session["csrf_token"]


# ---- 侧栏收藏：保存与排序、文件夹移动或改名后跟随、移入回收站后移除、私密收藏只在解锁时可见且锁定时保存不会丢失 ----

class FavoriteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.auth = await self.client.login("user", "alice@example.com", "alice password")
        for key in ("照片/2024/a.txt", "工作/报告/b.txt", "音乐/c.txt"):
            await self.app.objects.put_object(self.scope, key, key.encode(), len(key.encode()), "text/plain")

    async def asyncTearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    async def call(self, method, body=None, headers=None):
        status, _, data = await self.client.request(method, "/api/user/v1/favorites",
                                                    json.dumps(body).encode() if body is not None else b"", headers or self.auth)
        return status, json.loads(data)

    async def paths(self, headers=None):
        status, body = await self.call("GET", headers=headers)
        self.assertEqual(status, 200, body)
        return [item["path"] for item in body["items"]]

    async def test_save_order_move_and_trash(self):
        status, body = await self.call("PUT", {"paths": ["音乐/", "照片/2024", "工作/报告/"]})
        self.assertEqual(status, 200, body)
        self.assertEqual([item["path"] for item in body["items"]], ["音乐/", "照片/2024/", "工作/报告/"], "文件夹路径补全结尾的 /")
        self.assertFalse(any(item["missing"] for item in body["items"]))
        # 拖动排序就是按新顺序整体保存。
        await self.call("PUT", {"paths": ["工作/报告/", "音乐/", "照片/2024/"]})
        self.assertEqual(await self.paths(), ["工作/报告/", "音乐/", "照片/2024/"])
        # 改名上级文件夹：收藏跟着走。
        self.app.objects.move(self.scope, "照片/", "相册/")
        self.assertEqual(await self.paths(), ["工作/报告/", "音乐/", "相册/2024/"])
        # 移入回收站：从收藏中移除。
        status, _, data = await self.client.request("POST", "/api/user/v1/trash", json.dumps({"paths": ["音乐/"]}).encode(), self.auth)
        self.assertEqual(status, 200, data)
        self.assertEqual(await self.paths(), ["工作/报告/", "相册/2024/"])
        # 文件夹被删空后显示为不存在。
        self.app.objects.move(self.scope, "工作/报告/b.txt", "b.txt")
        status, body = await self.call("GET")
        self.assertEqual([item["missing"] for item in body["items"]], [True, False])

    async def test_icons_saved_kept_and_follow_moves(self):
        status, body = await self.call("PUT", {"items": [{"path": "音乐/", "icon": "audio"}, {"path": "照片/2024/", "icon": "camera"}, {"path": "工作/报告/"}]})
        self.assertEqual(status, 200, body)
        self.assertEqual([(item["path"], item["icon"]) for item in body["items"]], [("音乐/", "audio"), ("照片/2024/", "camera"), ("工作/报告/", None)])
        # 只传路径（排序）时沿用已有图标；"folder" 视为默认图标。
        await self.call("PUT", {"paths": ["工作/报告/", "照片/2024/", "音乐/"]})
        status, body = await self.call("GET")
        self.assertEqual([item["icon"] for item in body["items"]], [None, "camera", "audio"])
        await self.call("PUT", {"items": [{"path": "工作/报告/", "icon": "folder"}, {"path": "照片/2024/", "icon": "camera"}, {"path": "音乐/", "icon": "audio"}]})
        self.app.objects.move(self.scope, "照片/", "相册/")
        status, body = await self.call("GET")
        self.assertEqual([(item["path"], item["icon"]) for item in body["items"]], [("工作/报告/", None), ("相册/2024/", "camera"), ("音乐/", "audio")])
        status, body = await self.call("PUT", {"items": [{"path": "音乐/", "icon": "<svg>"}]})
        self.assertEqual(status, 400, body)

    async def test_reads_legacy_path_list(self):
        with self.app.metadata.transaction() as db:
            db.execute("INSERT INTO settings(key,value) VALUES(?,?)", (f"favorites.{self.alice.bucket_id}", json.dumps(["音乐/", "照片/2024/"])))
        status, body = await self.call("GET")
        self.assertEqual([(item["path"], item["icon"]) for item in body["items"]], [("音乐/", None), ("照片/2024/", None)])

    async def test_rejects_system_paths_and_too_many(self):
        for paths in (["../x/"], [".tgdrive/trash/x/"], [PRIVATE_PREFIX], "照片/", [f"f{n}/" for n in range(51)]):
            status, body = await self.call("PUT", {"paths": paths})
            self.assertIn(status, (400, 403), body)
            self.assertEqual(await self.paths(), [])

    async def test_private_favorites_shown_locked_while_locked(self):
        private = PRIVATE_PREFIX + "账本/"
        # 未解锁不能新增私密收藏。
        status, _ = await self.call("PUT", {"paths": [private]})
        self.assertEqual(status, 423)
        status, _, data = await self.client.request("POST", "/api/user/v1/private/unlock", json.dumps({"password": "alice password"}).encode(), self.auth)
        self.assertEqual(status, 200, data)
        access = json.loads(data)["access"]
        await self.call("PUT", {"paths": ["音乐/", private, "照片/2024/"]})
        status, body = await self.call("GET")
        self.assertEqual([(item["path"], item["private"]) for item in body["items"]], [("音乐/", False), (private, True), ("照片/2024/", False)])
        status, _, data = await self.client.request("POST", "/api/user/v1/private/lock", b"{}", {**self.auth, "x-private-access": access})
        self.assertEqual(status, 204, data)
        # 锁定后私密收藏仍然显示（locked=True，点击时先解锁），可以排序，但不能新增私密收藏。
        status, body = await self.call("GET")
        self.assertEqual([(item["path"], item["locked"]) for item in body["items"]], [("音乐/", False), (private, True), ("照片/2024/", False)])
        status, body = await self.call("PUT", {"paths": ["照片/2024/", private, "音乐/"]})
        self.assertEqual(status, 200, body)
        self.assertEqual(await self.paths(), ["照片/2024/", private, "音乐/"])
        status, _ = await self.call("PUT", {"paths": ["照片/2024/", private, PRIVATE_PREFIX + "日记/"]})
        self.assertEqual(status, 423)
        status, _, data = await self.client.request("POST", "/api/user/v1/private/unlock", json.dumps({"password": "alice password"}).encode(), self.auth)
        status, body = await self.call("GET")
        self.assertFalse(any(item["locked"] for item in body["items"]))


# ---- M19：回收站、分享有效期/密码/下载计数、缩略图、可续传上传与删除用户 ----

WEBP = b"RIFF\x1a\x00\x00\x00WEBPVP8 " + b"\x00" * 14


class FeatureTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password", quota_bytes=50_000_000)
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.user = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def call(self, method, path, payload=None, headers=None, raw=None):
        body = raw if raw is not None else (json.dumps(payload).encode() if payload is not None else b"")
        status, response_headers, data = asyncio.run(self.client.request(method, path, body, self.user if headers is None else headers))
        is_json = response_headers.get("content-type", "").startswith("application/json")
        return status, (json.loads(data) if data and is_json else data), response_headers

    def put(self, key, data=b"x"):
        return asyncio.run(self.app.objects.put_object(self.scope, key, data))

    def keys(self):
        return sorted(row[0] for row in self.app.metadata.db.execute("SELECT key FROM objects WHERE bucket_id=?", (self.alice.bucket_id,)))

    def test_trash_hides_restores_and_purges(self):
        self.put("docs/a.txt", b"aaaa")
        self.put("docs/sub/b.txt", b"bb")
        self.put("c.txt", b"c")
        token = self.app.objects.set_public(self.scope, "docs/a.txt", True).public_token
        status, body, _ = self.call("POST", "/api/user/v1/trash", {"paths": ["docs/", "c.txt"]})
        self.assertEqual(status, 200)
        listing = self.call("GET", "/api/user/v1/list")[1]
        self.assertEqual((listing["objects"], listing["common_prefixes"]), ([], []))
        self.assertEqual(self.call("GET", "/api/user/v1/search?q=txt")[1]["objects"], [])
        self.assertEqual(asyncio.run(self.client.request("GET", f"/p/{token}"))[0], 404, "trashed share must not be reachable")
        trash = self.call("GET", "/api/user/v1/trash")[1]
        self.assertEqual([(item["path"], item["is_folder"], item["item_count"]) for item in trash["items"]],
                         [("c.txt", False, 1), ("docs/", True, 2)])
        self.assertEqual(trash["total_size"], 7)
        # 还原文件夹：内容与公开链接一并恢复；原位置被占用时改名保留两者。
        self.put("c.txt", b"new")
        docs = next(item for item in trash["items"] if item["path"] == "docs/")
        cfile = next(item for item in trash["items"] if item["path"] == "c.txt")
        self.call("POST", "/api/user/v1/trash/restore", {"ids": [docs["id"], cfile["id"]]})
        self.assertEqual(self.keys(), ["c (1).txt", "c.txt", "docs/", "docs/a.txt", "docs/sub/b.txt"])
        self.assertEqual(asyncio.run(self.client.request("GET", f"/p/{token}"))[0], 200)
        # 永久删除与自动过期。
        self.call("POST", "/api/user/v1/trash", {"paths": ["c (1).txt"]})
        self.call("POST", "/api/user/v1/trash", {"paths": ["c.txt"]})
        self.assertEqual(self.call("POST", "/api/user/v1/trash/purge", {"ids": [self.call("GET", "/api/user/v1/trash")[1]["items"][0]["id"]]})[1]["purged"], 1)
        self.assertEqual(asyncio.run(self.app.objects.purge_expired_trash(time.time() + 31 * 86400)), 1)
        self.assertEqual(self.call("GET", "/api/user/v1/trash")[1]["items"], [])
        self.assertEqual(self.keys(), ["docs/", "docs/a.txt", "docs/sub/b.txt"])
        # S3 与保留路径不能访问回收站。
        self.assertEqual(self.call("GET", "/api/user/v1/list?prefix=.tgdrive/")[0], 403)

    def test_share_expiry_password_and_download_count(self):
        self.put("r.pdf", b"report")
        status, body, _ = self.call("POST", "/api/user/v1/public", {"paths": ["r.pdf"], "public": True, "password": "s3cret"})
        token = body["objects"][0]["public_token"]
        self.assertTrue(body["objects"][0]["public_has_password"])
        meta = json.loads(asyncio.run(self.client.request("GET", f"/api/public/v1/objects/{token}"))[2])
        self.assertEqual(meta, {"token": token, "password_required": True})
        status, _, data = asyncio.run(self.client.request("GET", f"/p/{token}/r.pdf"))
        self.assertEqual((status, json.loads(data)["error"]["code"]), (403, "password_required"))
        bad = asyncio.run(self.client.request("POST", f"/api/public/v1/objects/{token}/unlock", b'{"password":"nope"}'))
        self.assertEqual(bad[0], 400)
        good = json.loads(asyncio.run(self.client.request("POST", f"/api/public/v1/objects/{token}/unlock", b'{"password":"s3cret"}'))[2])
        access = good["access"]
        meta = json.loads(asyncio.run(self.client.request("GET", f"/api/public/v1/objects/{token}?access={access}"))[2])
        self.assertEqual((meta["name"], meta["password_required"]), ("r.pdf", False))
        for _ in range(2):
            self.assertEqual(asyncio.run(self.client.request("GET", f"/p/{token}/r.pdf?access={access}"))[2], b"report")
        asyncio.run(self.client.request("GET", f"/p/{token}?access={access}", headers={"range": "bytes=2-3"}))
        self.assertEqual(self.app.objects.head_object(self.scope, "r.pdf").public_downloads, 2)
        # 修改密码后旧凭证失效。
        self.call("POST", "/api/user/v1/public", {"paths": ["r.pdf"], "public": True, "password": "another"})
        self.assertEqual(asyncio.run(self.client.request("GET", f"/p/{token}?access={access}"))[0], 403)
        # 取消密码、设置有效期，到期后返回 410。
        self.call("POST", "/api/user/v1/public", {"paths": ["r.pdf"], "public": True, "password": None, "expires_at": time.time() + 3600})
        self.assertEqual(asyncio.run(self.client.request("GET", f"/p/{token}"))[0], 200)
        self.app.metadata.db.execute("UPDATE objects SET public_expires_at=? WHERE key='r.pdf'", (time.time() - 1,))
        self.app.metadata.db.commit()
        status, _, data = asyncio.run(self.client.request("GET", f"/p/{token}"))
        self.assertEqual((status, json.loads(data)["error"]["code"]), (410, "share_expired"))
        self.assertEqual(self.call("POST", "/api/user/v1/public", {"paths": ["r.pdf"], "public": True, "expires_at": time.time() - 5})[0], 400)
        # 覆盖上传保留分享设置；关闭分享清除全部设置。
        self.app.metadata.db.execute("UPDATE objects SET public_expires_at=NULL WHERE key='r.pdf'")
        self.app.metadata.db.commit()
        self.call("POST", "/api/user/v1/public", {"paths": ["r.pdf"], "public": True, "password": "keepme"})
        self.put("r.pdf", b"v2")
        self.assertTrue(self.app.objects.head_object(self.scope, "r.pdf").public_has_password)
        self.call("POST", "/api/user/v1/public", {"paths": ["r.pdf"], "public": False})
        info = self.app.objects.head_object(self.scope, "r.pdf")
        self.assertEqual((info.public_token, info.public_has_password, info.public_downloads), (None, False, 0))

    def test_unlock_attempts_are_rate_limited(self):
        self.put("x.bin")
        token = self.call("POST", "/api/user/v1/public", {"paths": ["x.bin"], "public": True, "password": "right"})[1]["objects"][0]["public_token"]
        for _ in range(5):
            asyncio.run(self.client.request("POST", f"/api/public/v1/objects/{token}/unlock", b'{"password":"wrong"}'))
        status = asyncio.run(self.client.request("POST", f"/api/public/v1/objects/{token}/unlock", b'{"password":"right"}'))[0]
        self.assertEqual(status, 429)

    def test_thumbnails(self):
        self.put("photo.jpg", b"big image bytes")
        self.assertEqual(self.call("GET", "/api/user/v1/thumbnail?path=photo.jpg")[0], 404)
        self.assertEqual(self.call("POST", "/api/user/v1/thumbnail", {"path": "photo.jpg", "data": base64.b64encode(b"not an image").decode()})[0], 400)
        self.assertEqual(self.call("POST", "/api/user/v1/thumbnail", {"path": "photo.jpg", "data": "data:image/webp;base64," + base64.b64encode(WEBP).decode()})[0], 204)
        status, data, headers = self.call("GET", "/api/user/v1/thumbnail?path=photo.jpg")
        self.assertEqual((status, data, headers["content-type"]), (200, WEBP, "image/webp"))
        listed = self.call("GET", "/api/user/v1/list")[1]["objects"][0]
        self.assertTrue(listed["has_thumbnail"])
        self.assertNotIn("tgdrive-thumbnail", listed["user_meta"])
        self.call("POST", "/api/user/v1/move", {"from": "photo.jpg", "to": "album/photo.jpg"})
        self.assertEqual(self.call("GET", "/api/user/v1/thumbnail?path=album/photo.jpg")[0], 200)
        self.put("album/photo.jpg", b"new content")
        self.assertEqual(self.call("GET", "/api/user/v1/thumbnail?path=album/photo.jpg")[0], 404, "overwrite must drop stale thumbnail")

    def test_resumable_upload(self):
        part = 5 * 1024 * 1024
        data = bytes(range(256)) * (part * 2 // 256) + b"tail"
        status, created, _ = self.call("POST", "/api/user/v1/uploads", {"path": "big/video.mp4", "content_type": "video/mp4"})
        upload_id = created["upload_id"]
        first = self.call("PUT", f"/api/user/v1/uploads/{upload_id}/parts/1", raw=data[:part], headers={**self.user, "content-length": str(part)})[1]
        # 模拟页面刷新：查询已上传的分段，跳过第一段继续。
        state = self.call("GET", f"/api/user/v1/uploads/{upload_id}")[1]
        self.assertEqual([(item["part_no"], item["size"]) for item in state["parts"]], [(1, part)])
        second = self.call("PUT", f"/api/user/v1/uploads/{upload_id}/parts/2", raw=data[part:2 * part])[1]
        third = self.call("PUT", f"/api/user/v1/uploads/{upload_id}/parts/3", raw=data[2 * part:])[1]
        status, done, _ = self.call("POST", f"/api/user/v1/uploads/{upload_id}/complete",
                                    {"parts": [[1, first["etag"]], [2, second["etag"]], [3, third["etag"]]], "public": True})
        self.assertEqual(status, 200, done)
        self.assertTrue(done["public_token"])
        self.assertEqual(self.call("GET", "/api/user/v1/content?path=big/video.mp4")[1], data)
        # 中止与越权。
        other = self.call("POST", "/api/user/v1/uploads", {"path": "tmp.bin"})[1]["upload_id"]
        self.assertEqual(self.call("DELETE", f"/api/user/v1/uploads/{other}")[0], 204)
        self.assertEqual(self.call("GET", f"/api/user/v1/uploads/{other}")[0], 404)
        bob = self.app.accounts.create_user("bob@example.com", "bob password")
        bob_session = asyncio.run(self.client.login("user", "bob@example.com", "bob password"))
        self.assertEqual(self.call("GET", f"/api/user/v1/uploads/{upload_id}", headers=bob_session)[0], 404)
        self.assertIsNotNone(bob)

    def test_admin_deletes_user_completely(self):
        self.put("a.txt", b"data")
        self.call("POST", "/api/user/v1/clients", {"name": "nas"})
        self.call("POST", "/api/user/v1/trash", {"paths": ["a.txt"]})
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        self.assertEqual(self.call("POST", f"/api/admin/v1/users/{self.alice.id}/delete", {"confirm": "wrong"}, admin)[0], 400)
        status, body, _ = self.call("POST", f"/api/admin/v1/users/{self.alice.id}/delete", {"confirm": "alice@example.com"}, admin)
        self.assertEqual((status, body["deleted_objects"]), (200, 1))
        db = self.app.metadata.db
        for table, column in (("users", "id"), ("buckets", "id"), ("clients", "owner_user_id")):
            value = self.alice.id if column != "id" or table == "users" else self.alice.bucket_id
            self.assertIsNone(db.execute(f"SELECT 1 FROM {table} WHERE {column}=?", (value,)).fetchone(), table)
        self.assertGreater(db.execute("SELECT COUNT(*) FROM gc_queue").fetchone()[0], 0)
        self.assertEqual(self.call("GET", "/api/user/v1/me")[0], 401)
        admin_id = db.execute("SELECT id FROM users WHERE role='admin'").fetchone()[0]
        self.assertEqual(self.call("POST", f"/api/admin/v1/users/{admin_id}/delete", {"confirm": "admin"}, admin)[0], 403)


# ---- 批量删除与清空回收站的性能回归：删除路径上的查询必须走索引、带上界，不能随桶内对象总数线性变慢 ----

class DeletePerformanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password", quota_bytes=10**9)
        self.scope = Scope(self.alice.bucket_id)
        self.objects = self.app.user.objects

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def plan(self, sql, *params):
        return " ".join(row[-1] for row in self.app.metadata.db.execute("EXPLAIN QUERY PLAN " + sql, params))

    def test_reference_lookups_use_indexes(self):
        # 释放 Blob 时的引用检查、缩略图转交、分段上传清理与移动时的下载任务查询。
        self.assertIn("objects_by_blob", self.plan("SELECT 1 FROM objects WHERE bucket_id=? AND blob_uuid=? LIMIT 1", 1, "x"))
        self.assertIn("objects_by_blob", self.plan("SELECT bucket_id FROM objects WHERE blob_uuid=? AND bucket_id!=? LIMIT 1", "x", 1))
        self.assertIn("uploads_by_blob", self.plan("DELETE FROM uploads WHERE blob_uuid=?", "x"))
        self.assertIn("offline_by_key", self.plan("SELECT id FROM offline_tasks WHERE bucket_id=? AND key=?", 1, "a"))

    def test_trash_only_touches_its_own_keys(self):
        async def run():
            for key in ("a/f.txt", "a/f.txt.bak", "a/folder/x.txt", "a/folder2/y.txt", "b/z.txt"):
                data = key.encode()
                await self.objects.put_object(self.scope, key, data, len(data), "text/plain")
            await self.objects.trash(self.scope, ["a/f.txt", "a/folder/"])
            keys = [row[0] for row in self.app.metadata.db.execute(
                "SELECT key FROM objects WHERE bucket_id=? AND substr(key,1,9)!='.tgdrive/' ORDER BY key", (self.alice.bucket_id,))]
            self.assertEqual(keys, ["a/f.txt.bak", "a/folder2/y.txt", "b/z.txt"])
            self.assertEqual(await self.objects.purge_trash(self.scope, None), 2)
            self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM blobs").fetchone()[0], 3)
        asyncio.run(run())

    def test_batch_trash_scales_with_selection_not_bucket(self):
        async def run():
            db = self.app.metadata.db

            async def trash_steps(folder):
                for i in range(50):
                    data = f"{folder} {i}".encode()
                    await self.objects.put_object(self.scope, f"{folder}/f{i}.txt", data, len(data), "text/plain")
                steps = 0

                def count(*_):
                    nonlocal steps
                    steps += 1
                    return 0
                # 统计 SQLite 虚拟机步数（千步）：每项移动都扫描其后整个桶时会达到数百万步。
                db.set_progress_handler(count, 1000)
                try:
                    await self.objects.trash(self.scope, [f"{folder}/f{i}.txt" for i in range(50)])
                finally:
                    db.set_progress_handler(None, 0)
                return steps

            small = await trash_steps("a")
            columns = [row[1] for row in db.execute("PRAGMA table_info(objects)")]
            await self.objects.put_object(self.scope, "z/seed.txt", b"seed", 4, "text/plain")
            row = dict(db.execute("SELECT * FROM objects WHERE bucket_id=? AND key='z/seed.txt'", (self.alice.bucket_id,)).fetchone())
            with self.app.metadata.transaction() as tx:
                tx.executemany(f"INSERT INTO objects({','.join(columns)}) VALUES({','.join('?' * len(columns))})",
                               [tuple(dict(row, key=f"z/{i:06d}", blob_uuid=None, public_token=None)[c] for c in columns)
                                for i in range(20000)])
            large = await trash_steps("b")
            # 单项开销与桶内其他文件数无关；类型与书籍索引只为每次写入增加固定的判断成本。
            self.assertLess(small, 450)
            self.assertLess(large, small * 1.2, (small, large))
        asyncio.run(run())
