"""文本编辑保存：网页上传带 If-Match 时只覆盖打开的那个版本，文件已在别处改动则 409，不写入。"""

import json
import tempfile
import unittest
from urllib.parse import quote

from tgdrive.app import create_app
from tgdrive.errors import VersionConflict
from tgdrive.objects import Scope
from tests.test_public_links import Client


class TextEditSaveTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(self.temp.name, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.objects = self.app.objects

    async def asyncTearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    async def read(self, key):
        info, chunks = await self.objects.get_object(self.scope, key)
        return b"".join([chunk async for chunk in chunks])

    async def test_matching_version_overwrites_and_keeps_share(self):
        first = await self.objects.put_object(self.scope, "notes.md", b"# v1", 4, "text/markdown")
        shared = self.objects.set_public(self.scope, "notes.md", True)
        saved = await self.objects.put_object(self.scope, "notes.md", b"# v2", 4, "text/markdown", if_match=first.etag)
        self.assertNotEqual(saved.etag, first.etag)
        self.assertEqual(await self.read("notes.md"), b"# v2")
        self.assertEqual(self.objects.head_object(self.scope, "notes.md").public_token, shared.public_token, "覆盖保存保留公开链接")

    async def test_stale_or_missing_version_is_rejected_without_writing(self):
        first = await self.objects.put_object(self.scope, "app.log", b"line 1\n", 7, "text/plain")
        await self.objects.put_object(self.scope, "app.log", b"line 1\nline 2\n", 14, "text/plain")
        with self.assertRaises(VersionConflict):
            await self.objects.put_object(self.scope, "app.log", b"edited\n", 7, "text/plain", if_match=first.etag)
        self.assertEqual(await self.read("app.log"), b"line 1\nline 2\n", "版本不符时不覆盖")
        with self.assertRaises(VersionConflict):
            await self.objects.put_object(self.scope, "gone.txt", b"x", 1, "text/plain", if_match=first.etag)
        with self.assertRaises(Exception):
            self.objects.head_object(self.scope, "gone.txt")

    async def test_commit_rechecks_version_inside_transaction(self):
        first = await self.objects.put_object(self.scope, "race.txt", b"a", 1, "text/plain")
        commit = self.objects._commit_blob

        def overwrite_first(*args, **kwargs):
            # 预检通过后、提交前另一个写入抢先覆盖：提交事务内的复核必须拒绝。
            self.objects._commit_blob = commit
            commit(self.alice.bucket_id, "race.txt", first.blob_uuid, first.size, "other-etag", "text/plain", None)
            return commit(*args, **kwargs)

        self.objects._commit_blob = overwrite_first
        with self.assertRaises(VersionConflict):
            await self.objects.put_object(self.scope, "race.txt", b"b", 1, "text/plain", if_match=first.etag)

    async def test_web_route_returns_conflict(self):
        client = Client(self.app)
        headers = await client.login("user", "alice@example.com", "alice password")
        first = await self.objects.put_object(self.scope, "code.py", b"print(1)\n", 9, "text/x-python")
        url = "/api/user/v1/files?path=" + quote("code.py")
        status, _, body = await client.request("PUT", url, b"print(2)\n", {**headers, "if-match": f'"{first.etag}"'})
        self.assertEqual(status, 200, body)
        status, _, body = await client.request("PUT", url, b"print(3)\n", {**headers, "if-match": f'"{first.etag}"'})
        self.assertEqual((status, json.loads(body)["error"]["code"]), (409, "version_conflict"))
        self.assertEqual(await self.read("code.py"), b"print(2)\n")
        status, _, body = await client.request("GET", "/api/user/v1/files/info?path=" + quote("code.py"), headers=headers)
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body)["etag"], self.objects.head_object(self.scope, "code.py").etag, "冲突后可取得最新版本")

    async def test_web_save_keeps_previous_version_in_trash(self):
        client = Client(self.app)
        headers = await client.login("user", "alice@example.com", "alice password")
        first = await self.objects.put_object(self.scope, "draft.md", b"# old", 5, "text/markdown")
        url = "/api/user/v1/files?path=" + quote("draft.md")
        status, _, body = await client.request("PUT", url, b"# new", {**headers, "if-match": f'"{first.etag}"'})
        self.assertEqual(status, 200, body)
        trash = self.objects.list_trash(self.alice.bucket_id)
        self.assertEqual([(entry["path"], entry["size"]) for entry in trash], [("draft.md", 5)], "旧版本进入回收站")
        # 10 分钟内连续保存只保留编辑前的版本。
        current = self.objects.head_object(self.scope, "draft.md").etag
        status, _, _ = await client.request("PUT", url, b"# newer", {**headers, "if-match": f'"{current}"'})
        self.assertEqual(status, 200)
        self.assertEqual(len(self.objects.list_trash(self.alice.bucket_id)), 1)
        await self.objects.put_object(self.scope, "draft.md", b"# new", 5, "text/markdown")
        # 冲突时不留下多余的旧版本。
        status, _, _ = await client.request("PUT", url, b"# other", {**headers, "if-match": '"' + '0' * 32 + '"'})
        self.assertEqual(status, 409)
        self.assertEqual(len(self.objects.list_trash(self.alice.bucket_id)), 1)
        # 还原后与新版本并存。
        self.objects.restore(self.scope, [trash[0]["id"]])
        self.assertEqual(await self.read("draft.md"), b"# new")
        self.assertEqual(await self.read("draft (1).md"), b"# old")



    async def test_multipart_complete_with_if_match(self):
        """分段上传完成时带 if_match（桌面端优化视频覆盖原文件）：版本相符时覆盖并把旧版本放进回收站，不符时 409、不覆盖、不留多余的旧版本。"""
        client = Client(self.app)
        headers = await client.login("user", "alice@example.com", "alice password")
        first = await self.objects.put_object(self.scope, "clip.mp4", b"old video", 9, "video/mp4")

        async def upload(data, if_match):
            status, _, body = await client.request("POST", "/api/user/v1/uploads", json.dumps({"path": "clip.mp4", "content_type": "video/mp4"}).encode(),
                                                   {**headers, "content-type": "application/json"})
            self.assertEqual(status, 201, body)
            upload_id = json.loads(body)["upload_id"]
            status, _, body = await client.request("PUT", f"/api/user/v1/uploads/{upload_id}/parts/1", data, {**headers, "content-type": "application/octet-stream"})
            self.assertEqual(status, 200, body)
            parts = [[1, json.loads(body)["etag"]]]
            return await client.request("POST", f"/api/user/v1/uploads/{upload_id}/complete", json.dumps({"parts": parts, "if_match": if_match}).encode(),
                                        {**headers, "content-type": "application/json"})

        status, _, body = await upload(b"new video", f'"{first.etag}"')
        self.assertEqual(status, 200, body)
        self.assertEqual(await self.read("clip.mp4"), b"new video")
        self.assertEqual([entry["path"] for entry in self.objects.list_trash(self.alice.bucket_id)], ["clip.mp4"], "旧版本进入回收站")
        status, _, body = await upload(b"other video", first.etag)
        self.assertEqual((status, json.loads(body)["error"]["code"]), (409, "version_conflict"))
        self.assertEqual(await self.read("clip.mp4"), b"new video", "版本不符时不覆盖")
        self.assertEqual(len(self.objects.list_trash(self.alice.bucket_id)), 1)


if __name__ == "__main__":
    unittest.main()
