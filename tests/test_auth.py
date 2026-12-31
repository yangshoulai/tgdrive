import asyncio
import datetime as dt
import hashlib
import hmac
import json
import re
import tempfile
import time
import unittest
from pathlib import Path

from tests.support import Client
from tgdrive.accounts import AccountService
from tgdrive.api import AdminApi, UserApi
from tgdrive.app import create_app
from tgdrive.asgi import TgDriveASGI
from tgdrive.authn import AuthenticationError, CsrfError, SessionManager, hash_password, verify_password
from tgdrive.blobengine import BlobEngine
from tgdrive.blobstore import LocalDiskBlobStore
from tgdrive.keystore import KeyStore
from tgdrive.metadata import Metadata
from tgdrive.s3.sigv4 import SigV4Verifier
from tgdrive.version import __version__

# ---- auth ----

class M5Tests(unittest.TestCase):
    def test_password_hash_and_session_csrf(self):
        encoded = hash_password("correct horse battery")
        self.assertTrue(verify_password("correct horse battery", encoded))
        self.assertFalse(verify_password("wrong password", encoded))
        manager = SessionManager(ttl=60)
        session = manager.create(1, "admin", "admin")
        self.assertEqual(manager.require(session.token, role="admin").user_id, 1)
        with self.assertRaises(CsrfError):
            manager.require(session.token, mutation=True, csrf="bad")
        manager.require(session.token, mutation=True, csrf=session.csrf_token)

    def test_setup_login_user_bucket_and_lock(self):
        with tempfile.TemporaryDirectory() as temp:
            metadata = Metadata(Path(temp) / "meta.db")
            keys = KeyStore(metadata)
            accounts = AccountService(metadata, keys)
            admin = accounts.setup("encryption passphrase", "admin@example.com", "admin password")
            self.assertEqual(admin.role, "admin")
            self.assertTrue(accounts.status()["initialized"])
            self.assertTrue(accounts.status()["unlocked"])
            session = accounts.login("admin@example.com", "admin password", role="admin")
            user = accounts.create_user("alice@example.com", "alice password")
            self.assertIsNotNone(user.bucket_id)
            self.assertEqual(accounts.account_for_session(session).bucket_id, admin.bucket_id)
            with self.assertRaises(AuthenticationError):
                accounts.login("alice@example.com", "bad password")
            keys.lock()
            self.assertFalse(accounts.status()["unlocked"])

    def test_cancelled_password_work_keeps_its_slot_until_finished(self):
        import asyncio
        import threading

        from tgdrive.work import PasswordWork
        started, release = threading.Event(), threading.Event()
        second_started = threading.Event()
        def slow():
            started.set()
            if not release.wait(5):
                raise RuntimeError("计算等待超时")
        async def run():
            work = PasswordWork(concurrency=1)
            first = asyncio.create_task(work.run(slow))
            for _ in range(500):
                if started.is_set():
                    break
                await asyncio.sleep(0.001)
            self.assertTrue(started.is_set())
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            second = asyncio.create_task(work.run(second_started.set))
            try:
                await asyncio.sleep(0.01)
                self.assertFalse(second_started.is_set())
            finally:
                release.set()
            await second
            self.assertTrue(second_started.is_set())
        asyncio.run(run())

    def test_async_login_does_not_block_or_accept_disabled_account(self):
        import asyncio
        import threading
        from unittest import mock
        with tempfile.TemporaryDirectory() as temp:
            metadata = Metadata(Path(temp) / "meta.db")
            keys = KeyStore(metadata)
            accounts = AccountService(metadata, keys)
            accounts.setup("encryption passphrase", "admin@example.com", "admin password")
            user = accounts.create_user("alice@example.com", "alice password")
            entered, release = threading.Event(), threading.Event()
            def verify(*args):
                entered.set()
                if not release.wait(5):
                    raise RuntimeError("校验等待超时")
                return True
            async def run():
                pending = asyncio.create_task(accounts.alogin("alice@example.com", "alice password"))
                try:
                    for _ in range(500):
                        if entered.is_set():
                            break
                        await asyncio.sleep(0.001)
                    self.assertTrue(entered.is_set(), "密码计算应在后台运行")
                    accounts.set_account_status(user.id, "disabled")
                finally:
                    release.set()
                with self.assertRaises(AuthenticationError):
                    await pending
            try:
                with mock.patch("tgdrive.accounts.verify_password", side_effect=verify):
                    asyncio.run(run())
            finally:
                metadata.close()

    def test_admin_and_user_api_flow(self):
        import asyncio
        async def run():
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                metadata = Metadata(root / "meta.db")
                keys = KeyStore(metadata)
                accounts = AccountService(metadata, keys)
                from tgdrive.objects import ObjectService
                from tgdrive.s3.auth import ClientAuthStore
                objects = ObjectService(metadata, BlobEngine(metadata, LocalDiskBlobStore(root / "blobs"), b"0" * 32,
                                                             chunk_size=32, frame_size=8))
                admin_api = AdminApi(accounts, objects, ClientAuthStore(metadata, keystore=keys))
                admin_api.setup("encryption passphrase", "admin@example.com", "admin password")
                # 初始化后客户端密钥服务必须使用实际解锁的 KEK。
                admin = admin_api.login("admin@example.com", "admin password")
                user = admin_api.create_user(admin["session"], admin["csrf_token"], "alice@example.com", "alice password")
                self.assertEqual(admin_api.list_users(admin["session"])[1]["username"], "alice@example.com")
                created_client = admin_api.create_client(admin["session"], admin["csrf_token"], "backup", [])
                clients = admin_api.list_clients(admin["session"])
                self.assertEqual(clients[0]["name"], "backup")
                admin_api.disable_client_key(admin["session"], admin["csrf_token"], created_client["access_key_id"])
                user_api = UserApi(accounts, objects)
                # 统一登录：管理员也能登录文件空间并使用自己的存储桶，普通用户的会话调用不了管理接口。
                admin_session = user_api.login("admin@example.com", "admin password")
                self.assertEqual(admin_session["role"], "admin")
                await user_api.put(admin_session["session"], admin_session["csrf_token"], "mine.txt", b"x", "text/plain")
                self.assertEqual(user_api.me(admin_session["session"])["role"], "admin")
                login = user_api.login("alice@example.com", "alice password")
                with self.assertRaises(PermissionError):
                    admin_api.list_users(login["session"])
                await user_api.put(login["session"], login["csrf_token"], "docs/a.txt", b"hello", "text/plain")
                listing = await user_api.list(login["session"], prefix="docs/")
                self.assertEqual(listing["objects"][0]["key"], "docs/a.txt")
                info, stream = await user_api.content(login["session"], "docs/a.txt", 1, 4)
                self.assertEqual((info.size, b"".join([part async for part in stream])), (5, b"ell"))
                admin_api.set_user_status(admin["session"], admin["csrf_token"], user["id"], "disabled")
                self.assertEqual(admin_api.list_users(admin["session"])[1]["status"], "disabled")
                metadata.close()
        asyncio.run(run())

    def test_asgi_setup_login_and_status(self):
        import asyncio
        async def run():
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                metadata = Metadata(root / "meta.db")
                keys = KeyStore(metadata)
                accounts = AccountService(metadata, keys)
                from tgdrive.objects import ObjectService
                from tgdrive.s3.auth import ClientAuthStore
                objects = ObjectService(metadata, BlobEngine(metadata, LocalDiskBlobStore(root / "blobs"), b"1" * 32,
                                                             chunk_size=32, frame_size=8))
                app = TgDriveASGI(AdminApi(accounts, objects, ClientAuthStore(metadata, b"1" * 32)), UserApi(accounts, objects))

                async def request(method, path, body=b"", headers=None):
                    sent = []
                    queue = [{"type": "http.request", "body": body, "more_body": False}]
                    async def receive():
                        if queue:
                            return queue.pop(0)
                        await asyncio.Future()
                    async def send(message): sent.append(message)
                    await app({"type": "http", "method": method, "path": path.split("?", 1)[0],
                               "query_string": path.split("?", 1)[1].encode() if "?" in path else b"",
                               "headers": [(k.encode(), v.encode()) for k, v in (headers or {}).items()]}, receive, send)
                    return sent

                status = await request("GET", "/api/admin/v1/status")
                self.assertEqual(status[0]["status"], 200)
                setup = await request("POST", "/api/admin/v1/setup", b'{"passphrase":"encryption passphrase","username":"admin@example.com","password":"admin password"}', {"content-type":"application/json"})
                self.assertEqual(setup[0]["status"], 201)
                app.admin.accounts.create_user("alice@example.com", "alice password")
                login_messages = await request("POST", "/api/user/v1/login", b'{"username":"alice@example.com","password":"alice password"}', {"content-type":"application/json"})
                login_body = json.loads(login_messages[-1]["body"])
                cookie = login_messages[0]["headers"]
                session_cookie = next(value.decode() for key, value in cookie if key.lower() == b"set-cookie").split(";", 1)[0]
                auth_headers = {"cookie": session_cookie, "x-csrf-token": login_body["csrf_token"], "content-length": "5"}
                put = await request("PUT", "/api/user/v1/files?path=hello.txt", b"hello", auth_headers)
                self.assertEqual(put[0]["status"], 200)
                content = await request("GET", "/api/user/v1/content?path=hello.txt", b"", {"cookie": session_cookie, "range": "bytes=1-3"})
                self.assertEqual(content[0]["status"], 206)
                self.assertEqual(b"".join(message.get("body", b"") for message in content[1:]), b"ell")
                metadata.close()
        asyncio.run(run())

    def test_application_factory_keeps_keystore_dynamic(self):
        with tempfile.TemporaryDirectory() as temp:
            app = create_app(temp)
            self.assertFalse(app.keystore.unlocked)
            self.assertEqual(app.accounts.status()["initialized"], False)
            app.metadata.close()

    def test_asgi_mounts_s3_signed_routes(self):
        import asyncio

        async def run():
            with tempfile.TemporaryDirectory() as temp:
                app = create_app(temp)
                app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
                bucket_id = app.objects.create_bucket("s3-test")
                client_id = app.s3.auth.create_client("asgi-test")
                access_key, secret = app.s3.auth.create_key(client_id)
                app.s3.auth.grant(client_id, bucket_id, "", "rw")
                verifier = SigV4Verifier()
                now = dt.datetime.now(dt.UTC)

                def signed(method: str, path: str, body: bytes = b""):
                    stamp = now.strftime("%Y%m%dT%H%M%SZ")
                    date = now.strftime("%Y%m%d")
                    payload = hashlib.sha256(body).hexdigest()
                    signed_names = "host;x-amz-content-sha256;x-amz-date"
                    canonical = "\n".join((method, path, "", "host:s3.example.test\n"
                                             "x-amz-content-sha256:" + payload + "\n"
                                             "x-amz-date:" + stamp + "\n", signed_names, payload))
                    scope = f"{date}/us-east-1/s3/aws4_request"
                    string_to_sign = "\n".join(("AWS4-HMAC-SHA256", stamp, scope,
                                                 hashlib.sha256(canonical.encode()).hexdigest()))
                    signature = hmac.new(verifier._signing_key(secret, date, "us-east-1", "s3"),
                                         string_to_sign.encode(), hashlib.sha256).hexdigest()
                    return {
                        "host": "s3.example.test",
                        "x-amz-date": stamp,
                        "x-amz-content-sha256": payload,
                        "authorization": (
                            f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, "
                            f"SignedHeaders={signed_names}, Signature={signature}"
                        ),
                    }

                async def request(method: str, path: str, body: bytes = b""):
                    headers = signed(method, path, body)
                    sent = []
                    queue = [{"type": "http.request", "body": body, "more_body": False}]

                    async def receive():
                        return queue.pop(0)

                    async def send(message):
                        sent.append(message)

                    await app({"type": "http", "method": method, "path": path,
                               "query_string": b"", "scheme": "http",
                               "headers": [(key.encode(), value.encode()) for key, value in headers.items()]},
                              receive, send)
                    return sent

                put = await request("PUT", "/s3-test/hello.txt", b"hello")
                self.assertEqual(put[0]["status"], 200)
                get = await request("GET", "/s3-test/hello.txt")
                self.assertEqual(get[0]["status"], 200)
                self.assertEqual(b"".join(message.get("body", b"") for message in get[1:]), b"hello")
                root = await request("GET", "/")
                self.assertEqual(root[0]["status"], 200)
                self.assertIn(b"s3-test", b"".join(message.get("body", b"") for message in root[1:]))
                head = await request("HEAD", "/s3-test")
                self.assertEqual(head[0]["status"], 200)
                app.metadata.close()

        asyncio.run(run())

    def test_asgi_host_routing_serves_static_spa(self):
        import asyncio

        async def run():
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                static = root / "dist"
                static.mkdir()
                (static / "index.html").write_text("<html>tgdrive</html>", encoding="utf-8")
                app = create_app(root / "data", static_dir=static, s3_host="s3.example.test")
                sent = []
                queue = [{"type": "http.request", "body": b"", "more_body": False}]

                async def receive():
                    return queue.pop(0)

                async def send(message):
                    sent.append(message)

                await app({"type": "http", "method": "GET", "path": "/admin",
                           "query_string": b"", "headers": [(b"host", b"drive.example.test")]}, receive, send)
                self.assertEqual(sent[0]["status"], 200)
                self.assertIn(b"tgdrive", sent[-1]["body"])
                app.metadata.close()

        asyncio.run(run())

    def test_static_serves_desktop_entry(self):
        """桌面端界面在 /desktop/ 下有自己的入口；旧版构建没有它时退回网页端（docs/desktop-client-design.md §7.5）。"""
        import asyncio

        async def run():
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                static = root / "dist"
                static.mkdir()
                (static / "index.html").write_text("<html>web</html>", encoding="utf-8")
                app = create_app(root / "data", static_dir=static)

                async def get(path):
                    sent = []

                    async def receive():
                        return {"type": "http.request", "body": b"", "more_body": False}

                    async def send(message):
                        sent.append(message)
                    await app({"type": "http", "method": "GET", "path": path, "query_string": b"",
                               "headers": [(b"host", b"drive.example.test")]}, receive, send)
                    statuses.append(sent[0]["status"])
                    return sent[-1]["body"]

                statuses = []
                self.assertIn(b"web", await get("/desktop/"))
                (static / "desktop").mkdir()
                (static / "desktop" / "index.html").write_text("<html>desktop</html>", encoding="utf-8")
                self.assertIn(b"desktop", await get("/desktop/"))
                self.assertIn(b"desktop", await get("/desktop/files"))
                self.assertIn(b"web", await get("/desktopx"))
                self.assertEqual({200}, set(statuses))
                # 更新前的页面来取旧分块：不能把入口页当成脚本返回。
                for path in ("/desktop/chunk-settings-0950975bf9cc.js", "/app-0950975bf9cc.css", "/preview-text-0950975bf9cc.js",
                             "/engine-AB12CD34.js", "/grabber/app-0950975bf9cc.js", "/pdfjs/5.0.0/pdf.worker.js"):
                    self.assertNotIn(b"<html>", await get(path))
                    self.assertEqual(404, statuses.pop(), path)
                self.assertIn(b"web", await get("/"))
                app.metadata.close()

        asyncio.run(run())

    def test_static_serves_precompressed_assets(self):
        import asyncio

        async def run():
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                static = root / "dist"
                static.mkdir()
                (static / "index.html").write_text("<html>tgdrive</html>", encoding="utf-8")
                (static / "index.html.gz").write_bytes(b"never")
                (static / "app-0123456789ab.js").write_bytes(b"plain")
                (static / "app-0123456789ab.js.br").write_bytes(b"brotli")
                (static / "app-0123456789ab.js.gz").write_bytes(b"gzip")
                app = create_app(root / "data", static_dir=static)

                async def get(path, encoding=None):
                    sent = []

                    async def receive():
                        return {"type": "http.request", "body": b"", "more_body": False}

                    async def send(message):
                        sent.append(message)
                    headers = [(b"host", b"drive.example.test")] + ([(b"accept-encoding", encoding.encode())] if encoding else [])
                    await app({"type": "http", "method": "GET", "path": path, "query_string": b"", "headers": headers}, receive, send)
                    return {k.decode().lower(): v.decode() for k, v in sent[0]["headers"]}, sent[-1]["body"]

                headers, body = await get("/app-0123456789ab.js", "gzip, deflate, br")
                self.assertEqual((body, headers["content-encoding"], headers["content-type"]), (b"brotli", "br", "text/javascript"))
                self.assertEqual(headers["vary"], "Accept-Encoding")
                headers, body = await get("/app-0123456789ab.js", "gzip, br;q=0")
                self.assertEqual((body, headers["content-encoding"]), (b"gzip", "gzip"))
                headers, body = await get("/app-0123456789ab.js")
                self.assertEqual(body, b"plain")
                self.assertNotIn("content-encoding", headers)
                headers, body = await get("/", "gzip")
                self.assertIn(b"tgdrive", body, "index.html 由服务端改写，不使用预压缩文件")
                self.assertNotIn("content-encoding", headers)
                app.metadata.close()

        asyncio.run(run())


# ---- 统一登录：全站一个会话 Cookie，菜单与权限由账号角色决定 ----

class UnifiedAuthTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    async def login(self, username, password):
        status, headers, data = await self.client.request(
            "POST", "/api/auth/v1/login", json.dumps({"username": username, "password": password}).encode())
        return status, headers, json.loads(data) if data else None

    @staticmethod
    def auth(headers, body):
        return {"cookie": headers["set-cookie"].split(";", 1)[0], "x-csrf-token": body["csrf_token"]}

    def test_one_cookie_serves_files_and_admin_for_admin_only(self):
        async def run():
            status, headers, body = await self.login("admin@example.com", "admin password")
            self.assertEqual((status, body["role"]), (200, "admin"))
            cookie = headers["set-cookie"]
            self.assertTrue(cookie.startswith("tg_session="))
            self.assertIn("Path=/api", cookie)
            self.assertIn("HttpOnly", cookie)
            admin = self.auth(headers, body)

            # 管理员：自己的文件空间 + 管理接口，同一个会话
            status, _, _ = await self.client.request("PUT", "/api/user/v1/files?path=mine.txt", b"hello",
                                                     {**admin, "content-length": "5"})
            self.assertEqual(status, 200)
            status, _, data = await self.client.request("GET", "/api/user/v1/list", b"", admin)
            self.assertEqual([item["key"] for item in json.loads(data)["objects"]], ["mine.txt"])
            status, _, data = await self.client.request("GET", "/api/admin/v1/users", b"", admin)
            self.assertEqual(status, 200)
            self.assertEqual(sorted(user["username"] for user in json.loads(data)), ["admin@example.com", "alice@example.com"])
            status, _, data = await self.client.request("GET", "/api/admin/v1/version", b"", admin)
            self.assertEqual((status, json.loads(data)["version"]), (200, __version__))
            status, _, data = await self.client.request("GET", "/api/auth/v1/me", b"", admin)
            me = json.loads(data)
            self.assertEqual((status, me["role"], me["unlocked"], me["bucket_id"] is not None), (200, "admin", True, True))

            # 普通用户：同样的入口，只能用文件空间，所有管理接口被拒绝
            status, headers, body = await self.login("alice@example.com", "alice password")
            self.assertEqual((status, body["role"]), (200, "user"))
            alice = self.auth(headers, body)
            status, _, _ = await self.client.request("PUT", "/api/user/v1/files?path=a.txt", b"x", {**alice, "content-length": "1"})
            self.assertEqual(status, 200)
            for method, path in (("GET", "/api/admin/v1/users"), ("GET", "/api/admin/v1/settings"), ("GET", "/api/admin/v1/audit"),
                                 ("GET", "/api/admin/v1/objects"), ("GET", "/api/admin/v1/version")):
                status, _, _ = await self.client.request(method, path, b"", alice)
                self.assertEqual(status, 403, path)
            status, _, _ = await self.client.request("POST", "/api/admin/v1/users", b'{"username":"x","password":"password1"}', alice)
            self.assertIn(status, (401, 403))
            # 用户看不到管理员的文件
            status, _, data = await self.client.request("GET", "/api/user/v1/list", b"", alice)
            self.assertEqual([item["key"] for item in json.loads(data)["objects"]], ["a.txt"])
        asyncio.run(run())

    def test_logout_clears_the_single_cookie(self):
        async def run():
            _, headers, body = await self.login("alice@example.com", "alice password")
            alice = self.auth(headers, body)
            status, headers, _ = await self.client.request("POST", "/api/auth/v1/logout", b"", alice)
            self.assertEqual(status, 204)
            self.assertIn("tg_session=;", headers["set-cookie"])
            self.assertIn("Max-Age=0", headers["set-cookie"])
            status, _, _ = await self.client.request("GET", "/api/auth/v1/me", b"", alice)
            self.assertEqual(status, 401)
        asyncio.run(run())

    def test_password_change_works_for_both_roles_through_one_endpoint(self):
        async def run():
            for username, old in (("admin@example.com", "admin password"), ("alice@example.com", "alice password")):
                _, headers, body = await self.login(username, old)
                auth = self.auth(headers, body)
                payload = json.dumps({"old_password": old, "new_password": "brand new pass"}).encode()
                status, _, _ = await self.client.request("POST", "/api/auth/v1/password", payload, auth)
                self.assertEqual((username, status), (username, 204))
                status, _, _ = await self.login(username, "brand new pass")
                self.assertEqual(status, 200)
        asyncio.run(run())

    def test_locked_system_only_lets_admin_in_to_unlock(self):
        async def run():
            _, headers, body = await self.login("admin@example.com", "admin password")
            admin = self.auth(headers, body)
            status, _, _ = await self.client.request("POST", "/api/admin/v1/lock", b"{}", admin)
            self.assertEqual(status, 204)

            status, _, body = await self.login("alice@example.com", "alice password")
            self.assertEqual(status, 503)
            status, headers, body = await self.login("admin@example.com", "admin password")
            self.assertEqual((status, body["role"]), (200, "admin"))
            admin = self.auth(headers, body)
            status, _, data = await self.client.request("GET", "/api/auth/v1/me", b"", admin)
            self.assertEqual((status, json.loads(data)["unlocked"]), (200, False))
            status, _, _ = await self.client.request("GET", "/api/user/v1/list", b"", admin)
            self.assertEqual(status, 503)
            status, _, data = await self.client.request(
                "POST", "/api/admin/v1/unlock", json.dumps({"passphrase": "encryption passphrase"}).encode(), admin)
            self.assertEqual((status, json.loads(data)["unlocked"]), (200, True))
            status, _, _ = await self.client.request("GET", "/api/user/v1/list", b"", admin)
            self.assertEqual(status, 200)
            status, _, _ = await self.login("alice@example.com", "alice password")
            self.assertEqual(status, 200)
        asyncio.run(run())

    def test_failed_logins_do_not_reveal_role_or_lock_state(self):
        async def run():
            status, _, _ = await self.login("alice@example.com", "wrong password")
            self.assertEqual(status, 401)
            status, _, _ = await self.login("nobody@example.com", "whatever password")
            self.assertEqual(status, 401)
        asyncio.run(run())


# ---- “保持登录”：长期会话持久化到数据库（只存令牌哈希），服务重启后仍有效，退出、改密码、禁用、锁定时立即失效 ----

class RememberLoginTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.data = Path(self.temp.name) / "data"
        self.app = create_app(self.data, secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def restart(self):
        """模拟重启服务：新进程、内存会话丢失、系统处于锁定状态。"""
        self.app.metadata.close()
        self.app = create_app(self.data, secure_cookies=False)
        self.client = Client(self.app)

    async def login(self, username="alice@example.com", password="alice password", remember=None):
        payload = {"username": username, "password": password}
        if remember is not None:
            payload["remember"] = remember
        status, headers, data = await self.client.request("POST", "/api/auth/v1/login", json.dumps(payload).encode())
        self.assertEqual(status, 200, data)
        body = json.loads(data)
        return headers["set-cookie"], {"cookie": headers["set-cookie"].split(";", 1)[0], "x-csrf-token": body["csrf_token"]}, body

    async def me(self, auth):
        status, _, data = await self.client.request("GET", "/api/auth/v1/me", b"", {"cookie": auth["cookie"]})
        return status, (json.loads(data) if status == 200 else None)

    def unlock(self):
        self.app.accounts.keystore.unlock("encryption passphrase")

    def test_cookie_lifetime_depends_on_remember(self):
        async def run():
            cookie, _, body = await self.login()
            self.assertEqual((int(re.search(r"Max-Age=(\d+)", cookie).group(1)), body["remember"]), (12 * 3600, False))
            cookie, _, body = await self.login(remember=True)
            age = int(re.search(r"Max-Age=(\d+)", cookie).group(1))
            self.assertTrue(30 * 86400 - 5 <= age <= 30 * 86400, age)
            self.assertTrue(body["remember"])
            self.assertLessEqual(abs(body["expires_at"] - (time.time() + 30 * 86400)), 5)
        asyncio.run(run())

    def test_remembered_session_survives_a_restart_but_a_normal_one_does_not(self):
        async def run():
            _, remembered, _ = await self.login(remember=True)
            _, ordinary, _ = await self.login(remember=False)
            self.restart()
            self.unlock()
            status, me = await self.me(remembered)
            self.assertEqual((status, me["username"], me["remember"], me["csrf_token"]), (200, "alice@example.com", True, remembered["x-csrf-token"]))
            self.assertEqual((await self.me(ordinary))[0], 401)
            # 恢复的会话和原来一样能做写操作（CSRF 令牌不变）
            status, _, _ = await self.client.request("PUT", "/api/user/v1/files?path=a.txt", b"x", {**remembered, "content-length": "1"})
            self.assertEqual(status, 200)
        asyncio.run(run())

    def test_login_devices_can_be_listed_and_signed_out(self):
        """登录设备：列出设备描述与当前设备，退出单台或其他全部设备；重启后仍能列出并退出持久会话；程序代用的会话不列出。"""
        mac_chrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36"
        desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Tessera/1.0.0-beta.44 Chrome/140.0 Electron/38.0 Safari/537.36"
        async def login(agent, remember):
            status, headers, data = await self.client.request("POST", "/api/auth/v1/login", json.dumps(
                {"username": "alice@example.com", "password": "alice password", "remember": remember}).encode(), {"user-agent": agent})
            self.assertEqual(status, 200, data)
            return {"cookie": headers["set-cookie"].split(";", 1)[0], "x-csrf-token": json.loads(data)["csrf_token"]}
        async def devices(auth):
            status, _, data = await self.client.request("GET", "/api/user/v1/sessions", b"", auth)
            self.assertEqual(status, 200, data)
            return json.loads(data)
        async def post(auth, path):
            return (await self.client.request("POST", path, b"{}", auth))[0]
        async def run():
            web = await login(mac_chrome, True)
            app = await login(desktop, True)
            phone = await login("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", False)
            self.app.accounts.sessions.create(self.alice.id, "alice@example.com", "user", listed=False)
            items = await devices(web)
            self.assertEqual(sorted(item["device"] for item in items), ["Chrome · macOS", "Safari · iOS", "Tessera 桌面版 · Windows"])
            self.assertEqual([item["device"] for item in items if item["current"]], ["Chrome · macOS"])
            self.assertTrue(all(len(item["id"]) == 16 and "token" not in item for item in items))
            current = next(item["id"] for item in items if item["current"])
            phone_id = next(item["id"] for item in items if item["device"] == "Safari · iOS")
            self.assertEqual(await post(web, f"/api/user/v1/sessions/{current}/revoke"), 400)
            self.assertEqual(await post(web, f"/api/user/v1/sessions/{phone_id}/revoke"), 204)
            self.assertEqual((await self.me(phone))[0], 401)
            self.assertEqual(await post(web, f"/api/user/v1/sessions/{phone_id}/revoke"), 404)

            # 重启后桌面版的会话只在数据库里（还没被再次使用），仍能列出并退出。
            self.restart(); self.unlock()
            items = await devices(web)
            self.assertEqual(sorted(item["device"] for item in items), ["Chrome · macOS", "Tessera 桌面版 · Windows"])
            status, _, data = await self.client.request("POST", "/api/user/v1/sessions/revoke-others", b"{}", web)
            self.assertEqual((status, json.loads(data)), (200, {"revoked": 1}))
            self.assertEqual((await self.me(app))[0], 401)
            self.assertEqual([item["device"] for item in await devices(web)], ["Chrome · macOS"])
            self.assertEqual((await self.me(web))[0], 200)
        asyncio.run(run())

    def test_only_the_hash_of_the_token_is_stored(self):
        async def run():
            _, auth, _ = await self.login(remember=True)
            token = auth["cookie"].split("=", 1)[1]
            rows = self.app.metadata.db.execute("SELECT token_hash, csrf_token FROM sessions").fetchall()
            self.assertEqual(len(rows), 1)
            self.assertNotEqual(rows[0]["token_hash"], token)
            dump = "\n".join(self.app.metadata.db.iterdump())
            self.assertNotIn(token, dump)
            # 普通会话不落库
            await self.login(remember=False)
            self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 1)
        asyncio.run(run())

    def test_logout_password_change_disable_and_lock_end_remembered_sessions(self):
        async def run():
            _, first, _ = await self.login(remember=True)
            status, _, _ = await self.client.request("POST", "/api/auth/v1/logout", b"", first)
            self.assertEqual(status, 204)
            self.restart(); self.unlock()
            self.assertEqual((await self.me(first))[0], 401)

            _, second, _ = await self.login(remember=True)
            _, other_device, _ = await self.login(remember=True)
            payload = json.dumps({"old_password": "alice password", "new_password": "another password"}).encode()
            status, _, _ = await self.client.request("POST", "/api/auth/v1/password", payload, second)
            self.assertEqual(status, 204)
            self.restart(); self.unlock()
            # 改密码后其他设备上的登录失效，只保留当前这一个
            self.assertEqual((await self.me(other_device))[0], 401)
            self.assertEqual((await self.me(second))[0], 200)

            _, third, _ = await self.login(password="another password", remember=True)
            self.app.accounts.set_account_status(self.alice.id, "disabled")
            self.restart(); self.unlock()
            self.assertEqual((await self.me(third))[0], 401)
            self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0)

            self.app.accounts.set_account_status(self.alice.id, "active")
            _, fourth, _ = await self.login(password="another password", remember=True)
            _, admin, _ = await self.login("admin@example.com", "admin password", remember=True)
            status, _, _ = await self.client.request("POST", "/api/admin/v1/lock", b"{}", admin)
            self.assertEqual(status, 204)
            self.restart(); self.unlock()
            self.assertEqual((await self.me(fourth))[0], 401)
            self.assertEqual((await self.me(admin))[0], 401)
        asyncio.run(run())

    def test_expired_remembered_session_is_rejected_and_removed(self):
        async def run():
            _, auth, _ = await self.login(remember=True)
            self.app.metadata.db.execute("UPDATE sessions SET expires_at = ?", (time.time() - 1,))
            self.app.metadata.db.commit()
            self.restart(); self.unlock()
            self.assertEqual((await self.me(auth))[0], 401)
            self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0)
        asyncio.run(run())

    def test_remembered_user_after_restart_sees_the_locked_state_until_unlocked(self):
        async def run():
            _, auth, _ = await self.login(remember=True)
            self.restart()  # 重启后系统锁定
            status, me = await self.me(auth)
            self.assertEqual((status, me["unlocked"]), (200, False))
            status, _, _ = await self.client.request("GET", "/api/user/v1/list", b"", {"cookie": auth["cookie"]})
            self.assertEqual(status, 503)
            self.unlock()
            status, _, _ = await self.client.request("GET", "/api/user/v1/list", b"", {"cookie": auth["cookie"]})
            self.assertEqual(status, 200)
        asyncio.run(run())
