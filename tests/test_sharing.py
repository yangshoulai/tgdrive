import asyncio
import io
import json
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlencode

from tests.support import Client
from tgdrive.app import create_app
from tgdrive.archive import stream_zip
from tgdrive.asgi import TgDriveASGI
from tgdrive.errors import IntegrityError, NotFoundError
from tgdrive.objects import ListPage, ObjectInfo, ObjectService, Scope

# ---- M8：公开链接、配额调整与密码修改 ----

class PublicLinkTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, public_base_url="https://drive.example.test/")
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def run_async(self, coro):
        return asyncio.run(coro)

    def test_upload_public_and_stream_without_session(self):
        async def run():
            auth = await self.client.login("user", "alice@example.com", "alice password")
            status, _, data = await self.client.request(
                "PUT", "/api/user/v1/files?path=docs/hello.txt&public=1", b"hello world",
                {**auth, "content-type": "text/plain", "content-length": "11"})
            self.assertEqual(status, 200)
            token = json.loads(data)["public_token"]
            self.assertTrue(token)

            status, headers, body = await self.client.request("GET", f"/p/{token}/hello.txt", headers={"range": "bytes=0-4"})
            self.assertEqual((status, body), (206, b"hello"))
            self.assertEqual(headers["cache-control"], "public, no-cache")

            status, _, data = await self.client.request("GET", f"/api/public/v1/objects/{token}")
            meta = json.loads(data)
            self.assertEqual((status, meta["name"], meta["size"]), (200, "hello.txt", 11))
            self.assertNotIn("key", meta)

            status, _, data = await self.client.request("GET", "/api/user/v1/me", headers=auth)
            self.assertEqual(json.loads(data)["public_base_url"], "https://drive.example.test")
        self.run_async(run())

    def test_link_survives_overwrite_and_move_but_not_revoke(self):
        async def run():
            auth = await self.client.login("user", "alice@example.com", "alice password")
            await self.client.request("PUT", "/api/user/v1/files?path=a.txt", b"one", {**auth, "content-length": "3"})
            status, _, data = await self.client.request(
                "POST", "/api/user/v1/public", json.dumps({"path": "a.txt", "public": True}).encode(), auth)
            self.assertEqual(status, 200)
            token = json.loads(data)["objects"][0]["public_token"]

            # 覆盖写入（不带 public 参数）保留链接。
            await self.client.request("PUT", "/api/user/v1/files?path=a.txt", b"two!", {**auth, "content-length": "4"})
            self.assertEqual((await self.client.request("GET", f"/p/{token}"))[2], b"two!")

            await self.client.request("POST", "/api/user/v1/move",
                                      json.dumps({"from": "a.txt", "to": "moved/a.txt"}).encode(), auth)
            self.assertEqual((await self.client.request("GET", f"/p/{token}"))[0], 200)
            status, _, data = await self.client.request("GET", "/api/user/v1/public", headers=auth)
            self.assertEqual([item["key"] for item in json.loads(data)], ["moved/a.txt"])

            await self.client.request("POST", "/api/user/v1/public",
                                      json.dumps({"paths": ["moved/a.txt"], "public": False}).encode(), auth)
            self.assertEqual((await self.client.request("GET", f"/p/{token}"))[0], 404)
        self.run_async(run())

    def test_bad_tokens_are_404(self):
        async def run():
            self.assertEqual((await self.client.request("GET", "/p/../etc"))[0], 404)
            self.assertEqual((await self.client.request("GET", "/p/doesnotexist123"))[0], 404)
        self.run_async(run())

    def test_disabled_owner_share_revocation_and_lock(self):
        async def run():
            user = await self.client.login("user", "alice@example.com", "alice password")
            _, _, data = await self.client.request(
                "PUT", "/api/user/v1/files?path=x.bin&public=true", b"x", {**user, "content-length": "1"})
            token = json.loads(data)["public_token"]
            admin = await self.client.login("admin", "admin@example.com", "admin password")

            self.assertEqual((await self.client.request("GET", "/api/admin/v1/objects", headers=admin))[0], 403)

            self.app.accounts.set_account_status(self.alice.id, "disabled")
            self.assertEqual((await self.client.request("GET", f"/p/{token}"))[0], 404)
            self.app.accounts.set_account_status(self.alice.id, "active")
            self.assertEqual((await self.client.request("GET", f"/p/{token}"))[0], 200)

            status, _, _ = await self.client.request("POST", "/api/admin/v1/objects/public", json.dumps(
                {"bucket_id": self.alice.bucket_id, "path": "x.bin", "public": False}).encode(), admin)
            self.assertEqual(status, 403)
            self.assertEqual((await self.client.request("GET", f"/p/{token}"))[0], 200)
            user = await self.client.login("user", "alice@example.com", "alice password")
            status, _, _ = await self.client.request("POST", "/api/user/v1/public",
                json.dumps({"path": "x.bin", "public": False}).encode(), user)
            self.assertEqual(status, 200)
            self.assertEqual((await self.client.request("GET", f"/p/{token}"))[0], 404)

            self.app.objects.set_public(Scope(self.alice.bucket_id), "x.bin", True)
            token = self.app.objects.list_public(self.alice.bucket_id)[0].public_token
            self.app.keystore.lock()
            self.assertEqual((await self.client.request("GET", f"/p/{token}"))[0], 503)
        self.run_async(run())

    def test_quota_update_and_password_change(self):
        async def run():
            admin = await self.client.login("admin", "admin@example.com", "admin password")
            status, _, _ = await self.client.request(
                "POST", f"/api/admin/v1/users/{self.alice.id}/quota", json.dumps({"quota_bytes": 2}).encode(), admin)
            self.assertEqual(status, 204)
            user = await self.client.login("user", "alice@example.com", "alice password")
            status, _, data = await self.client.request(
                "PUT", "/api/user/v1/files?path=big.bin", b"abc", {**user, "content-length": "3"})
            self.assertEqual((status, json.loads(data)["error"]["code"]), (413, "quota_exceeded"))

            status, _, _ = await self.client.request("POST", "/api/user/v1/password", json.dumps(
                {"old_password": "wrong", "new_password": "new password"}).encode(), user)
            self.assertEqual(status, 400)
            status, _, _ = await self.client.request("POST", "/api/user/v1/password", json.dumps(
                {"old_password": "alice password", "new_password": "new password"}).encode(), user)
            self.assertEqual(status, 204)
            await self.client.login("user", "alice@example.com", "new password")
        self.run_async(run())


# ---- 文件夹公开分享：只读浏览、预览与下载，内容实时，密码与有效期和文件一致，不能越出被分享的目录 ----

class PublicFolderTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.app.accounts.create_user("alice@example.com", "alice password")
        self.app.accounts.create_user("bob@example.com", "bob password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    async def put(self, auth, path, data=b"x"):
        status, _, body = await self.client.request("PUT", f"/api/user/v1/files?path={path}", data, {**auth, "content-length": str(len(data))})
        self.assertEqual(status, 200, body)

    async def api(self, method, path, auth=None, payload=None):
        status, headers, data = await self.client.request(method, path, json.dumps(payload).encode() if payload is not None else b"", auth or {})
        return status, (json.loads(data) if data and headers.get("content-type", "").startswith("application/json") else data)

    async def seed(self):
        alice = await self.client.login("user", "alice@example.com", "alice password")
        await self.put(alice, "dir/a.txt", b"hello a")
        await self.put(alice, "dir/sub/b.txt", b"bee")
        await self.put(alice, "dir/sub/deep/c.txt", b"sea")
        await self.put(alice, "other/secret.txt", b"private")
        return alice

    async def share(self, alice, path="dir/", **options):
        status, body = await self.api("POST", "/api/user/v1/public", alice, {"paths": [path], "public": True, **options})
        self.assertEqual(status, 200, body)
        return body["objects"][0]

    def test_share_browse_and_download(self):
        async def run():
            alice = await self.seed()
            shared = await self.share(alice)
            token = shared["public_token"]
            self.assertEqual(shared["key"], "dir/")

            status, meta = await self.api("GET", f"/api/public/v1/objects/{token}")
            self.assertEqual((status, meta["kind"], meta["name"], meta["password_required"]), (200, "folder", "dir", False))

            status, page = await self.api("GET", f"/api/public/v1/folders/{token}/list")
            self.assertEqual((status, [item["name"] for item in page["files"]], [item["path"] for item in page["folders"]]),
                             (200, ["a.txt"], ["sub/"]))
            self.assertEqual(page["folders"][0]["size"], 6)
            status, page = await self.api("GET", f"/api/public/v1/folders/{token}/list?path=sub/")
            self.assertEqual(([item["path"] for item in page["files"]], [item["path"] for item in page["folders"]]),
                             (["sub/b.txt"], ["sub/deep/"]))
            self.assertEqual(page["folders"][0]["size"], 3)
            status, page = await self.api("GET", f"/api/public/v1/folders/{token}/list?path=sub/deep")
            self.assertEqual([item["name"] for item in page["files"]], ["c.txt"])

            status, _, data = await self.client.request("GET", f"/p/{token}/a.txt")
            self.assertEqual((status, data), (200, b"hello a"))
            status, headers, data = await self.client.request("GET", f"/p/{token}/sub/deep/c.txt", headers={"range": "bytes=1-2"})
            self.assertEqual((status, data, headers["content-range"]), (206, b"ea", "bytes 1-2/3"))

            status, listing = await self.api("GET", "/api/user/v1/public", alice)
            self.assertEqual([item["key"] for item in listing], ["dir/"])
            self.assertGreaterEqual(listing[0]["public_downloads"], 1)
        asyncio.run(run())

    def test_cannot_escape_the_shared_folder(self):
        async def run():
            alice = await self.seed()
            token = (await self.share(alice))["public_token"]
            for path in (f"/p/{token}/../other/secret.txt", f"/p/{token}/sub/../../other/secret.txt", f"/p/{token}/", f"/p/{token}",
                         f"/p/{token}/sub/", f"/p/{token}/missing.txt", f"/p/{token}//a.txt"):
                status, _, _ = await self.client.request("GET", path)
                self.assertIn(status, (400, 404), path)
            for path in ("../other/", "sub/../../other/", "/other/", "..", "a.txt/"):
                status, _ = await self.api("GET", f"/api/public/v1/folders/{token}/list?path={path}")
                self.assertIn(status, (400, 404), path)
            # 其他用户的同名文件夹、未公开的文件夹都读不到
            status, _ = await self.api("GET", f"/api/public/v1/folders/{token}/list?path=other/")
            self.assertIn(status, (400, 404))
        asyncio.run(run())

    def test_content_is_live(self):
        async def run():
            alice = await self.seed()
            token = (await self.share(alice))["public_token"]
            await self.put(alice, "dir/new.txt", b"fresh")
            _, page = await self.api("GET", f"/api/public/v1/folders/{token}/list")
            self.assertEqual(sorted(item["name"] for item in page["files"]), ["a.txt", "new.txt"])
            await self.api("POST", "/api/user/v1/delete", alice, {"paths": ["dir/a.txt"]})
            status, _, _ = await self.client.request("GET", f"/p/{token}/a.txt")
            self.assertEqual(status, 404)
        asyncio.run(run())

    def test_preview_assets_match_names_and_respect_user_and_admin_scope(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            for path in ("dir/song.live.mp4", "dir/song.live.lrc", "dir/song.live.srt", "dir/song.live.zh_Hans.VTT",
                         "dir/song.live.en.srt", "dir/song.live.sequel.srt", "dir/song.live/sub.srt", "other/song.live.srt"):
                await self.put(alice, path)
            self.assertEqual((await self.api("GET", "/api/user/v1/preview-assets?path=dir/song.live.mp4", alice))[1], [])
            status, assets = await self.api("GET", "/api/user/v1/media/import-files?path=dir/song.live.mp4", alice)
            self.assertEqual(status, 200)
            self.assertEqual([item["name"] for item in assets], ["song.live.en.srt", "song.live.lrc", "song.live.srt", "song.live.zh_Hans.VTT"])
            self.assertEqual([item["language"] for item in assets], ["en", None, None, "zh-Hans"])
            self.assertEqual(assets[1]["kind"], "lyrics")
            bob = await self.client.login("user", "bob@example.com", "bob password")
            self.assertEqual((await self.api("GET", "/api/user/v1/preview-assets?path=dir/song.live.mp4", bob))[0], 404)
            self.assertEqual((await self.api("GET", "/api/user/v1/preview-assets?path=dir/song.live.mp4"))[0], 401)
            _, me = await self.api("GET", "/api/user/v1/me", alice)
            route = f"/api/admin/v1/preview-assets?bucket_id={me['bucket_id']}&path=dir/song.live.mp4"
            self.assertEqual((await self.api("GET", route, alice))[0], 403)
            admin = await self.client.login("admin", "admin@example.com", "admin password")
            self.assertEqual((await self.api("GET", route, admin))[0], 403)
        asyncio.run(run())

    def test_public_preview_assets_require_folder_grant_and_cannot_escape(self):
        async def run():
            alice = await self.seed()
            await self.put(alice, "dir/a.lrc")
            await self.put(alice, "other/secret.lrc")
            token = (await self.share(alice, password="secret1"))["public_token"]
            route = f"/api/public/v1/folders/{token}/preview-assets?path=a.txt"
            self.assertEqual((await self.api("GET", route))[0], 403)
            _, grant = await self.api("POST", f"/api/public/v1/objects/{token}/unlock", None, {"password": "secret1"})
            status, assets = await self.api("GET", f"{route}&access={grant['access']}")
            self.assertEqual((status, [item["path"] for item in assets]), (200, []))
            for path in ("../other/secret.txt", "/other/secret.txt", "sub/../../other/secret.txt", "sub/"):
                status, _ = await self.api("GET", f"/api/public/v1/folders/{token}/preview-assets?path={path}&access={grant['access']}")
                self.assertIn(status, (400, 404))
            single_token = (await self.share(alice, "dir/a.txt"))["public_token"]
            self.assertEqual((await self.api("GET", f"/api/public/v1/folders/{single_token}/preview-assets?path=a.txt"))[0], 404)
            await self.api("POST", "/api/user/v1/public", alice, {"paths": ["dir/"], "public": False})
            self.assertEqual((await self.api("GET", f"{route}&access={grant['access']}"))[0], 404)
        asyncio.run(run())

    def test_password_expiry_and_revoking(self):
        async def run():
            alice = await self.seed()
            token = (await self.share(alice, password="secret1"))["public_token"]
            status, meta = await self.api("GET", f"/api/public/v1/objects/{token}")
            self.assertEqual((status, meta["password_required"]), (200, True))
            status, _ = await self.api("GET", f"/api/public/v1/folders/{token}/list")
            self.assertEqual(status, 403)
            self.assertEqual((await self.client.request("GET", f"/p/{token}/a.txt"))[0], 403)
            status, _ = await self.api("POST", f"/api/public/v1/objects/{token}/unlock", None, {"password": "wrong"})
            self.assertEqual(status, 400)
            status, grant = await self.api("POST", f"/api/public/v1/objects/{token}/unlock", None, {"password": "secret1"})
            self.assertEqual(status, 200)
            access = grant["access"]
            status, page = await self.api("GET", f"/api/public/v1/folders/{token}/list?access={access}")
            self.assertEqual((status, len(page["files"])), (200, 1))
            status, _, data = await self.client.request("GET", f"/p/{token}/a.txt?access={access}")
            self.assertEqual((status, data), (200, b"hello a"))

            await self.share(alice, password=None, expires_at=time.time() + 3600)
            self.assertEqual((await self.api("GET", f"/api/public/v1/folders/{token}/list"))[0], 200)
            self.app.metadata.db.execute("UPDATE objects SET public_expires_at=? WHERE key='dir/'", (time.time() - 1,))
            self.app.metadata.db.commit()
            self.assertEqual((await self.api("GET", f"/api/public/v1/folders/{token}/list"))[0], 410)
            self.assertEqual((await self.client.request("GET", f"/p/{token}/a.txt"))[0], 410)

            status, body = await self.api("POST", "/api/user/v1/public", alice, {"paths": ["dir/"], "public": False})
            self.assertEqual(status, 200)
            self.assertEqual((await self.api("GET", f"/api/public/v1/folders/{token}/list"))[0], 404)
        asyncio.run(run())

    def test_trash_move_and_delete_follow_the_folder(self):
        async def run():
            alice = await self.seed()
            token = (await self.share(alice))["public_token"]
            status, body = await self.api("POST", "/api/user/v1/trash", alice, {"paths": ["dir/"]})
            self.assertEqual(status, 200, body)
            self.assertEqual((await self.api("GET", f"/api/public/v1/folders/{token}/list"))[0], 404)
            self.assertEqual((await self.client.request("GET", f"/p/{token}/a.txt"))[0], 404)
            status, restored = await self.api("POST", "/api/user/v1/trash/restore", alice, {"ids": [body["items"][0]["id"]]})
            self.assertEqual(status, 200, restored)
            # 还原后链接恢复（令牌随目录标记一起保存）
            self.assertEqual((await self.api("GET", f"/api/public/v1/folders/{token}/list"))[0], 200)
            # 移动文件夹：令牌随行保留，路径变了但链接仍然有效
            status, _ = await self.api("POST", "/api/user/v1/move", alice, {"from": "dir/", "to": "moved/dir/"})
            self.assertEqual(status, 200)
            status, page = await self.api("GET", f"/api/public/v1/folders/{token}/list")
            self.assertEqual((status, [item["name"] for item in page["files"]]), (200, ["a.txt"]))
            status, listing = await self.api("GET", "/api/user/v1/public", alice)
            self.assertEqual([item["key"] for item in listing], ["moved/dir/"])
        asyncio.run(run())

    def test_listing_reports_public_folders_and_unknown_folders_are_rejected(self):
        async def run():
            alice = await self.seed()
            token = (await self.share(alice, "dir/sub/"))["public_token"]
            _, page = await self.api("GET", "/api/user/v1/list?prefix=dir/", alice)
            self.assertEqual(page["public_folders"]["dir/sub/"]["public_token"], token)
            self.assertEqual(page["folder_sizes"], {"dir/sub/": 6})
            _, page = await self.api("GET", "/api/user/v1/list?prefix=dir/&public=1&limit=1", alice)
            self.assertEqual(page["folder_sizes"], {"dir/sub/": 6})
            _, page = await self.api("GET", "/api/user/v1/public?limit=1", alice)
            self.assertEqual(page["folder_sizes"], {"dir/sub/": 6})
            _, page = await self.api("GET", "/api/user/v1/list", alice)
            self.assertEqual(page["public_folders"], {})
            self.assertEqual(page["folder_sizes"], {"dir/": 13, "other/": 7})
            # 写入后立即失效缓存，同名前缀的相邻目录不计入。
            await self.put(alice, "dir/sub/new.txt", b"new!")
            await self.put(alice, "dir-other/ignore.txt", b"outside")
            _, page = await self.api("GET", "/api/user/v1/list?prefix=dir/", alice)
            self.assertEqual(page["folder_sizes"], {"dir/sub/": 10})
            # 目录的修改时间取目录内（含子目录）最近一次修改，访客的文件夹列表同样给出。
            newest = self.app.metadata.db.execute("SELECT modified_at FROM objects WHERE key='dir/sub/new.txt'").fetchone()[0]
            self.assertEqual(page["folder_modified"], {"dir/sub/": newest})
            _, root = await self.api("GET", "/api/user/v1/list", alice)
            self.assertEqual(root["folder_modified"]["dir/"], newest)
            _, shared = await self.api("GET", f"/api/public/v1/folders/{token}/list")
            deep = self.app.metadata.db.execute("SELECT modified_at FROM objects WHERE key='dir/sub/deep/c.txt'").fetchone()[0]
            self.assertEqual([(item["name"], item["modified_at"]) for item in shared["folders"]], [("deep", deep)])
            status, _ = await self.api("POST", "/api/user/v1/public", alice, {"paths": ["nothing/"], "public": True})
            self.assertEqual(status, 404)
            bob = await self.client.login("user", "bob@example.com", "bob password")
            status, _ = await self.api("POST", "/api/user/v1/public", bob, {"paths": ["dir/"], "public": True})
            self.assertEqual(status, 404)
            await self.put(bob, "dir/sub/own.txt", b"bob")
            _, page = await self.api("GET", "/api/user/v1/list", bob)
            self.assertEqual(page["folder_sizes"], {"dir/": 3})
        asyncio.run(run())

    def test_recreating_a_folder_keeps_its_share(self):
        async def run():
            alice = await self.seed()
            token = (await self.share(alice, password="secret1"))["public_token"]
            status, _ = await self.api("POST", "/api/user/v1/folders", alice, {"path": "dir"})
            self.assertIn(status, (200, 201))
            status, meta = await self.api("GET", f"/api/public/v1/objects/{token}")
            self.assertEqual((status, meta["password_required"]), (200, True))
        asyncio.run(run())

    def test_explicit_empty_folder_and_key_api(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            await self.api("POST", "/api/user/v1/folders", alice, {"path": "empty"})
            _, page = await self.api("GET", "/api/user/v1/list", alice)
            self.assertEqual(page["folder_sizes"], {"empty/": 0})
            token = (await self.share(alice, "empty/"))["public_token"]
            status, page = await self.api("GET", f"/api/public/v1/folders/{token}/list")
            self.assertEqual((status, page["files"], page["folders"]), (200, [], []))
        asyncio.run(run())

    def test_direct_only_folder_hides_listing_but_keeps_direct_links(self):
        """仅直链的文件夹（文件外链用）：已知路径可读，但不能列目录、整体转存，分享页和链接预览不透露文件夹名。"""
        async def run():
            alice = await self.seed()
            shared = await self.share(alice, browse=False)
            token = shared["public_token"]
            self.assertIs(shared["public_browse"], False)

            status, _, data = await self.client.request("GET", f"/p/{token}/sub/b.txt")
            self.assertEqual((status, data), (200, b"bee"))
            status, _ = await self.api("GET", f"/api/public/v1/folders/{token}/list")
            self.assertEqual(status, 404)
            status, _ = await self.api("GET", f"/api/public/v1/folders/{token}/list?path=sub/")
            self.assertEqual(status, 404)
            status, meta = await self.api("GET", f"/api/public/v1/objects/{token}")
            self.assertEqual((status, meta["kind"], meta["browse"], meta["name"], meta["sharer"]), (200, "folder", False, "", None))
            status, _, page = await self.client.request("GET", f"/s/{token}")
            if status == 200 and page:
                self.assertNotIn(b"<title>dir", page)

            bob = await self.client.login("user", "bob@example.com", "bob password")
            status, _ = await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"destination": ""})
            self.assertEqual(status, 404)
            status, _ = await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"destination": "", "paths": ["a.txt"]})
            self.assertEqual(status, 404)

            # 重新开启（重复分享）、重建目录标记都保留设置；改回可浏览后恢复列目录。
            self.assertIs((await self.share(alice))["public_browse"], False)
            status, _ = await self.api("POST", "/api/user/v1/folders", alice, {"path": "dir"})
            self.assertIn(status, (200, 201))
            self.assertEqual((await self.api("GET", f"/api/public/v1/folders/{token}/list"))[0], 404)
            self.assertNotIn("public_browse", await self.share(alice, browse=True))
            status, page = await self.api("GET", f"/api/public/v1/folders/{token}/list")
            self.assertEqual((status, [item["name"] for item in page["files"]]), (200, ["a.txt"]))

            # 关闭分享后再开启，回到默认的可浏览。
            await self.share(alice, browse=False)
            status, _ = await self.api("POST", "/api/user/v1/public", alice, {"paths": ["dir/"], "public": False})
            self.assertEqual(status, 200)
            self.assertNotIn("public_browse", await self.share(alice))

            # 文件分享不接受这个选项。
            status, _ = await self.api("POST", "/api/user/v1/public", alice, {"paths": ["other/secret.txt"], "public": True, "browse": False})
            self.assertEqual(status, 400)
            _, listing = await self.api("GET", "/api/user/v1/public", alice)
            self.assertNotIn("other/secret.txt", [item["key"] for item in listing])
        asyncio.run(run())


# ---- 保存他人的分享：引用同一个加密 Blob、计入保存者配额、不继承公开链接，并沿用分享的密码与范围边界 ----

class SaveShareTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.bob = self.app.accounts.create_user("bob@example.com", "bob password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    async def put(self, auth, path, data=b"x"):
        status, _, body = await self.client.request("PUT", f"/api/user/v1/files?path={path}", data, {**auth, "content-length": str(len(data))})
        self.assertEqual(status, 200, body)

    async def api(self, method, path, auth=None, payload=None):
        status, headers, data = await self.client.request(method, path, json.dumps(payload).encode() if payload is not None else b"", auth or {})
        return status, (json.loads(data) if data and headers.get("content-type", "").startswith("application/json") else data)

    async def share(self, auth, path, **options):
        status, body = await self.api("POST", "/api/user/v1/public", auth, {"paths": [path], "public": True, **options})
        self.assertEqual(status, 200, body)
        return body["objects"][0]["public_token"]

    def keys(self, user):
        return [row[0] for row in self.app.metadata.db.execute(
            "SELECT key FROM objects WHERE bucket_id=? ORDER BY key", (user.bucket_id,))]

    def row(self, user, key):
        return self.app.metadata.db.execute("SELECT * FROM objects WHERE bucket_id=? AND key=?", (user.bucket_id, key)).fetchone()

    def test_save_file_and_folder_reference_same_blob(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            bob = await self.client.login("user", "bob@example.com", "bob password")
            await self.put(alice, "photos/a.jpg", b"aaaa")
            await self.put(alice, "photos/trip/b.jpg", b"bb")
            await self.put(alice, "report.pdf", b"pdf!")
            file_token, folder_token = await self.share(alice, "report.pdf"), await self.share(alice, "photos/")

            # 自己的分享：status 返回 own，保存被拒绝；他人的分享 own 为 false。
            self.assertEqual(await self.api("GET", f"/api/user/v1/shares/{file_token}/status", alice), (200, {"own": True}))
            self.assertEqual(await self.api("GET", f"/api/user/v1/shares/{file_token}/status", bob), (200, {"own": False}))
            self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{file_token}/save", alice, {"destination": ""}))[0], 400)

            status, body = await self.api("POST", f"/api/user/v1/shares/{file_token}/save", bob, {"destination": "inbox"})
            self.assertEqual((status, body), (200, {"saved": 1, "bytes": 4, "items": ["inbox/report.pdf"]}))
            status, body = await self.api("POST", f"/api/user/v1/shares/{folder_token}/save", bob, {"destination": "inbox"})
            self.assertEqual((status, body["saved"], body["items"]), (200, 2, ["inbox/photos/"]))
            # 再次保存同名内容自动改名，不覆盖。
            status, body = await self.api("POST", f"/api/user/v1/shares/{folder_token}/save", bob, {"destination": "inbox"})
            self.assertEqual(body["items"], ["inbox/photos (1)/"])
            status, body = await self.api("POST", f"/api/user/v1/shares/{file_token}/save", bob, {"destination": "inbox"})
            self.assertEqual(body["items"], ["inbox/report (1).pdf"])
            self.assertEqual(self.keys(self.bob), ["inbox/photos (1)/", "inbox/photos (1)/a.jpg", "inbox/photos (1)/trip/b.jpg",
                                                   "inbox/photos/", "inbox/photos/a.jpg", "inbox/photos/trip/b.jpg",
                                                   "inbox/report (1).pdf", "inbox/report.pdf"])

            # 引用同一个 Blob，引用计数增加；配额计在保存者名下；不继承公开链接。
            source, copy = self.row(self.alice, "photos/a.jpg"), self.row(self.bob, "inbox/photos/a.jpg")
            self.assertEqual(copy["blob_uuid"], source["blob_uuid"])
            self.assertIsNone(copy["public_token"])
            self.assertIsNone(self.row(self.bob, "inbox/photos/")["public_token"])
            refcount = self.app.metadata.db.execute("SELECT refcount FROM blobs WHERE uuid=?", (source["blob_uuid"],)).fetchone()[0]
            self.assertEqual(refcount, 3)
            used = self.app.metadata.db.execute("SELECT used_bytes FROM buckets WHERE id=?", (self.bob.bucket_id,)).fetchone()[0]
            self.assertEqual(used, (4 + 6) * 2)
            # 每次保存计一次下载。
            self.assertEqual(self.row(self.alice, "photos/")["public_downloads"], 2)

            # 分享者删除原文件后，保存的副本仍可读取。
            self.assertEqual((await self.api("POST", "/api/user/v1/delete", alice, {"paths": ["report.pdf"]}))[0], 200)
            status, _, data = await self.client.request("GET", "/api/user/v1/content?path=inbox/report.pdf", b"", bob)
            self.assertEqual((status, data), (200, b"pdf!"))

            audit = self.app.metadata.db.execute("SELECT actor, target, detail FROM audit_log WHERE action='share.save' AND ok=1 ORDER BY id").fetchall()
            self.assertEqual(len(audit), 4)
            self.assertEqual((audit[0]["actor"], audit[0]["target"]), ("bob@example.com", None))
            self.assertNotIn(file_token, json.dumps([dict(item) for item in audit], ensure_ascii=False))
        asyncio.run(run())

    def test_selected_paths_stay_inside_share(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            bob = await self.client.login("user", "bob@example.com", "bob password")
            await self.put(alice, "dir/a/x.txt", b"1")
            await self.put(alice, "dir/b/x.txt", b"22")
            await self.put(alice, "dir/sub/deep/c.txt", b"333")
            await self.put(alice, "other/secret.txt", b"private")
            token = await self.share(alice, "dir/")
            status, body = await self.api("POST", f"/api/user/v1/shares/{token}/save", bob,
                                          {"destination": "", "paths": ["a/x.txt", "b/x.txt", "sub/"]})
            # 选中的文件平铺到目标目录，同名的第二个自动改名；子文件夹保留结构。
            self.assertEqual((status, body["items"], body["saved"]), (200, ["x.txt", "x (1).txt", "sub/"], 3))
            self.assertEqual(self.keys(self.bob), ["sub/", "sub/deep/c.txt", "x (1).txt", "x.txt"])
            for paths in (["../other/secret.txt"], ["/etc"], ["a/../../other/secret.txt"]):
                self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"paths": paths}))[0], 400, paths)
            self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"paths": ["missing.txt"]}))[0], 404)
            # 不能保存到私密空间，也不能缺少 CSRF。
            self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"destination": ".tgdrive/private/"}))[0], 403)
            no_csrf = {"cookie": bob["cookie"]}
            self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{token}/save", no_csrf, {"destination": ""}))[0], 403)
            self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{token}/save", None, {"destination": ""}))[0], 401)
        asyncio.run(run())

    def test_password_quota_and_revoked_shares(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            bob = await self.client.login("user", "bob@example.com", "bob password")
            await self.put(alice, "big.bin", b"x" * 100)
            token = await self.share(alice, "big.bin", password="letmein")
            status, body = await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"destination": ""})
            self.assertEqual((status, body["error"]["code"]), (403, "password_required"))
            status, body = await self.api("POST", f"/api/public/v1/objects/{token}/unlock", None, {"password": "letmein"})
            access = body["access"]
            # 配额不足时一个文件都不保存。
            self.app.accounts.set_quota(self.bob.id, 50)
            self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"access": access}))[0], 413)
            self.assertEqual(self.keys(self.bob), [])
            self.app.accounts.set_quota(self.bob.id, None)
            self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"access": access}))[0], 200)
            # 关闭分享或分享者被禁用后不能再保存。
            self.app.accounts.set_account_status(self.alice.id, "disabled")
            self.assertEqual((await self.api("POST", f"/api/user/v1/shares/{token}/save", bob, {"access": access}))[0], 404)
            self.assertEqual((await self.api("GET", f"/api/user/v1/shares/{token}/status", bob))[0], 404)
        asyncio.run(run())


# ---- 流式分享下载的格式、权限与取消回归；全部使用内存对象，不初始化数据库 ----

class PublicArchiveTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.data = {"shared/a.txt": b"first", "shared/小曲.mp3": b"second", "shared/sub/inside.txt": b"nested"}
        self.state = {"password": None, "active": True, "downloads": 0, "pages": [], "opened": []}
        self.info = lambda key: ObjectInfo(7, key, len(self.data.get(key, b"")), key, "text/plain", {}, 1, key)
        async def run_in_thread(callback): return callback()
        def head(scope, key):
            self.assertEqual(scope, Scope(7, "shared/", "ro"))
            ObjectService._check_scope(scope, key)
            if key not in self.data: raise NotFoundError(key)
            return self.info(key)
        def page(scope, prefix, delimiter, cursor, limit):
            self.state["pages"].append(cursor)
            self.assertEqual(scope, Scope(7, "shared/", "ro"))
            if prefix == "shared/sub/": return ListPage([self.info("shared/sub/inside.txt")], [], None)
            return ListPage([self.info("shared/小曲.mp3")] if cursor else [self.info("shared/a.txt")],
                            [] if cursor else ["shared/sub/"], None if cursor else "second")
        async def get(scope, key):
            info = head(scope, key)
            self.state["opened"].append(key)
            async def stream():
                yield self.data[key][:2]
                yield self.data[key][2:]
            return info, stream()
        def count(*_): self.state["downloads"] += 1
        self.objects = SimpleNamespace(metadata=SimpleNamespace(run_in_thread=run_in_thread), head_object=head,
            list_objects=page, get_object=get, count_public_download=count, _public_relative=ObjectService._public_relative)
        self.app = TgDriveASGI.__new__(TgDriveASGI)
        self.app.user = SimpleNamespace(objects=self.objects)
        self.app.share_access = SimpleNamespace(check=lambda token, password, grant: grant == "grant")
        def share(token):
            if not self.state["active"]: raise NotFoundError(token)
            return self.info("shared/"), self.state["password"]
        self.app._public_share = share
        self.app.settings = SimpleNamespace(s3_hostname=lambda: None)
        self.app.s3 = self.app.s3_host = self.app.static_dir = self.app.metrics = None
        self.app.json_limit = 1024 * 1024

    async def request(self, form):
        messages = []
        async def receive(): return {"type": "http.request", "body": urlencode(form, doseq=True).encode()}
        async def send(message): messages.append(message)
        await self.app({"type": "http", "method": "POST", "path": "/api/public/v1/folders/public/download",
                        "query_string": b"", "headers": [(b"content-type", b"application/x-www-form-urlencoded")]}, receive, send)
        return messages[0]["status"], dict(messages[0]["headers"]), b"".join(item.get("body", b"") for item in messages[1:])

    async def test_selected_and_all_pages(self):
        status, headers, body = await self.request({"files": ["小曲.mp3", "小曲.mp3"]})
        self.assertEqual(status, 200)
        self.assertEqual(headers[b"content-type"], b"application/zip")
        self.assertEqual(headers[b"cache-control"], b"no-store")
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            self.assertEqual(archive.namelist(), ["小曲.mp3"])
            self.assertEqual(archive.read("小曲.mp3"), b"second")
            self.assertIsNone(archive.testzip())
        self.assertEqual(self.state["downloads"], 1)
        status, _, body = await self.request({"all": "1"})
        self.assertEqual(status, 200)
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            self.assertEqual(archive.namelist(), ["a.txt", "小曲.mp3"])
            self.assertIsNone(archive.testzip())
        self.assertEqual(self.state["pages"], [None, "second"])

    async def test_password_and_revocation(self):
        self.state["password"] = "password-hash"
        self.assertEqual((await self.request({"all": "1"}))[0], 403)
        self.assertEqual(self.state["opened"], [])
        self.assertEqual((await self.request({"access": "grant", "all": "1"}))[0], 200)
        self.state["active"] = False
        self.assertEqual((await self.request({"access": "grant", "all": "1"}))[0], 404)

    async def test_directory_boundaries_and_missing_file(self):
        for path in ("../a.txt", "/a.txt", "sub/inside.txt", "a\\..\\secret.txt", "", "sub/"):
            with self.subTest(path=path):
                self.assertEqual((await self.request({"files": [path]}))[0], 400)
        self.assertEqual((await self.request({"path": "../", "all": "1"}))[0], 400)
        self.assertEqual((await self.request({"files": ["missing.txt"]}))[0], 404)
        self.assertEqual(self.state["opened"], [])
        self.assertEqual((await self.request({"path": "sub/", "files": ["sub/inside.txt"]}))[0], 200)

    async def test_revocation_stops_remaining_files(self):
        async def send(message):
            if message["type"] == "http.response.body":
                self.state["active"] = False
        with self.assertRaises(NotFoundError):
            await self.app._public_folder_download(send, "public", {"all": ["1"]})
        self.assertEqual(self.state["opened"], ["shared/a.txt"])


class ZipStreamTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancel_closes_source_without_reading_full_file(self):
        reads, closed = [], []
        async def content():
            try:
                for index in range(100):
                    reads.append(index)
                    yield b"x" * 1024
            finally: closed.append("content")
        async def entries():
            try: yield "large.bin", 102400, 0, content()
            finally: closed.append("entries")
        archive = stream_zip(entries())
        self.assertTrue((await anext(archive)).startswith(b"PK"))
        await archive.aclose()
        self.assertEqual(reads, [0])
        self.assertEqual(closed, ["content", "entries"])

    async def test_incomplete_source_and_first_chunk_failure(self):
        async def content(): yield b"short"
        async def entries(): yield "file.txt", 10, 0, content()
        with self.assertRaises(IntegrityError):
            async for _ in stream_zip(entries()): pass
        async def failed():
            raise IntegrityError("decrypt failed")
            yield b""
        async def broken(): yield "file.txt", 1, 0, failed()
        with self.assertRaises(IntegrityError): await anext(stream_zip(broken()))

    async def test_zero_byte_file_and_zip64(self):
        async def empty():
            if False: yield b""
        async def entries(): yield "empty.txt", 0, 0, empty()
        body = b"".join([part async for part in stream_zip(entries())])
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            self.assertEqual(archive.read("empty.txt"), b"")
            self.assertEqual(archive.getinfo("empty.txt").extract_version, 45)


class UserArchiveTests(unittest.IsolatedAsyncioTestCase):
    """登录用户的打包下载：文件夹递归、相对路径、去重与路径校验。"""

    def setUp(self):
        from tgdrive.api import UserApi
        self.data = {"docs/a.txt": b"alpha", "docs/sub/b.txt": b"beta", "note.md": b"# hi", "empty/": b""}
        info = lambda key: ObjectInfo(3, key, len(self.data[key]), key, "text/plain", {}, 1, key)
        self.listed = []
        async def run_in_thread(callback): return callback()
        def head(scope, key):
            if key not in self.data: raise NotFoundError(key)
            return info(key)
        def page(scope, prefix, delimiter, cursor, limit):
            self.listed.append((prefix, delimiter))
            return ListPage([info(key) for key in sorted(self.data) if key.startswith(prefix)], [], None)
        self.api = UserApi.__new__(UserApi)
        self.api.objects = SimpleNamespace(metadata=SimpleNamespace(run_in_thread=run_in_thread), head_object=head, list_objects=page)
        self.api._scope = lambda token, **_: Scope(3)
        async def content(token, key):
            async def stream(): yield self.data[key]
            return head(None, key), stream()
        self.api.content = content

    async def zip_names(self, paths):
        name, entries = await self.api.archive("token", paths)
        body = b"".join([part async for part in stream_zip(entries, nested=True)])
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            return name, {item: archive.read(item) for item in archive.namelist()}

    async def test_folder_recursion_and_dedup(self):
        name, files = await self.zip_names(["docs/", "docs/a.txt", "note.md"])
        self.assertEqual(name, "files.zip")
        self.assertEqual(files, {"docs/a.txt": b"alpha", "docs/sub/b.txt": b"beta", "note.md": b"# hi"})
        self.assertEqual(self.listed, [("docs/", None)])
        name, files = await self.zip_names(["docs/sub/"])
        self.assertEqual((name, files), ("sub.zip", {"sub/b.txt": b"beta"}))

    async def test_rejects_invalid_requests(self):
        for paths in ([], ["../x"], [".tgdrive/private/a"], ["a"] * 0, [f"f{i}" for i in range(201)]):
            with self.subTest(paths=paths[:2]):
                with self.assertRaises((ValueError, PermissionError)):
                    await self.api.archive("token", paths)
        with self.assertRaises(NotFoundError):
            await self.api.archive("token", ["missing.txt"])
        _, entries = await self.api.archive("token", ["empty/"])
        with self.assertRaises(ValueError):
            async for _ in stream_zip(entries, nested=True): pass

    async def test_nested_names_are_opt_in(self):
        async def stream(): yield b"x"
        async def entries(name): yield name, 1, 0, stream()
        with self.assertRaises(ValueError):
            async for _ in stream_zip(entries("a/b.txt")): pass
        for bad in ("a/../b", "/a", "a//b", "a/./b"):
            with self.subTest(name=bad), self.assertRaises(ValueError):
                async for _ in stream_zip(entries(bad), nested=True): pass
