import asyncio
import concurrent.futures
import contextlib
import contextvars
import gzip
import http.server
import io
import json
import os
import re
import socket
import socketserver
import stat
import tempfile
import threading
import time
import unittest
import zlib
from pathlib import Path
from unittest import mock
from unittest.mock import patch

from tests.support import Client
from tgdrive import app
from tgdrive.app import create_app
from tgdrive.assistant.knowledge import HELP
from tgdrive.blobengine import BlobEngine, encrypt_chunk
from tgdrive.blobstore import LocalDiskBlobStore
from tgdrive.compression import MIN_SIZE, accepts_encoding, accepts_gzip, gzip_send
from tgdrive.metadata import Metadata
from tgdrive.objects import Scope
from tgdrive.settings import normalize_origin
from tgdrive.static import _accepts
from tgdrive.telegram.client import PooledTransport, in_network_thread
from tgdrive.telegram.config import ConfiguredBlobStore
from tgdrive.version import __version__

# ---- 公开文档与静态资源无需登录，所有账号使用同一入口 ----

class DocsAccessTests(unittest.TestCase):
    def test_social_metadata_uses_public_origin_and_head_matches_get(self):
        async def run():
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                static = root / "static"
                static.mkdir()
                (static / "index.html").write_text('<head><meta property="og:url" content="/">'
                    '<meta property="og:image" content="/social.png"><meta name="twitter:image" content="/social.png"></head>', encoding="utf-8")
                (static / "social.png").write_bytes(b"image")
                app = create_app(root / "data", secure_cookies=False, static_dir=static,
                                 public_base_url="https://drive.example.com")
                client = Client(app)
                try:
                    status, headers, body = await client.request("GET", "/", headers={"host": "internal:8000"})
                    self.assertEqual(status, 200)
                    self.assertIn(b'content="https://drive.example.com/"', body)
                    self.assertEqual(body.count(b'content="https://drive.example.com/social.png"'), 2)
                    self.assertNotIn(b"internal", body)
                    status, head, data = await client.request("HEAD", "/")
                    self.assertEqual((status, data, head["content-length"]), (200, b"", headers["content-length"]))
                    self.assertEqual((await client.request("GET", "/social.png"))[2], b"image")
                    app.settings.defaults.clear()
                    status, _, body = await client.request("GET", "/s/private-token?path=hidden", headers={"host": "drive.local:8100"})
                    self.assertEqual(status, 200)
                    self.assertIn(b'content="http://drive.local:8100/"', body)
                    self.assertNotIn(b"private-token", body)
                finally:
                    app.metadata.close()
        asyncio.run(run())

    def test_docs_and_assets_are_public_for_all_roles(self):
        async def run():
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                static = root / "static"
                static.mkdir(parents=True)
                (static / "index.html").write_text("app", encoding="utf-8")
                (static / "app-docs.js").write_text("all docs", encoding="utf-8")
                app = create_app(root / "data", secure_cookies=False, static_dir=static)
                client = Client(app)
                try:
                    # 尚未初始化、未登录时也能打开完整文档入口。
                    self.assertEqual((await client.request("GET", "/docs/deploy"))[0], 200)
                    app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
                    app.accounts.create_user("alice@example.com", "alice password")
                    user = await client.login("user", "alice@example.com", "alice password")
                    admin = await client.login("admin", "admin@example.com", "admin password")

                    for auth in (None, user, admin):
                        # 页面与主应用代码统一公开，GET 与 HEAD 不依赖会话角色。
                        for path in ("/", "/docs", "/docs/", "/docs/files", "/docs/deploy", "/docs/storage-channels",
                                     "/docs/admin-assistant", "/docs/faq", "/s/token", "/admin", "/admin/",
                                     "/admin/docs/deploy", "/admin/users", "/app-docs.js"):
                            expected = b"all docs" if path.endswith(".js") else b"app"
                            with self.subTest(path=path, authenticated=auth is not None):
                                status, headers, body = await client.request("GET", path, headers=auth)
                                self.assertEqual((status, body), (200, expected))
                                status, head, body = await client.request("HEAD", path, headers=auth)
                                self.assertEqual((status, body, head["content-length"]), (200, b"", headers["content-length"]))

                    # 文档不再通过管理接口单独下发。
                    self.assertEqual((await client.request("GET", "/api/admin/v1/docs-bundle.js", headers=admin))[0], 404)

                    status, _, _ = await client.request("POST", "/api/admin/v1/lock", b"{}", admin)
                    self.assertEqual(status, 204)
                    self.assertEqual((await client.request("GET", "/docs/deploy"))[0], 200)
                finally:
                    app.metadata.close()

        asyncio.run(run())


# ---- 文档站：页面地址不重复，助手给出的帮助链接都能打开 ----

ROOT = Path(__file__).resolve().parents[1]


class DocsInventoryTests(unittest.TestCase):
    def test_page_addresses_are_unique(self):
        sources = "".join((ROOT / "web/src/docs" / name).read_text(encoding="utf-8") for name in ("docs-content.tsx", "docs-admin-content.tsx"))
        slugs = re.findall(r'slug: "([a-z0-9-]+)"', sources)
        self.assertEqual(len(slugs), len(set(slugs)), "公开文档不能包含重复页面地址")

    def test_assistant_help_links_point_to_existing_pages(self):
        source = (ROOT / "web/src/docs/docs-content.tsx").read_text(encoding="utf-8")
        slugs = set(re.findall(r'slug: "([a-z0-9-]+)"', source))
        anchors = set(re.findall(r'<H[23] id="([a-z0-9-]+)"', source))
        for topic, (_title, path, text) in HELP.items():
            for link in [path, *re.findall(r"/docs/[a-z0-9#-]+", text)]:
                page, _, anchor = link.removeprefix("/docs/").partition("#")
                self.assertIn(page, slugs, f"{topic}: {link}")
                if anchor:
                    self.assertIn(anchor, anchors, f"{topic}: {link}")


# ---- 健康检查和进程内流量指标的 HTTP 回归测试 ----

class HealthTests(unittest.TestCase):
    def test_health_endpoint_is_public_and_metrics_are_exposed_to_admin(self):
        async def run():
            with tempfile.TemporaryDirectory() as temp:
                app = create_app(Path(temp) / "data", secure_cookies=False, run_scheduler=False)
                client = Client(app)
                status, _, body = await client.request("GET", "/healthz")
                self.assertEqual(status, 200)
                self.assertEqual(body, b'{"status": "ok"}')
                status, _, _ = await client.request("GET", "/api/admin/v1/status")
                self.assertEqual(status, 200)
                app.metadata.close()

        asyncio.run(run())


# ---- JSON 响应压缩：只压缩客户端接受的、足够大的 JSON；流式目录逐段可解 ----

def run(content_type, bodies, extra=()):
    sent = []

    async def send(message):
        sent.append(message)

    async def main():
        wrapped = gzip_send(send)
        await wrapped({"type": "http.response.start", "status": 200,
                       "headers": [(b"content-type", content_type), (b"content-length", b"%d" % sum(map(len, bodies))), *extra]})
        for index, body in enumerate(bodies):
            await wrapped({"type": "http.response.body", "body": body, "more_body": index < len(bodies) - 1})
    asyncio.run(main())
    return dict(sent[0]["headers"]), [item["body"] for item in sent[1:]]


class CompressionTests(unittest.TestCase):
    def test_accept_header(self):
        for value, expected in (("gzip, br", True), ("br", False), ("", False), ("gzip;q=0", False), ("*;q=0.5", True)):
            self.assertEqual(accepts_gzip(value), expected, value)

    def test_accept_encoding_quality_and_wildcard_precedence(self):
        cases = (
            ("*;q=0, gzip;q=1", "gzip", True),
            ("gzip;q=0, *;q=1", "gzip", False),
            ("gzip;level=1;q=0.5", "gzip", True),
            ("gzip; q=0.0000", "gzip", False),
            ("gzip;q=bad", "gzip", False),
            ("br; q=0.4, *;q=0", "gzip", False),
            ("BR;Q=0.4", "br", True),
        )
        for value, coding, expected in cases:
            self.assertEqual(accepts_encoding(value, coding), expected, (value, coding))
            self.assertEqual(_accepts(value, coding), expected, (value, coding))

    def test_large_json_is_compressed_with_exact_length(self):
        data = b'{"a":"' + b"x" * MIN_SIZE + b'"}'
        headers, bodies = run(b"application/json; charset=utf-8", [data])
        self.assertEqual(headers[b"content-encoding"], b"gzip")
        self.assertEqual(int(headers[b"content-length"]), len(bodies[0]))
        self.assertEqual(gzip.decompress(bodies[0]), data)

    def test_small_json_and_file_content_are_untouched(self):
        for content_type, body in ((b"application/json", b"{}"), (b"video/mp4", b"x" * 9000)):
            headers, bodies = run(content_type, [body])
            self.assertNotIn(b"content-encoding", headers)
            self.assertEqual(bodies, [body])
        headers, _ = run(b"application/json", [b"x" * 9000], [(b"content-encoding", b"br")])
        self.assertEqual(headers[b"content-encoding"], b"br")

    def test_stream_chunks_can_be_read_as_they_arrive(self):
        lines = [b'{"done":false}\n', b'{"done":true}\n', b""]
        headers, bodies = run(b"application/x-ndjson", lines)
        self.assertNotIn(b"content-length", headers)
        decoder = zlib.decompressobj(31)
        self.assertEqual([decoder.decompress(body) for body in bodies], lines)
        self.assertTrue(decoder.eof)


# ---- 对外地址设置：管理员配置对外访问地址 ----

class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, public_base_url="http://default.test:8001")
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def test_setup_requires_long_passphrase(self):
        import tempfile as _tempfile
        with _tempfile.TemporaryDirectory() as temp:
            app = create_app(Path(temp) / "data", secure_cookies=False)
            with self.assertRaisesRegex(ValueError, "12"):
                app.accounts.setup("short pass", "admin@example.com", "admin password")
            self.assertFalse(app.accounts.status()["initialized"])
            app.metadata.close()

    def test_normalize_origin(self):
        self.assertEqual(normalize_origin(" HTTPS://Drive.Example.com:443/ ", "x"), "https://drive.example.com")
        self.assertEqual(normalize_origin("http://127.0.0.1:8001", "x"), "http://127.0.0.1:8001")
        self.assertIsNone(normalize_origin("", "x"))
        for bad in ("drive.example.com", "ftp://a.com", "https://a.com/drive", "https://a.com?x=1", "https://u:p@a.com"):
            with self.assertRaises(ValueError):
                normalize_origin(bad, "x")

    def test_admin_updates_addresses_and_everyone_sees_them(self):
        async def run():
            admin = await self.client.login("admin", "admin@example.com", "admin password")
            _, _, data = await self.client.request("GET", "/api/admin/v1/settings", headers=admin)
            self.assertEqual(json.loads(data)["public_base_url"]["effective"], "http://default.test:8001")
            self.assertNotIn("private_idle_seconds", json.loads(data))

            body = json.dumps({"public_base_url": "https://drive.example.com/", "s3_endpoint": "https://s3.example.com"}).encode()
            status, _, data = await self.client.request("POST", "/api/admin/v1/settings", body, admin)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(data)["s3_endpoint"]["value"], "https://s3.example.com")

            _, _, data = await self.client.request("GET", "/api/public/v1/config")
            self.assertEqual(json.loads(data), {"public_base_url": "https://drive.example.com", "s3_endpoint": "https://s3.example.com"})
            user = await self.client.login("user", "alice@example.com", "alice password")
            _, _, data = await self.client.request("GET", "/api/user/v1/me", headers=user)
            self.assertEqual(json.loads(data)["s3_endpoint"], "https://s3.example.com")

            # 清空后回到启动参数默认值。
            await self.client.request("POST", "/api/admin/v1/settings", json.dumps({"public_base_url": ""}).encode(), admin)
            _, _, data = await self.client.request("GET", "/api/public/v1/config")
            self.assertEqual(json.loads(data)["public_base_url"], "http://default.test:8001")
        asyncio.run(run())

    def test_validation_and_permissions(self):
        async def run():
            admin = await self.client.login("admin", "admin@example.com", "admin password")
            same = json.dumps({"public_base_url": "https://a.example.com", "s3_endpoint": "https://a.example.com:9000"}).encode()
            status, _, data = await self.client.request("POST", "/api/admin/v1/settings", same, admin)
            self.assertEqual(status, 400)
            self.assertIn("不同的域名", json.loads(data)["error"]["message"])
            status, _, _ = await self.client.request("POST", "/api/admin/v1/settings", json.dumps({"other": "x"}).encode(), admin)
            self.assertEqual(status, 400)
            status, _, _ = await self.client.request("POST", "/api/admin/v1/settings", b'{"private_idle_seconds":900}', admin)
            self.assertEqual(status, 400)
            no_csrf = {"cookie": admin["cookie"]}
            status, _, _ = await self.client.request("POST", "/api/admin/v1/settings", b'{"s3_endpoint":"https://s3.x.com"}', no_csrf)
            self.assertEqual(status, 403)
            user = await self.client.login("user", "alice@example.com", "alice password")
            status, _, _ = await self.client.request("GET", "/api/admin/v1/settings", headers={"cookie": user["cookie"]})
            self.assertEqual(status, 403)  # 已登录的普通用户：权限不足，而不是会话失效
            status, _, _ = await self.client.request("POST", "/api/admin/v1/settings", b'{"private_idle_seconds":60}', user)
            self.assertEqual(status, 403)
        asyncio.run(run())

    def test_s3_endpoint_drives_host_routing(self):
        async def run():
            admin = await self.client.login("admin", "admin@example.com", "admin password")
            await self.client.request("POST", "/api/admin/v1/settings", json.dumps({"s3_endpoint": "https://s3.example.com"}).encode(), admin)
            # 配置的 S3 主机名收到的非 /api 请求交给 S3 网关（未签名 → S3 错误 XML）。
            status, headers, body = await self.client.request("GET", "/bucket/key", headers={"host": "s3.example.com"})
            self.assertIn(b"<Error>", body)
            # 其他主机名不再走 S3。
            status, _, body = await self.client.request("GET", "/bucket/key", headers={"host": "drive.example.com"})
            self.assertNotIn(b"<Error>", body)
        asyncio.run(run())


# ---- M18：登录限流、页面安全头、连接复用与代理、并行上传与 Telegram 读取窗口 ----

class CountingHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    connections: set = set()

    def do_GET(self):
        CountingHandler.connections.add(self.client_address)
        body = b"x" * 1000
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class ConnectProxy(socketserver.ThreadingTCPServer):
    """只支持 CONNECT 的最小代理，记录隧道目标。"""
    daemon_threads = True
    allow_reuse_address = True
    tunnels: list = []

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            request = b""
            while b"\r\n\r\n" not in request:
                request += self.request.recv(1024)
            target = request.split(b" ")[1].decode()
            ConnectProxy.tunnels.append(target)
            host, port = target.rsplit(":", 1)
            upstream = socket.create_connection((host, int(port)))
            self.request.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")

            def pipe(src, dst):
                try:
                    while data := src.recv(65536):
                        dst.sendall(data)
                except OSError:
                    pass
            threading.Thread(target=pipe, args=(upstream, self.request), daemon=True).start()
            pipe(self.request, upstream)


def serve(server):
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


class TransportTests(unittest.TestCase):
    def setUp(self):
        CountingHandler.connections = set()
        self.server = serve(http.server.ThreadingHTTPServer(("127.0.0.1", 0), CountingHandler))
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/file"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_connections_are_reused(self):
        transport = PooledTransport()
        self.addCleanup(transport.close)
        with mock.patch.dict(os.environ, {"NO_PROXY": "*", "no_proxy": "*"}):
            for _ in range(10):
                response = asyncio.run(transport.request("GET", self.url, {}, None))
                self.assertEqual((response.status, len(response.body)), (200, 1000))
        self.assertEqual(len(CountingHandler.connections), 1)

    def test_requests_go_through_configured_proxy(self):
        proxy = serve(ConnectProxy(("127.0.0.1", 0), ConnectProxy.Handler))
        ConnectProxy.tunnels = []
        try:
            env = {"HTTP_PROXY": f"http://127.0.0.1:{proxy.server_address[1]}", "NO_PROXY": "", "no_proxy": ""}
            transport = PooledTransport()
            self.addCleanup(transport.close)
            with mock.patch.dict(os.environ, env):
                response = asyncio.run(transport.request("GET", self.url, {}, None))
            self.assertEqual(response.status, 200)
            self.assertEqual(ConnectProxy.tunnels, [f"127.0.0.1:{self.server.server_address[1]}"])
        finally:
            proxy.shutdown()
            proxy.server_close()


class EngineTests(unittest.IsolatedAsyncioTestCase):
    async def test_chunks_upload_in_parallel_and_in_order(self):
        with tempfile.TemporaryDirectory() as temp:
            metadata = Metadata(Path(temp) / "m.db")
            store = LocalDiskBlobStore(Path(temp) / "blobs")
            active, peak = 0, 0
            original = store.put

            async def slow_put(key, data):
                nonlocal active, peak
                active += 1
                peak = max(peak, active)
                await asyncio.sleep(0.02)
                active -= 1
                return await original(key, data)
            store.put = slow_put
            engine = BlobEngine(metadata, store, b"0" * 32, chunk_size=32, frame_size=8)
            blob = engine.begin_blob()
            data = bytes(range(250))
            result = await engine.put_part(blob, 1, [data[i:i + 10] for i in range(0, len(data), 10)])
            engine.finalize(blob, [1])
            self.assertEqual(peak, engine.upload_concurrency)
            self.assertEqual(await engine.read(blob), data)
            self.assertEqual(result.size, 250)
            metadata.close()

    def test_telegram_refs_use_larger_read_window(self):
        store = ConfiguredBlobStore.__new__(ConfiguredBlobStore)
        self.assertEqual(store.read_window('{"v":1,"bot":"1","chat":-1,"msg":1,"fid":"f"}'), 8 * 1024 * 1024)
        self.assertEqual(store.read_window("ab" * 16), 1024 * 1024)


class WebSecurityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        static = root / "static"
        static.mkdir()
        (static / "index.html").write_text("<html></html>")
        self.app = create_app(root / "data", secure_cookies=False, static_dir=static)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def login(self, password, ip):
        async def run():
            sent = []
            queue = [{"type": "http.request", "body": json.dumps({"username": "alice@example.com", "password": password}).encode(), "more_body": False}]
            async def receive():
                return queue.pop(0)
            async def send(message):
                sent.append(message)
            await self.app({"type": "http", "method": "POST", "path": "/api/user/v1/login", "query_string": b"",
                            "headers": [], "client": (ip, 1234)}, receive, send)
            return sent[0]["status"]
        return asyncio.run(run())

    def test_attacker_cannot_lock_out_user_from_another_ip(self):
        for _ in range(6):
            self.login("wrong password", "10.0.0.66")
        self.assertEqual(self.login("alice password", "10.0.0.66"), 429)
        self.assertEqual(self.login("alice password", "192.168.1.5"), 200)

    def test_one_ip_cannot_spray_many_usernames(self):
        for index in range(30):
            self.assertIn(self.login_as(f"nobody{index}", "10.9.9.9"), (401, 429))
        self.assertEqual(self.login("alice password", "10.9.9.9"), 429)

    def login_as(self, username, ip):
        async def run():
            sent = []
            queue = [{"type": "http.request", "body": json.dumps({"username": username, "password": "x"}).encode(), "more_body": False}]
            async def receive():
                return queue.pop(0)
            async def send(message):
                sent.append(message)
            await self.app({"type": "http", "method": "POST", "path": "/api/user/v1/login", "query_string": b"",
                            "headers": [], "client": (ip, 1)}, receive, send)
            return sent[0]["status"]
        return asyncio.run(run())

    def test_pages_send_security_headers(self):
        status, headers, _ = asyncio.run(self.client.request("GET", "/", headers={"host": "drive.example.test"}))
        self.assertEqual(status, 200)
        self.assertIn("frame-ancestors 'none'", headers["content-security-policy"])
        self.assertEqual(headers["x-frame-options"], "DENY")
        self.assertNotIn("strict-transport-security", headers)
        # 是否是 HTTPS 以 ASGI 的 scheme 为准：uvicorn 只会对 --trusted-proxies 里的代理采信 X-Forwarded-Proto，
        # 应用自己不再读取这个请求头，避免任何客户端伪造。
        _, headers, _ = asyncio.run(self.client.request("GET", "/", headers={"host": "drive.example.test", "x-forwarded-proto": "https"}))
        self.assertNotIn("strict-transport-security", headers)
        _, headers, _ = asyncio.run(self.client.request("GET", "/", headers={"host": "drive.example.test"}, scheme="https"))
        self.assertIn("max-age", headers["strict-transport-security"])


# ---- Telegram 网络请求使用专用线程池：默认线程池被长任务占满时，读取文件末尾等新请求不必排队 ----

class NetworkThreadTests(unittest.IsolatedAsyncioTestCase):
    async def test_network_requests_do_not_wait_for_busy_default_pool(self):
        loop = asyncio.get_running_loop()
        loop.set_default_executor(concurrent.futures.ThreadPoolExecutor(max_workers=2))
        release = threading.Event()
        busy = [asyncio.to_thread(release.wait, 5) for _ in range(4)]  # 默认线程池占满且还有排队
        await asyncio.sleep(0.05)
        started = time.monotonic()
        result = await asyncio.wait_for(in_network_thread(lambda: "tail"), timeout=1)
        self.assertEqual(result, "tail")
        self.assertLess(time.monotonic() - started, 0.5)
        release.set()
        await asyncio.gather(*busy)


# ---- 传输线程忙碌时，切换页面的元数据请求仍能返回；不连接 Telegram 或外部来源 ----

class RequestResponsivenessTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.client = Client(self.app)
        self.engine = self.app.objects.engine

    async def asyncSetUp(self):
        # 缩小线程池，确定性模拟传输工作排满全部默认线程的情况。
        asyncio.get_running_loop().set_default_executor(concurrent.futures.ThreadPoolExecutor(max_workers=2))
        self.auth = await self.client.login("user", "admin@example.com", "admin password")
        session = self.app.accounts.sessions.require(self.auth["cookie"].split("=", 1)[1])
        account = self.app.accounts.account_for_session(session)
        self.scope = Scope(account.bucket_id)
        self.file = await self.app.objects.put_object(self.scope, "docs/example.txt", b"example")

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    async def assert_pages_respond(self):
        # 同时验证目录与管理页面：两者均有真正的异步数据库查询。
        directory, users = await asyncio.wait_for(asyncio.gather(
            self.client.request("GET", "/api/user/v1/list?prefix=docs/", headers=self.auth),
            self.client.request("GET", "/api/admin/v1/users", headers=self.auth),
        ), timeout=1)
        self.assertEqual(directory[0], 200)
        self.assertEqual([item["key"] for item in json.loads(directory[2])["objects"]], ["docs/example.txt"])
        self.assertEqual(users[0], 200)

    async def wait_for_threads(self, events):
        async with asyncio.timeout(2):
            while not all(event.is_set() for event in events):
                await asyncio.sleep(0.001)

    async def test_pages_respond_while_offline_parts_are_encrypting(self):
        # 与离线下载相同的 buffered 分段写入；两路加密占满测试中的默认线程池。
        release = threading.Event()
        started = [threading.Event(), threading.Event()]
        blobs = [self.engine.begin_blob(), self.engine.begin_blob()]

        def encrypt(key, plain):
            started[plain[0]].set()
            if not release.wait(5):
                raise TimeoutError("测试没有释放加密线程")
            return encrypt_chunk(key, plain)

        with patch("tgdrive.blobengine.encrypt_chunk", side_effect=encrypt):
            writes = [asyncio.create_task(self.engine.put_part(blob, 1, bytes([index]), buffered=True))
                      for index, blob in enumerate(blobs)]
            try:
                await self.wait_for_threads(started)
                self.assertEqual(self.engine.transfers._active, 0, "离线分段未占用读取名额")
                await self.assert_pages_respond()
            finally:
                release.set()
                await asyncio.gather(*writes)

    async def test_pages_respond_while_background_cache_is_reading_disk(self):
        # 本机缓存读取已加密的数据时，慢磁盘占满默认线程池；读取名额仍有余量。
        self.engine.transfers.set_limits(4, 4)
        release = threading.Event()
        started = [threading.Event(), threading.Event()]
        count = 0
        original = self.engine.store.get

        def block():
            nonlocal count
            index = count
            count += 1
            if index < len(started):
                started[index].set()
                if not release.wait(5):
                    raise TimeoutError("测试没有释放磁盘读取线程")

        async def read(*args):
            # 和本机磁盘的读取一样在默认线程池里等待。
            await asyncio.to_thread(block)
            return await original(*args)

        async def cache():
            return b"".join([piece async for piece in self.engine.stream(
                self.file.blob_uuid, bucket_id=self.scope.bucket_id, background=True)])

        with patch.object(self.engine.store, "get", read):
            reads = [asyncio.create_task(cache()), asyncio.create_task(cache())]
            try:
                await self.wait_for_threads(started)
                self.assertLess(self.engine.transfers._active, self.engine.transfers.total)
                await self.assert_pages_respond()
            finally:
                release.set()
                self.assertEqual(await asyncio.gather(*reads), [b"example", b"example"])

    async def test_database_worker_keeps_context_and_separate_connection(self):
        marker = contextvars.ContextVar("request_marker")
        token = marker.set("navigation")
        main_connection = self.app.metadata.db

        def read():
            connection = self.app.metadata.db
            return marker.get(), connection is not main_connection, connection.execute("SELECT 42").fetchone()[0]

        try:
            self.assertEqual(await self.app.metadata.run_in_thread(read), ("navigation", True, 42))
        finally:
            marker.reset(token)
        self.assertIs(self.app.metadata.db, main_connection)


# ---- 命令行入口：版本号与审计归档导出 ----

class CliTests(unittest.TestCase):
    def test_version_flag_prints_package_version(self):
        out = io.StringIO()
        with mock.patch("sys.argv", ["tgdrive", "--version"]), contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as raised:
            app.main()
        self.assertEqual(raised.exception.code, 0)
        self.assertEqual(out.getvalue().strip(), f"tgdrive {__version__}")

    def test_audit_export_prompts_for_passphrase_and_reports_failures(self):
        # 曾因缺少 getpass 导入而在提示口令时直接崩溃。
        with tempfile.TemporaryDirectory() as temp, mock.patch("getpass.getpass", return_value="wrong") as prompt:
            target = Path(temp) / "audit.jsonl"
            with self.assertRaises(SystemExit) as raised:
                app.audit_export_main([str(Path(temp) / "missing.tgdbak"), "--output", str(target)])
            prompt.assert_called_once()
            self.assertIn("导出失败", str(raised.exception.code))
            self.assertFalse(target.exists())
            self.assertEqual(list(Path(temp).iterdir()), [])


# ---- 数据目录不可写时给出明确的错误，而不是 sqlite 的 “unable to open database file” ----

@unittest.skipIf(os.geteuid() == 0, "root 不受目录权限限制")
class DataDirTests(unittest.TestCase):
    def test_unwritable_data_dir_gives_a_clear_message(self):
        with tempfile.TemporaryDirectory() as temp:
            data = Path(temp) / "data"
            data.mkdir()
            data.chmod(stat.S_IRUSR | stat.S_IXUSR)
            try:
                with self.assertRaises(SystemExit) as raised:
                    create_app(data)
            finally:
                data.chmod(stat.S_IRWXU)
            message = str(raised.exception)
            self.assertIn("不可写", message)
            self.assertIn("10001", message)  # 提示 Docker 容器默认以 10001 运行

    def test_writable_data_dir_works(self):
        with tempfile.TemporaryDirectory() as temp:
            app = create_app(Path(temp) / "new" / "data", secure_cookies=False)
            app.metadata.close()
