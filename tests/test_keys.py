import asyncio
import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.support import Client, MemoryHttp
from tgdrive import mcp
from tgdrive.app import create_app
from tgdrive.assistant.tools import TOOLS
from tgdrive.objects import PRIVATE_PREFIX, Scope

# ---- M12：访问密钥认证的 HTTP API（/api/v1） ----

class KeyApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.bob = self.app.accounts.create_user("bob@example.com", "bob password")
        self.client = Client(self.app)
        clients = self.app.s3.auth
        self.clients = clients
        cid = clients.create_client("alice-cli", owner_user_id=self.alice.id)
        self.ak, self.secret = clients.create_key(cid)
        clients.grant(cid, self.alice.bucket_id, "", "rw")

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def bearer(self, ak=None, secret=None, **extra):
        return {"authorization": f"Bearer {ak or self.ak}:{secret or self.secret}", **extra}

    def call(self, method, path, body=b"", headers=None):
        return asyncio.run(self.client.request(method, path, body, headers if headers is not None else self.bearer()))

    def json_call(self, method, path, payload=None, headers=None):
        status, _, data = self.call(method, path, json.dumps(payload).encode() if payload is not None else b"", headers)
        return status, json.loads(data) if data else None

    def test_full_file_lifecycle_with_bearer_and_basic(self):
        status, body = self.json_call("GET", "/api/v1/me")
        self.assertEqual((status, body["owner"], body["grants"][0]["perms"]), (200, "alice@example.com", "rw"))
        status, _, data = self.call("PUT", "/api/v1/files?path=docs/a.txt&public=1", b"hello world",
                                    self.bearer(**{"content-type": "text/plain", "content-length": "11"}))
        self.assertEqual(status, 200, data)
        self.assertTrue(json.loads(data)["public_token"])
        basic = {"authorization": "Basic " + base64.b64encode(f"{self.ak}:{self.secret}".encode()).decode()}
        status, headers, data = self.call("GET", "/api/v1/content?path=docs/a.txt", headers={**basic, "range": "bytes=0-4"})
        self.assertEqual((status, data, headers["cache-control"]), (206, b"hello", "private"))
        self.assertEqual(self.json_call("GET", "/api/v1/list?prefix=docs/")[1]["objects"][0]["key"], "docs/a.txt")
        self.assertEqual(self.json_call("GET", "/api/v1/search?q=A.TXT")[1]["objects"][0]["key"], "docs/a.txt")
        self.assertEqual(self.json_call("POST", "/api/v1/folders", {"path": "archive"})[0], 201)
        self.assertEqual(self.json_call("POST", "/api/v1/copy", {"from": "docs/a.txt", "to": "archive/a.txt"})[0], 201)
        self.assertEqual(self.json_call("POST", "/api/v1/move", {"from": "docs/", "to": "old/docs/"})[1], {"moved": 1, "skipped": 0})
        self.assertEqual([item["key"] for item in self.json_call("GET", "/api/v1/public")[1]], ["old/docs/a.txt"])
        status, body = self.json_call("POST", "/api/v1/public", {"paths": ["old/docs/a.txt"], "public": False})
        self.assertIsNone(body["objects"][0]["public_token"])
        status, body = self.json_call("POST", "/api/v1/delete", {"paths": ["archive/a.txt", "missing.txt"]})
        self.assertEqual(body["results"], [{"path": "archive/a.txt", "deleted": True}, {"path": "missing.txt", "deleted": False}])

    def test_authentication_failures_and_no_cookie_or_csrf(self):
        for headers in ({}, {"authorization": "Bearer nope"}, self.bearer(secret="wrong"), {"authorization": "Basic !!!"}):
            status, response_headers, data = self.call("GET", "/api/v1/me", headers=headers)
            self.assertEqual((status, json.loads(data)["error"]["code"]), (401, "invalid_key"))
            self.assertEqual(response_headers["www-authenticate"], 'Bearer realm="tgdrive"')
        # 网页会话 Cookie 不能访问 /api/v1。
        session = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        self.assertEqual(self.call("GET", "/api/v1/me", headers=session)[0], 401)
        # 密钥不能访问网页接口 /api/user/v1。
        self.assertEqual(self.call("GET", "/api/user/v1/me")[0], 401)
        # 写请求无需 CSRF。
        self.assertEqual(self.json_call("POST", "/api/v1/folders", {"path": "x"})[0], 201)

    def test_disabled_key_owner_and_lock(self):
        self.app.accounts.set_account_status(self.alice.id, "disabled")
        self.assertEqual(self.call("GET", "/api/v1/me")[0], 401)
        self.app.accounts.set_account_status(self.alice.id, "active")
        self.assertEqual(self.call("GET", "/api/v1/me")[0], 200)
        self.clients.disable_key(self.ak)
        self.assertEqual(self.call("GET", "/api/v1/me")[0], 401)
        self.app.keystore.lock()
        self.assertEqual(self.call("GET", "/api/v1/me")[0], 503)

    def test_grants_limit_bucket_prefix_and_writes(self):
        self.call("PUT", "/api/v1/files?path=public/a.txt", b"a", self.bearer(**{"content-length": "1"}))
        self.call("PUT", "/api/v1/files?path=private/b.txt", b"b", self.bearer(**{"content-length": "1"}))
        cid = self.clients.create_client("reader")
        ak, secret = self.clients.create_key(cid)
        self.clients.grant(cid, self.alice.bucket_id, "public/", "ro")
        reader = self.bearer(ak, secret)
        self.assertEqual(self.call("GET", "/api/v1/content?path=public/a.txt", headers=reader)[0], 200)
        self.assertEqual(self.call("GET", "/api/v1/content?path=private/b.txt", headers=reader)[0], 403)
        self.assertEqual(self.call("PUT", "/api/v1/files?path=public/c.txt", b"c", {**reader, "content-length": "1"})[0], 403)
        self.assertEqual(self.json_call("POST", "/api/v1/delete", {"paths": ["public/a.txt"]}, reader)[0], 403)
        # 列出根目录时只看到被授权的子目录；搜索结果同样受前缀限制。
        self.assertEqual([item["key"] for item in self.json_call("GET", "/api/v1/list", headers=reader)[1]["objects"]], ["public/a.txt"])
        self.assertEqual([item["key"] for item in self.json_call("GET", "/api/v1/search?q=txt", headers=reader)[1]["objects"]], ["public/a.txt"])
        # 无法访问其他用户的存储桶；多桶授权时必须指定 bucket。
        bob_bucket = self.app.metadata.db.execute("SELECT name FROM buckets WHERE id=?", (self.bob.bucket_id,)).fetchone()[0]
        self.assertEqual(self.json_call("GET", f"/api/v1/list?bucket={bob_bucket}")[0], 403)
        self.clients.grant(cid, self.bob.bucket_id, "", "ro")
        status, body = self.json_call("GET", "/api/v1/list", headers=reader)
        self.assertEqual(status, 400)
        self.assertIn("bucket", body["error"]["message"])
        self.assertEqual(self.json_call("GET", f"/api/v1/list?bucket={bob_bucket}", headers=reader)[0], 200)

    def test_offline_downloads_follow_key_owner_and_grants(self):
        self.app.offline.http = MemoryHttp()
        status, body = self.json_call("POST", "/api/v1/downloads/parse", {"input": "https://example.com/a.bin"})
        self.assertEqual(status, 200, body)
        ticket = body["candidates"][0]["ticket"]
        status, body = self.json_call("POST", "/api/v1/downloads", {"items": [{"ticket": ticket, "name": "a.bin"}], "destination": "web"})
        self.assertEqual((status, body["tasks"][0]["key"]), (201, "web/a.bin"))
        row = self.app.metadata.db.execute("SELECT user_id, bucket_id FROM offline_tasks").fetchone()
        self.assertEqual((row["user_id"], row["bucket_id"]), (self.alice.id, self.alice.bucket_id))
        audit = self.app.metadata.db.execute("SELECT actor_type, actor FROM audit_log WHERE action='download.create'").fetchone()
        self.assertEqual(tuple(audit), ("key", self.ak))
        # 前缀授权：省略目录时落到授权前缀，越界或私密目录被拒绝；只读密钥不能解析或创建。
        cid = self.clients.create_client("grabber", owner_user_id=self.alice.id)
        ak, secret = self.clients.create_key(cid)
        self.clients.grant(cid, self.alice.bucket_id, "inbox/", "rw")
        scoped = self.bearer(ak, secret)
        status, body = self.json_call("POST", "/api/v1/downloads", {"items": [{"ticket": ticket, "name": "b.bin"}]}, scoped)
        self.assertEqual((status, body["tasks"][0]["key"]), (201, "inbox/b.bin"))
        for destination in ("other", ".tgdrive/private/x"):
            self.assertEqual(self.json_call("POST", "/api/v1/downloads", {"items": [{"ticket": ticket, "name": "c.bin"}], "destination": destination}, scoped)[0], 403)
        self.assertEqual(self.json_call("POST", "/api/v1/downloads", {"items": [{"ticket": ticket, "name": "../c.bin"}]}, scoped)[0], 400)
        reader = self.clients.create_client("reader", owner_user_id=self.alice.id)
        rak, rsecret = self.clients.create_key(reader)
        self.clients.grant(reader, self.alice.bucket_id, "", "ro")
        self.assertEqual(self.json_call("POST", "/api/v1/downloads/parse", {"input": "https://example.com/a.bin"}, self.bearer(rak, rsecret))[0], 403)
        # 不属于用户的密钥、其他用户的票据都不可用。
        orphan = self.clients.create_client("orphan")
        oak, osecret = self.clients.create_key(orphan)
        self.clients.grant(orphan, self.alice.bucket_id, "", "rw")
        self.assertEqual(self.json_call("POST", "/api/v1/downloads/parse", {"input": "https://example.com/a.bin"}, self.bearer(oak, osecret))[0], 403)
        bob = self.clients.create_client("bob-cli", owner_user_id=self.bob.id)
        bak, bsecret = self.clients.create_key(bob)
        self.clients.grant(bob, self.bob.bucket_id, "", "rw")
        self.assertEqual(self.json_call("POST", "/api/v1/downloads", {"items": [{"ticket": ticket, "name": "d.bin"}]}, self.bearer(bak, bsecret))[0], 400)

        # 按 ID 查询进度：只返回本用户、密钥可读路径内的任务；只读密钥可以查询，其他用户的密钥看不到。
        ids = [row[0] for row in self.app.metadata.db.execute("SELECT id FROM offline_tasks ORDER BY id")]
        query = "/api/v1/downloads?ids=" + ",".join(map(str, ids))
        status, body = self.json_call("GET", query)
        self.assertEqual((status, [task["key"] for task in body["tasks"]]), (200, ["web/a.bin", "inbox/b.bin"]))
        self.assertIn(body["tasks"][0]["status"], ("queued", "running", "completed", "interrupted"))
        self.assertNotIn("request_enc", body["tasks"][0])
        self.assertEqual([task["key"] for task in self.json_call("GET", query, headers=scoped)[1]["tasks"]], ["inbox/b.bin"])
        self.assertEqual(len(self.json_call("GET", query, headers=self.bearer(rak, rsecret))[1]["tasks"]), 2)
        self.assertEqual(self.json_call("GET", query, headers=self.bearer(bak, bsecret))[1]["tasks"], [])
        self.assertEqual(self.json_call("GET", "/api/v1/downloads?ids=x")[0], 400)
        self.assertEqual(self.json_call("GET", "/api/v1/downloads?ids=" + ",".join(map(str, range(1, 102))))[0], 400)

    def test_folders_lists_one_level_within_grants(self):
        for path in ("a/x.txt", "a/b/y.txt", "c/z.txt", "top.txt", "inbox/m/n.txt"):
            self.call("PUT", f"/api/v1/files?path={path}", b"x", self.bearer(**{"content-length": "1"}))
        self.json_call("POST", "/api/v1/folders", {"path": "empty"})
        from tgdrive.objects import Scope
        private = Scope(self.alice.bucket_id, ".tgdrive/private/", private_access=True)
        asyncio.run(self.app.objects.put_object(private, ".tgdrive/private/secret.txt", b"x", 1))
        status, body = self.json_call("GET", "/api/v1/folders")
        self.assertEqual(status, 200, body)
        self.assertNotIn(".tgdrive/", body["folders"])
        self.assertTrue(set(["a/", "empty/", "inbox/"]).issubset(body["folders"]))
        self.assertTrue(body["writable"])
        self.assertEqual(self.json_call("GET", "/api/v1/folders?prefix=a/")[1]["folders"], ["a/b/"])
        # 分页：每页 1 个，游标为上一页最后一个文件夹。
        first = self.json_call("GET", "/api/v1/folders?limit=1")[1]
        second = self.json_call("GET", f"/api/v1/folders?limit=1&cursor={first['next_cursor']}")[1]
        self.assertEqual(len(first["folders"]) + len(second["folders"]), 2)
        self.assertLess(first["folders"][0], second["folders"][0])
        # 前缀授权：根目录只显示通往授权前缀的一层，授权之外不可读，只读密钥 writable 为 false。
        cid = self.clients.create_client("scoped", owner_user_id=self.alice.id)
        ak, secret = self.clients.create_key(cid)
        self.clients.grant(cid, self.alice.bucket_id, "inbox/m/", "ro")
        scoped = self.bearer(ak, secret)
        self.assertEqual(self.json_call("GET", "/api/v1/folders", headers=scoped)[1], {"prefix": "", "folders": ["inbox/"], "writable": False, "next_cursor": None})
        self.assertEqual(self.json_call("GET", "/api/v1/folders?prefix=inbox/", headers=scoped)[1]["folders"], ["inbox/m/"])
        self.assertEqual(self.json_call("GET", "/api/v1/folders?prefix=a/", headers=scoped)[0], 403)


# ---- 访问密钥可以被永久删除：立即失效，只能删自己的，管理员可以删任何人的，审计里不含 Secret ----

class KeyDeleteTests(unittest.TestCase):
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

    async def post(self, path, auth, payload=None):
        status, _, data = await self.client.request("POST", path, json.dumps(payload or {}).encode(), auth)
        return status, (json.loads(data) if data else None)

    async def make_key(self, auth, name="cli"):
        status, body = await self.post("/api/user/v1/clients", auth, {"name": name})
        self.assertEqual(status, 201, body)
        return body

    def test_same_name_gets_a_number_even_across_users(self):
        async def run():
            names = []
            for user in ("alice", "alice", "bob"):
                names.append((await self.make_key(await self.client.login("user", f"{user}@example.com", f"{user} password"), "Claude"))["name"])
            self.assertEqual(names, ["Claude", "Claude (2)", "Claude (3)"])
        asyncio.run(run())

    async def key_api_status(self, key):
        status, _, _ = await self.client.request("GET", "/api/v1/me", b"", {"authorization": f"Bearer {key['access_key_id']}:{key['secret']}"})
        return status

    def count(self, table):
        return self.app.metadata.db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]

    def test_user_deletes_own_key_and_it_stops_working_at_once(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            key = await self.make_key(alice)
            self.assertEqual(await self.key_api_status(key), 200)
            status, _ = await self.post("/api/user/v1/client-keys/delete", alice, {"access_key_id": key["access_key_id"]})
            self.assertEqual(status, 204)
            self.assertEqual(await self.key_api_status(key), 401)
            # 客户端没有其他密钥了，连同授权一起清除
            self.assertEqual((self.count("clients"), self.count("client_keys"), self.count("client_grants")), (0, 0, 0))
            status, _, data = await self.client.request("GET", "/api/user/v1/clients", b"", alice)
            self.assertEqual(json.loads(data), [])
            # 已经不存在的密钥：和别人的密钥一样返回 403，不泄露它是否存在
            status, _ = await self.post("/api/user/v1/client-keys/delete", alice, {"access_key_id": key["access_key_id"]})
            self.assertEqual(status, 403)
        asyncio.run(run())

    def test_disabled_keys_can_be_deleted_too(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            key = await self.make_key(alice)
            await self.post("/api/user/v1/client-keys/disable", alice, {"access_key_id": key["access_key_id"]})
            status, _ = await self.post("/api/user/v1/client-keys/delete", alice, {"access_key_id": key["access_key_id"]})
            self.assertEqual(status, 204)
            self.assertEqual(self.count("client_keys"), 0)
        asyncio.run(run())

    def test_cannot_delete_someone_elses_key(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            bob = await self.client.login("user", "bob@example.com", "bob password")
            key = await self.make_key(alice)
            status, _ = await self.post("/api/user/v1/client-keys/delete", bob, {"access_key_id": key["access_key_id"]})
            self.assertEqual(status, 403)
            self.assertEqual(await self.key_api_status(key), 200)
            status, _ = await self.post("/api/admin/v1/client-keys/delete", bob, {"access_key_id": key["access_key_id"]})
            self.assertEqual(status, 403)
            status, _ = await self.post(f"/api/admin/v1/clients/{key['id']}/delete", bob)
            self.assertEqual(status, 403)
        asyncio.run(run())

    def test_admin_deletes_a_key_or_a_whole_client_and_it_is_audited_without_secrets(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            admin = await self.client.login("admin", "admin@example.com", "admin password")
            first = await self.make_key(alice, "one")
            second = await self.make_key(alice, "two")
            status, _ = await self.post("/api/admin/v1/client-keys/delete", admin, {"access_key_id": first["access_key_id"]})
            self.assertEqual(status, 204)
            self.assertEqual(await self.key_api_status(first), 401)
            self.assertEqual(await self.key_api_status(second), 200)
            status, _ = await self.post(f"/api/admin/v1/clients/{second['id']}/delete", admin)
            self.assertEqual(status, 204)
            self.assertEqual(await self.key_api_status(second), 401)
            self.assertEqual((self.count("clients"), self.count("client_keys")), (0, 0))
            status, _ = await self.post("/api/admin/v1/clients/9999/delete", admin)
            self.assertEqual(status, 404)
            status, _, data = await self.client.request("GET", "/api/admin/v1/audit?limit=50", b"", admin)
            events = json.loads(data)["events"]
            actions = [event["action"] for event in events]
            self.assertIn("key.delete", actions)
            self.assertIn("client.delete", actions)
            dump = json.dumps(events)
            self.assertNotIn(first["secret"], dump)
            self.assertNotIn(second["secret"], dump)
        asyncio.run(run())

    def test_one_key_of_a_client_with_several_keys_keeps_the_client(self):
        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            key = await self.make_key(alice)
            extra, _ = self.app.s3.auth.create_key(key["id"])
            status, _ = await self.post("/api/user/v1/client-keys/delete", alice, {"access_key_id": key["access_key_id"]})
            self.assertEqual(status, 204)
            self.assertEqual((self.count("clients"), self.count("client_keys")), (1, 1))
            self.assertEqual(self.app.metadata.db.execute("SELECT access_key_id FROM client_keys").fetchone()[0], extra)
        asyncio.run(run())


# ---- 脚本私密授权：只使用临时目录与本地存储，不连接真实数据库或外部服务 ----

class PrivateKeyAccessTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("test encryption passphrase", "admin@example.com", "admin password")
        self.user = self.app.accounts.create_user("alice@example.com", "alice password")
        self.clients = self.app.s3.auth
        self.cid, self.ak, self.secret = self.clients.create_client_with_key("grabber", owner_user_id=self.user.id,
            grants=[(self.user.bucket_id, "", "rw")])
        self.http = Client(self.app)
        self.app.private_space.ensure_config(self.user.id, 300)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def headers(self, *, client="a" * 64, access=None):
        return {"authorization": f"Bearer {self.ak}:{self.secret}", "x-tessera-private-client": client,
                **({"x-private-access": access} if access else {})}

    def call(self, method, path, payload=None, *, access=None, client="a" * 64, raw=None):
        body = raw if raw is not None else json.dumps(payload).encode() if payload is not None else b""
        status, headers, data = asyncio.run(self.http.request(method, path, body, self.headers(client=client, access=access)))
        return status, headers, json.loads(data) if data else None

    def unlock(self):
        status, _, result = self.call("POST", "/api/v1/private/unlock", {"password": "alice password"})
        self.assertEqual(status, 200, result)
        self.assertNotIn("csrf", result)
        self.assertNotIn("token", result)
        return result["access"]

    def test_unlock_is_bound_to_key_and_script_installation(self):
        self.assertEqual(self.call("GET", "/api/v1/private/status", client="")[0], 400)
        self.assertFalse(self.call("GET", "/api/v1/private/status")[2]["unlocked"])
        self.assertEqual(self.call("POST", "/api/v1/private/unlock", {"password": "wrong"})[0], 400)
        access = self.unlock()
        self.assertTrue(self.call("GET", "/api/v1/private/status")[2]["unlocked"])
        self.assertFalse(self.call("GET", "/api/v1/private/status", client="b" * 64)[2]["unlocked"])
        self.assertEqual(self.call("GET", "/api/v1/private/folders", access=access, client="b" * 64)[0], 423)
        self.assertEqual(self.call("POST", "/api/v1/private/lock", {}, access=access)[0], 200)
        self.assertFalse(self.call("GET", "/api/v1/private/status")[2]["unlocked"])

    def test_status_does_not_extend_but_real_activity_does(self):
        with patch("tgdrive.private.time.monotonic", return_value=100):
            access = self.unlock()
        with patch("tgdrive.private.time.monotonic", return_value=350):
            self.assertEqual(self.call("GET", "/api/v1/private/status")[2]["remaining_seconds"], 50)
        with patch("tgdrive.private.time.monotonic", return_value=399):
            self.assertEqual(self.call("POST", "/api/v1/private/activity", {"active": True}, access=access)[0], 200)
        with patch("tgdrive.private.time.monotonic", return_value=650):
            self.assertTrue(self.call("GET", "/api/v1/private/status")[2]["unlocked"])
        with patch("tgdrive.private.time.monotonic", return_value=700):
            self.assertFalse(self.call("GET", "/api/v1/private/status")[2]["unlocked"])
            self.assertEqual(self.call("PUT", "/api/v1/private/files?path=.tessera-upload-test", access=access, raw=b"x")[0], 423)

    def test_private_upload_and_folder_boundaries(self):
        access = self.unlock()
        self.assertEqual(self.call("POST", "/api/v1/private/folders", {"path": "secret/"}, access=access)[0], 201)
        result = self.call("GET", "/api/v1/private/folders", access=access)
        self.assertEqual(result[2]["folders"], ["secret/"])
        self.assertEqual(result[1]["cache-control"], "no-store")
        temporary = "secret/.tessera-upload-test"
        result = self.call("PUT", f"/api/v1/private/files?path={temporary}", access=access, raw=b"hello")
        self.assertEqual((result[0], result[2]["key"]), (200, temporary))
        self.assertEqual(self.call("POST", "/api/v1/private/move", {"from": temporary, "to": "elsewhere/a.txt"}, access=access)[0], 400)
        self.assertEqual(self.call("POST", "/api/v1/private/move", {"from": temporary, "to": "secret/a.txt"}, access=access)[2]["moved"], 1)
        self.assertIsNotNone(self.app.metadata.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key=?",
            (self.user.bucket_id, PRIVATE_PREFIX + "secret/a.txt")).fetchone())
        self.assertEqual(self.call("POST", "/api/v1/private/delete", {"paths": ["secret/a.txt"]}, access=access)[0], 400)
        self.assertEqual(self.call("PUT", "/api/v1/private/files?path=secret/a.txt", access=access, raw=b"overwrite")[0], 400)
        self.assertNotEqual(self.call("GET", "/api/v1/content?path=.tgdrive/private/secret/a.txt", access=access)[0], 200)
        self.assertEqual(self.call("PUT", "/api/v1/private/files?path=.tgdrive/escape", access=access, raw=b"x")[0], 403)

    def test_key_scope_and_password_revocation(self):
        access = self.unlock()
        self.clients.disable_key(self.ak)
        self.assertEqual(self.call("GET", "/api/v1/private/folders", access=access)[0], 401)
        _, self.ak, self.secret = self.clients.create_client_with_key("limited", owner_user_id=self.user.id,
            grants=[(self.user.bucket_id, "uploads/", "rw")])
        self.assertEqual(self.call("POST", "/api/v1/private/unlock", {"password": "alice password"})[0], 403)
        _, self.ak, self.secret = self.clients.create_client_with_key("root", owner_user_id=self.user.id,
            grants=[(self.user.bucket_id, "", "rw")])
        self.unlock()
        self.app.accounts.reset_password(self.user.id, "new alice password")
        self.assertFalse(self.call("GET", "/api/v1/private/status")[2]["unlocked"])

    def test_private_downloads_require_grant_and_do_not_leak_to_normal_polling(self):
        self.app.offline.http = MemoryHttp()
        parsed = self.call("POST", "/api/v1/downloads/parse", {"input": "https://example.com/a.bin"})
        self.assertEqual(parsed[0], 200)
        items = [{"ticket": parsed[2]["candidates"][0]["ticket"], "name": "a.bin", "folder": "子目录/"}]
        self.assertEqual(self.call("POST", "/api/v1/private/downloads", {"items": items})[0], 423)
        access = self.unlock()
        status, _, result = self.call("POST", "/api/v1/private/downloads", {"items": items, "destination": "下载/"}, access=access)
        self.assertEqual(status, 201, result)
        task = result["tasks"][0]
        self.assertEqual(task["key"], "下载/子目录/a.bin")
        path = f"/downloads?ids={task['id']}"
        self.assertEqual(self.call("GET", "/api/v1" + path)[2]["tasks"], [])
        with patch("tgdrive.private.time.monotonic", return_value=self.app.private_space.grants[access].expires_at - 10):
            self.assertEqual(len(self.call("GET", "/api/v1/private" + path, access=access)[2]["tasks"]), 1)
            self.assertEqual(self.call("GET", "/api/v1/private/status")[2]["remaining_seconds"], 10)
        self.call("POST", "/api/v1/private/lock", {}, access=access)
        self.assertEqual(self.call("GET", "/api/v1/private" + path, access=access)[0], 423)

    def test_only_dedicated_unlock_page_allows_framing(self):
        directory = Path(self.temp.name) / "static"
        (directory / "grabber").mkdir(parents=True)
        (directory / "index.html").write_text("main")
        (directory / "grabber/index.html").write_text("unlock")
        self.app.static_dir = directory.resolve()
        status, headers, _ = asyncio.run(self.http.request("GET", "/", headers={}))
        self.assertEqual((status, headers["x-frame-options"]), (200, "DENY"))
        status, headers, _ = asyncio.run(self.http.request("GET", "/grabber/index.html", headers={}))
        self.assertEqual(status, 200)
        self.assertNotIn("x-frame-options", headers)
        self.assertIn("frame-ancestors *", headers["content-security-policy"])


# ---- MCP 端点（docs/mcp-design.md）：两代协议、只读工具、密钥的范围、私密空间与回收站不可见、限速与错误 ----

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
VERSION = "io.modelcontextprotocol/protocolVersion"
META = {VERSION: mcp.MODERN, "io.modelcontextprotocol/clientCapabilities": {}}


class McpTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def go(self, work):
        async def run():
            scope = Scope(self.alice.bucket_id)
            for key, data, kind in (("工作/合同.txt", "租期三年，押一付三。".encode(), "text/plain"), ("工作/图.png", PNG, "image/png"),
                                    ("个人/日记.txt", "今天下雨".encode(), "text/plain")):
                await self.app.objects.put_object(scope, key, data, len(data), kind)
            self.session = await self.client.login("user", "alice@example.com", "alice password")
            return await work()
        return asyncio.run(run())

    async def key(self, **extra):
        status, _, data = await self.client.request("POST", "/api/user/v1/clients", json.dumps({"name": "ai", **extra}).encode(), self.session)
        body = json.loads(data)
        self.assertEqual(status, 201, body)
        return {"authorization": f"Bearer {body['access_key_id']}:{body['secret']}", "host": "files.example.com"}

    async def rpc(self, auth, method, params=None, headers=None, ident=1, http="POST"):
        message = {"jsonrpc": "2.0", "method": method, **({"id": ident} if ident is not None else {}), **({"params": params} if params is not None else {})}
        status, _, data = await self.client.request(http, "/api/v1/mcp", json.dumps(message).encode(), {**auth, **(headers or {})})
        return status, (json.loads(data) if data else None)

    async def tool(self, auth, name, args):
        _, body = await self.rpc(auth, "tools/call", {"name": name, "arguments": args})
        return body["result"]

    def test_catalog_is_read_only_and_matches_the_handlers(self):
        tools = mcp.tool_list()
        self.assertEqual([tool["name"] for tool in tools], list(mcp.CATALOG))
        for tool in tools:
            self.assertEqual(TOOLS[tool["name"]].level, "read")
            self.assertTrue(tool["annotations"]["readOnlyHint"])
            self.assertFalse(tool["inputSchema"]["additionalProperties"])
            text = json.dumps(tool, ensure_ascii=False)
            for word in ("作用域", "propose", "request_scope", "管理员", "助手", "online"):
                self.assertNotIn(word, text, tool["name"])

    def test_legacy_clients_shake_hands_then_read(self):
        async def work():
            auth = await self.key(perms="ro")
            for wanted, given in (("2025-06-18", "2025-06-18"), ("2099-01-01", mcp.LEGACY[0])):
                status, body = await self.rpc(auth, "initialize", {"protocolVersion": wanted, "capabilities": {}, "clientInfo": {"name": "x", "version": "1"}})
                self.assertEqual((status, body["result"]["protocolVersion"], "tools" in body["result"]["capabilities"]), (200, given, True))
            self.assertEqual(await self.rpc(auth, "notifications/initialized", ident=None), (202, None))
            self.assertEqual((await self.rpc(auth, "ping"))[1]["result"], {})
            legacy = {"mcp-protocol-version": "2025-06-18"}
            status, body = await self.rpc(auth, "tools/list", {}, legacy)
            self.assertEqual((status, len(body["result"]["tools"]), "resultType" in body["result"]), (200, len(mcp.CATALOG), False))
            found = await self.tool(auth, "read_text_file", {"path": "/工作/合同.txt"})
            self.assertEqual((found["isError"], json.loads(found["content"][0]["text"])["content"]), (False, "租期三年，押一付三。"))
            listed = json.loads((await self.tool(auth, "list_folder", {}))["content"][0]["text"])
            self.assertEqual([item["path"] for item in listed["folders"]], ["/个人/", "/工作/"])
            image = (await self.tool(auth, "view_image", {"path": "/工作/图.png"}))["content"][0]
            self.assertEqual((image["type"], image["mimeType"], base64.b64decode(image["data"])), ("image", "image/png", PNG))
            self.assertEqual((await self.rpc(auth, "resources/list"))[1]["error"]["code"], mcp.METHOD_NOT_FOUND)
        self.go(work)

    def test_modern_clients_declare_the_version_on_every_request(self):
        async def work():
            auth = await self.key(perms="ro")
            head = lambda method, **extra: {"mcp-protocol-version": mcp.MODERN, "mcp-method": method, **extra}
            status, body = await self.rpc(auth, "server/discover", {"_meta": META}, head("server/discover"))
            self.assertEqual((status, body["result"]["resultType"], body["result"]["supportedVersions"][0], body["result"]["cacheScope"]), (200, "complete", mcp.MODERN, "private"))
            status, body = await self.rpc(auth, "tools/list", {"_meta": META}, head("tools/list"))
            self.assertEqual((status, body["result"]["resultType"], body["result"]["ttlMs"] >= 0), (200, "complete", True))
            params = {"_meta": META, "name": "search_files", "arguments": {"query": "合同"}}
            encoded = "=?base64?" + base64.b64encode(b"search_files").decode() + "?="
            for name in ("search_files", encoded):
                status, body = await self.rpc(auth, "tools/call", params, head("tools/call", **{"mcp-name": name}))
                self.assertEqual((status, "/工作/合同.txt" in body["result"]["content"][0]["text"], body["result"]["resultType"]), (200, True, "complete"))
            bad = [("tools/call", params, head("tools/call"), 400, mcp.HEADER_MISMATCH),
                   ("tools/call", params, head("tools/call", **{"mcp-name": "list_folder"}), 400, mcp.HEADER_MISMATCH),
                   ("tools/list", {"_meta": META}, head("tools/call"), 400, mcp.HEADER_MISMATCH),
                   ("tools/list", {"_meta": META}, {"mcp-method": "tools/list"}, 400, mcp.HEADER_MISMATCH),
                   ("tools/list", {"_meta": {VERSION: mcp.MODERN}}, head("tools/list"), 400, mcp.INVALID_PARAMS),
                   ("tools/list", {}, head("tools/list"), 400, mcp.INVALID_PARAMS),
                   ("tools/list", {"_meta": {**META, VERSION: "1900-01-01"}}, {"mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list"}, 400, mcp.UNSUPPORTED_VERSION),
                   ("prompts/list", {"_meta": META}, head("prompts/list"), 404, mcp.METHOD_NOT_FOUND)]
            for method, params, headers, code, error in bad:
                status, body = await self.rpc(auth, method, params, headers)
                self.assertEqual((status, body["error"]["code"], body["id"]), (code, error, 1), (method, headers))
                if error == mcp.UNSUPPORTED_VERSION:
                    self.assertIn(mcp.MODERN, body["error"]["data"]["supported"])
        self.go(work)

    def test_key_scope_private_space_and_trash_stay_closed(self):
        async def work():
            auth = await self.key(perms="ro", prefix="工作")
            self.assertIn("只能访问 /工作/", (await self.rpc(auth, "initialize", {}))[1]["result"]["instructions"])
            found = json.loads((await self.tool(auth, "search_files", {"query": "txt"}))["content"][0]["text"])
            self.assertEqual([item["path"] for item in found["files"]], ["/工作/合同.txt"])
            for path in ("/个人/日记.txt", "/", "/.tgdrive/private/x.txt", "../个人/日记.txt", "/工作/../个人/日记.txt", "私密:/x.txt", "附件:x"):
                for name in ("read_text_file", "get_file_info", "view_image"):
                    result = await self.tool(auth, name, {"path": path})
                    self.assertTrue(result["isError"], (name, path))
                    self.assertNotIn("request_scope", result["content"][0]["text"])
                    self.assertNotIn("下雨", str(result))
            status, _, _ = await self.client.request("PUT", "/api/v1/files?path=" + "a.txt", b"x", auth)
            self.assertEqual(status, 403, "只读密钥也不能写入")
            row = self.app.metadata.db.execute("SELECT detail FROM audit_log WHERE action='key.create'").fetchone()
            self.assertEqual(json.loads(row["detail"]), {"perms": "ro"}, "不记录文件夹范围")
        self.go(work)

    def test_rejects_bad_requests_without_leaking(self):
        async def work():
            auth = await self.key()
            self.assertEqual((await self.rpc({"host": "files.example.com"}, "ping"))[0], 401)
            self.assertEqual((await self.rpc(auth, "ping", headers={"origin": "https://evil.example.com"}))[0], 403)
            self.assertEqual((await self.rpc(auth, "ping", headers={"origin": "https://files.example.com"}))[0], 200)
            self.assertEqual((await self.rpc(auth, "ping", http="GET"))[0], 405)
            for body, code in ((b"{", mcp.PARSE_ERROR), (b"[]", mcp.INVALID_REQUEST), (b'{"jsonrpc":"2.0","id":null,"method":"ping"}', mcp.INVALID_REQUEST)):
                status, _, data = await self.client.request("POST", "/api/v1/mcp", body, auth)
                self.assertEqual((status, json.loads(data)["error"]["code"]), (400, code))
            self.assertEqual((await self.rpc(auth, "tools/call", {"name": "propose_delete", "arguments": {}}))[1]["error"]["code"], mcp.INVALID_PARAMS)
            result = await self.tool(auth, "read_media_text", {"path": "/工作/合同.txt", "online": True})
            self.assertIn("不支持的参数", result["content"][0]["text"])
            self.assertTrue((await self.tool(auth, "read_text_file", {"path": "/没有.txt"}))["isError"])
            for payload in ({"name": "ai", "perms": "admin"}, {"name": "ai", "prefix": "../x"}):
                status, _, _ = await self.client.request("POST", "/api/user/v1/clients", json.dumps(payload).encode(), self.session)
                self.assertEqual(status, 400)
            limiter = self.app.mcp.limiter
            for _ in range(mcp.CONCURRENT):
                limiter.enter("key:9")
            with self.assertRaises(ValueError):
                limiter.enter("key:9")
            limiter.leave("key:9")
            limiter.enter("key:9")
        self.go(work)

    def test_desktop_app_uses_the_same_tools_with_the_login_session(self):
        async def work():
            status, _, data = await self.client.request("GET", "/api/user/v1/mcp/tools", b"", self.session)
            self.assertEqual((status, len(json.loads(data)["tools"])), (200, len(mcp.CATALOG)))
            send = lambda payload, auth=self.session: self.client.request("POST", "/api/user/v1/mcp/call", json.dumps(payload).encode(), auth)
            status, _, data = await send({"name": "read_text_file", "arguments": {"path": "/个人/日记.txt"}, "timezone": "Asia/Shanghai"})
            self.assertEqual((status, "今天下雨" in json.loads(data)["content"][0]["text"]), (200, True))
            self.assertEqual((await send({"name": "propose_delete"}))[0], 400)
            self.assertIn((await send({"name": "list_folder"}, {"cookie": self.session["cookie"]}))[0], (401, 403), "需要 CSRF")
        self.go(work)

    def test_long_listings_are_cut_with_a_note(self):
        text = mcp.McpService._fit({"files": [{"path": f"/{'长' * 40}{index}"} for index in range(2000)], "next_cursor": "/x"})
        data = json.loads(text)
        self.assertLessEqual(len(text.encode()), mcp.RESULT_BYTES)
        self.assertNotIn("next_cursor", data)
        self.assertIn("更小的 limit", data["note"])
