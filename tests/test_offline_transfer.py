import asyncio
import gzip
import hashlib
import shutil
import socket
import struct
import subprocess
import tempfile
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from unittest import mock
from unittest.mock import AsyncMock, patch

from tests.support import BytesHttp, MemoryHttp, ScriptedHttp
from tgdrive.app import create_app
from tgdrive.metadata import Metadata
from tgdrive.objects import Scope
from tgdrive.offline import platforms, service
from tgdrive.offline.http import DownloadError, SafeHttpClient, TransientError
from tgdrive.offline.mp4 import Defragmenter, _boxes, is_fragmented
from tgdrive.offline.parallel import ordered
from tgdrive.offline.platforms import track_stream
from tgdrive.offline.request import DownloadRequest
from tgdrive.offline.resources import ResourceSettings
from tgdrive.offline.service import PART_SIZE, _stored_type

# ---- 离线下载的多连接：直链按 16 MiB 分段并行、来源拒绝分段时退回单连接、中断后只补缺的分段；平台媒体轨分段并行且按顺序交出 ----

MIB = 1024 * 1024


def content(size):
    # 周期 251 与 16 MiB 互质：任何一段放错位置都会改变内容。
    return (bytes(range(251)) * (size // 251 + 1))[:size]


class RangeResponse:
    def __init__(self, url, body, status, headers):
        self.url, self.status, self.headers, self.size = url, status, headers, len(body)
        self._body = body

    async def stream(self):
        for start in range(0, len(self._body), 1 * MIB):
            await asyncio.sleep(0.001)
            yield self._body[start:start + MIB]


class RangeHttp:
    """支持 bytes=a-b 与 bytes=a- 的来源替身；ignore_range 时声明支持却总是返回整个文件。"""

    def __init__(self, data, *, accept=True, ignore_range=False, fail_ranges=(), fail_delay=0):
        self.data, self.accept, self.ignore_range = data, accept, ignore_range
        self.fail_ranges, self.fail_delay = set(fail_ranges), fail_delay
        self.active = self.peak = 0
        self.ranges = []

    @asynccontextmanager
    async def open(self, request, *, extra_headers=None, **_):
        header = (extra_headers or {}).get("Range")
        self.ranges.append(header)
        if header in self.fail_ranges:
            await asyncio.sleep(self.fail_delay)
            raise DownloadError("来源拒绝了这一段")
        headers = {"etag": '"v1"', "content-type": "application/octet-stream"}
        if self.accept:
            headers["accept-ranges"] = "bytes"
        body, status = self.data, 200
        if header and not self.ignore_range:
            start, _, end = header.removeprefix("bytes=").partition("-")
            start, end = int(start), int(end) if end else len(self.data) - 1
            body, status = self.data[start:end + 1], 206
            headers["content-range"] = f"bytes {start}-{end}/{len(self.data)}"
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            yield RangeResponse(request.url, body, status, headers)
        finally:
            self.active -= 1


class DirectConnectionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password", quota_bytes=10**10)
        self.offline = self.app.offline
        self.connections = 4
        effective = self.app.resources.effective
        self.app.resources.effective = lambda: {**effective(), "download_connections": self.connections}

    async def asyncTearDown(self):
        await self.offline.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    async def download(self, http, name="file.bin"):
        self.offline.http = http
        parsed = await self.offline.parse(self.alice.id, "https://example.com/file.bin")
        task = self.offline.create(self.alice.id, [{"ticket": parsed["candidates"][0]["ticket"], "name": name}], "d/")[0]
        self.offline.start()
        await self.wait(task["id"], ("completed", "failed"))
        return task["id"]

    async def wait(self, task_id, states):
        async with asyncio.timeout(60):
            while self.offline._row(task_id)["status"] not in states:
                await asyncio.sleep(0.01)

    async def stored(self, key):
        _, chunks = await self.app.objects.get_object(Scope(self.alice.bucket_id), key)
        return b"".join([piece async for piece in chunks])

    async def test_parallel_parts_reassemble_exactly(self):
        data = content(3 * PART_SIZE + 12345)
        http = RangeHttp(data)
        task_id = await self.download(http)
        self.assertEqual(self.offline._row(task_id)["status"], "completed", self.offline._row(task_id)["error"])
        self.assertEqual(hashlib.sha256(await self.stored("d/file.bin")).digest(), hashlib.sha256(data).digest())
        self.assertGreater(http.peak, 1, "同时打开多个连接")
        self.assertIn(f"bytes={PART_SIZE}-{2 * PART_SIZE - 1}", http.ranges, "按 16 MiB 切段请求")

    async def test_source_that_ignores_ranges_falls_back_to_single_connection(self):
        data = content(2 * PART_SIZE + 99)
        http = RangeHttp(data, ignore_range=True)
        task_id = await self.download(http)
        self.assertEqual(self.offline._row(task_id)["status"], "completed", self.offline._row(task_id)["error"])
        self.assertEqual(await self.stored("d/file.bin"), data)
        self.assertIn(task_id, self.offline._single)

    async def test_without_accept_ranges_or_single_connection_stays_sequential(self):
        for accept, connections in ((False, 4), (True, 1)):
            with self.subTest(accept=accept, connections=connections):
                self.connections = connections
                data = content(2 * PART_SIZE + 7)
                http = RangeHttp(data, accept=accept)
                await self.download(http, name=f"s-{accept}-{connections}.bin")
                self.assertEqual(await self.stored(f"d/s-{accept}-{connections}.bin"), data)
                self.assertEqual(http.peak, 1)
                await self.offline.stop()

    async def test_quota_failure_explains_bucket_usage(self):
        # 「空间不足」指账号存储桶的配额（不是服务器磁盘），失败信息要给出配额与已用量。
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE buckets SET quota_bytes=? WHERE id=?", (2 * PART_SIZE, self.alice.bucket_id))
        task_id = await self.download(RangeHttp(content(3 * PART_SIZE)))
        row = self.offline._row(task_id)
        self.assertEqual(row["status"], "failed")
        self.assertIn("账号存储配额不足：配额 0.03 GB，已用 0.00 GB", row["error"])
        self.assertIn("回收站", row["error"])

    async def test_resume_fetches_only_missing_parts(self):
        data = content(4 * PART_SIZE)
        last = f"bytes={3 * PART_SIZE}-{4 * PART_SIZE - 1}"
        # 最后一段过一会儿才失败：前面的分段先写完，留下可以继续的断点。
        http = RangeHttp(data, fail_ranges={last}, fail_delay=1.5)
        task_id = await self.download(http)
        self.assertEqual(self.offline._row(task_id)["status"], "failed")
        done = {part.part_no for part in self.app.objects.list_parts(Scope(self.alice.bucket_id), self.offline._row(task_id)["upload_id"])}
        self.assertNotIn(4, done)
        self.assertTrue(done, "其余分段已经写入")
        http.fail_ranges.clear()
        http.ranges.clear()
        await self.offline.control(self.alice.id, task_id, "resume")
        await self.wait(task_id, ("completed", "failed"))
        self.assertEqual(self.offline._row(task_id)["status"], "completed", self.offline._row(task_id)["error"])
        self.assertEqual(await self.stored("d/file.bin"), data)
        expected = {f"bytes={(n - 1) * PART_SIZE}-{min(len(data), n * PART_SIZE) - 1}" for n in range(1, 5) if n not in done}
        self.assertEqual(set(http.ranges), expected, "继续时只请求缺的分段")


    async def test_diagnose_reports_running_writes_without_names(self):
        data = content(4 * PART_SIZE)
        last = f"bytes={3 * PART_SIZE}-{4 * PART_SIZE - 1}"
        http = RangeHttp(data, fail_ranges={last}, fail_delay=1.5)
        self.offline.http = http
        parsed = await self.offline.parse(self.alice.id, "https://example.com/file.bin")
        task = self.offline.create(self.alice.id, [{"ticket": parsed["candidates"][0]["ticket"], "name": "secret-name.bin"}], "d/")[0]
        self.offline.start()
        async with asyncio.timeout(30):
            while not (self.offline.diagnose(self.alice.id, task["id"]).get("totals") or {}).get("writes"):
                await asyncio.sleep(0.01)
        report = self.offline.diagnose(self.alice.id, task["id"])
        self.assertTrue(report["running"])
        self.assertEqual(report["phase"], "parallel")
        self.assertEqual(report["connections_limit"], 4)
        self.assertNotIn("secret-name", str(report))
        self.assertNotIn("example.com", str(report))
        await self.wait(task["id"], ("completed", "failed"))
        self.assertFalse(self.offline.diagnose(self.alice.id, task["id"])["running"], "任务结束后不再保留诊断")
        with self.assertRaises(Exception):
            self.offline.diagnose(self.alice.id + 1000, task["id"])


class DiagnosisRecorderTests(unittest.TestCase):
    def test_connections_and_writes_are_recorded_with_ranges_only(self):
        from tgdrive.offline import diagnostics
        recorder = diagnostics.TaskDiagnosis(1)
        connection = recorder.open({"Range": "bytes=0-1048575", "Cookie": "secret"})
        connection.response(206, 1048576)
        connection.data(4096)
        snapshot = recorder.snapshot()
        self.assertEqual(snapshot["connections"][0]["range"], "0-1048575")
        self.assertEqual((snapshot["connections"][0]["received"], snapshot["connections"][0]["size"]), (4096, 1048576))
        self.assertNotIn("secret", str(snapshot))
        recorder.close(connection, asyncio.CancelledError())
        recorder.close(recorder.open(None), DownloadError("来源拒绝了这一段"))
        snapshot = recorder.snapshot()
        self.assertEqual(snapshot["connections"], [])
        self.assertEqual([item["phase"] for item in snapshot["recent"]], ["failed", "cancelled"])
        self.assertEqual(snapshot["totals"]["failed"], 1, "取消的连接不算失败")
        entry = recorder.write_started(3, 100)
        self.assertEqual(recorder.snapshot()["writes"][0]["part"], 3)
        recorder.write_ended(entry)
        self.assertEqual((recorder.snapshot()["totals"]["writes"], recorder.snapshot()["totals"]["written"]), (1, 100))


class TrackConnectionTests(unittest.IsolatedAsyncioTestCase):
    async def test_chunked_track_is_read_in_parallel_and_in_order(self):
        data = content(10 * MIB + 333)
        http = RangeHttp(data)
        track = {"url": "https://rr1---sn.googlevideo.com/videoplayback?id=1", "headers": {}, "chunk": MIB}
        original = platforms.media_request
        platforms.media_request = lambda platform, item: platforms.DownloadRequest(item["url"])
        try:
            stream = platforms.track_stream(http, "youtube", track, connections=4)
            received = b"".join([piece async for piece in stream])
        finally:
            platforms.media_request = original
        self.assertEqual(received, data)
        self.assertGreater(http.peak, 1)

    async def test_ordered_yields_in_order_and_cancels_on_close(self):
        async def quick(item):
            await asyncio.sleep(0.02 if item % 2 == 0 else 0.001)
            return item
        self.assertEqual([value async for value in ordered(range(10), quick, 3)], list(range(10)), "结果按原顺序交出")

        started, cancelled = [], []

        async def slow(item):
            started.append(item)
            try:
                await asyncio.sleep(5)
                return item
            except asyncio.CancelledError:
                cancelled.append(item)
                raise
        generator = ordered(range(100), slow, 4)
        waiting = asyncio.ensure_future(generator.__anext__())
        await asyncio.sleep(0.05)
        self.assertEqual(started, [0, 1, 2, 3], "只向前预读 concurrency 项")
        waiting.cancel()
        await asyncio.gather(waiting, return_exceptions=True)
        await generator.aclose()
        self.assertEqual(sorted(cancelled), [0, 1, 2, 3], "提前结束时取消并等待全部未完成的读取")


# ---- 出站代理（HTTP CONNECT／SOCKS5）与平台分段读取的回归；代理和来源都用本地受控服务替身 ----

class NoDns(SafeHttpClient):
    async def resolve(self, host, port):
        raise AssertionError("启用代理后不能在本地解析来源域名")


class ProxyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tunnels = []
        self.origin = await asyncio.start_server(self.serve_origin, "127.0.0.1", 0)
        self.origin_port = self.origin.sockets[0].getsockname()[1]
        self.http_proxy = await asyncio.start_server(self.serve_connect, "127.0.0.1", 0)
        self.socks_proxy = await asyncio.start_server(self.serve_socks, "127.0.0.1", 0)

    async def asyncTearDown(self):
        for server in (self.origin, self.http_proxy, self.socks_proxy):
            server.close()
            await server.wait_closed()

    async def serve_origin(self, reader, writer):
        await reader.readuntil(b"\r\n\r\n")
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfile")
        await writer.drain()
        writer.close()

    async def pipe(self, reader, writer):
        # 测试代理不论目标域名，统一转发到本地来源。
        upstream_reader, upstream_writer = await asyncio.open_connection("127.0.0.1", self.origin_port)
        async def copy(source, target):
            while data := await source.read(65536):
                target.write(data)
                await target.drain()
            target.close()
        await asyncio.gather(copy(reader, upstream_writer), copy(upstream_reader, writer), return_exceptions=True)

    async def serve_connect(self, reader, writer):
        head = await reader.readuntil(b"\r\n\r\n")
        self.tunnels.append(head)
        if b"Proxy-Authorization: Basic dXNlcjpwYXNz" not in head:
            writer.write(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
            await writer.drain()
            writer.close()
            return
        writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        await writer.drain()
        await self.pipe(reader, writer)

    async def serve_socks(self, reader, writer):
        version, count = await reader.readexactly(2)
        methods = await reader.readexactly(count)
        assert version == 5 and 2 in methods
        writer.write(b"\x05\x02")
        _, size = await reader.readexactly(2)
        user = await reader.readexactly(size)
        password = await reader.readexactly((await reader.readexactly(1))[0])
        writer.write(b"\x01\x00" if (user, password) == (b"user", b"pass") else b"\x01\x01")
        _, command, _, kind = await reader.readexactly(4)
        host = await reader.readexactly((await reader.readexactly(1))[0])
        port = struct.unpack(">H", await reader.readexactly(2))[0]
        self.tunnels.append((command, kind, host, port))
        writer.write(b"\x05\x00\x00\x01" + bytes(4) + b"\x00\x00")
        await writer.drain()
        await self.pipe(reader, writer)

    def request(self):
        return DownloadRequest(f"http://files.example.com:{self.origin_port}/file")

    async def test_http_connect_tunnel_uses_proxy_dns_and_auth(self):
        client = NoDns(proxy=lambda: f"http://user:pass@127.0.0.1:{self.http_proxy.sockets[0].getsockname()[1]}")
        async with client.open(self.request()) as response:
            self.assertEqual(await response.read(), b"file")
        self.assertTrue(self.tunnels[0].startswith(f"CONNECT files.example.com:{self.origin_port} HTTP/1.1".encode()))

    async def test_socks5_sends_hostname_to_proxy(self):
        client = NoDns(proxy=lambda: f"socks5://user:pass@127.0.0.1:{self.socks_proxy.sockets[0].getsockname()[1]}")
        async with client.open(self.request()) as response:
            self.assertEqual(await response.read(), b"file")
        self.assertEqual(self.tunnels[0], (1, 3, b"files.example.com", self.origin_port))

    async def test_proxy_rejection_is_reported_without_credentials(self):
        client = NoDns(proxy=lambda: f"http://user:wrong@127.0.0.1:{self.http_proxy.sockets[0].getsockname()[1]}")
        with self.assertRaises(DownloadError) as caught:
            async with client.open(self.request()):
                pass
        self.assertIn("407", str(caught.exception))
        self.assertNotIn("wrong", str(caught.exception))

    async def test_reset_during_connect_is_retried(self):
        attempts = []
        async def flaky(reader, writer):
            attempts.append(1)
            if len(attempts) == 1:
                writer.transport.abort()
                return
            await self.serve_connect(reader, writer)
        server = await asyncio.start_server(flaky, "127.0.0.1", 0)
        try:
            client = NoDns(proxy=lambda: f"http://user:pass@127.0.0.1:{server.sockets[0].getsockname()[1]}")
            async with client.open(self.request()) as response:
                self.assertEqual(await response.read(), b"file")
            self.assertEqual(len(attempts), 2)
        finally:
            server.close()
            await server.wait_closed()

    async def test_internal_targets_rejected_before_proxy(self):
        client = NoDns(proxy=lambda: f"http://user:pass@127.0.0.1:{self.http_proxy.sockets[0].getsockname()[1]}")
        for url in ("http://127.0.0.1/a", "http://[::1]/a", "http://169.254.169.254/a", "http://localhost/a",
                    "http://nas.local/a", "http://router.lan/a", "http://intranet/a", "http://2130706433/a", "http://0x7f.1/a"):
            with self.subTest(url=url), self.assertRaises(DownloadError):
                async with client.open(DownloadRequest(url)):
                    pass
        self.assertEqual(self.tunnels, [])


class ProxySettingsTests(unittest.TestCase):
    def test_validation_masking_and_preserved_password(self):
        with tempfile.TemporaryDirectory() as directory:
            metadata = Metadata(Path(directory) / "meta.db")
            resources = ResourceSettings(metadata, Path(directory))
            for value in ("ftp://proxy:21", "http://proxy", "http://proxy:8080/path", "socks4://proxy:1080", "http://pro xy:1"):
                with self.subTest(value=value), self.assertRaises(ValueError):
                    resources.update({"proxy": value})
            described = resources.update({"proxy": "SOCKS5h://user:p%40ss@Proxy.example:1080"})
            self.assertEqual(resources.config()["proxy"], "socks5h://user:p%40ss@proxy.example:1080")
            self.assertEqual(described["config"]["proxy"], "socks5h://user:******@proxy.example:1080")
            self.assertNotIn("p%40ss", repr(described))
            resources.update({"proxy": described["config"]["proxy"], "bandwidth_kib": 10})
            self.assertEqual(resources.config()["proxy"], "socks5h://user:p%40ss@proxy.example:1080")
            resources.update({"proxy": ""})
            self.assertEqual(resources.config()["proxy"], "")
            metadata.close()


class ProxyRangeResponse:
    def __init__(self, status, headers, body):
        self.status, self.headers, self.body = status, headers, body
        self.size = len(body)

    async def stream(self):
        for index in range(0, len(self.body), 65536):
            yield self.body[index:index + 65536]


class ProxyRangeHttp:
    def __init__(self, data, *, ignore_range=False, total=None):
        self.data, self.ranges, self.ignore_range, self.total = data, [], ignore_range, total

    @asynccontextmanager
    async def open(self, request, *, extra_headers=None, **_):
        header = (extra_headers or {}).get("Range")
        self.ranges.append(header)
        if header is None or self.ignore_range:
            yield ProxyRangeResponse(200, {}, self.data)
            return
        start, end = (int(value) for value in header.split("=", 1)[1].split("-"))
        end = min(end, len(self.data) - 1)
        yield ProxyRangeResponse(206, {"content-range": f"bytes {start}-{end}/{self.total or len(self.data)}"}, self.data[start:end + 1])


class TrackStreamTests(unittest.IsolatedAsyncioTestCase):
    def track(self, chunk=MIB):
        return {"url": "https://rr1---sn-test.googlevideo.com/videoplayback?id=1", "headers": {}, "chunk": chunk}

    async def read(self, client, track):
        sizes = []
        data = b"".join([piece async for piece in track_stream(client, "youtube", track, on_size=sizes.append)])
        return data, sizes

    async def test_chunked_ranges_cover_whole_file(self):
        payload = bytes(range(256)) * (10 * 1024)  # 2.5 MiB
        client = ProxyRangeHttp(payload)
        data, sizes = await self.read(client, self.track())
        self.assertEqual(data, payload)
        self.assertEqual(sizes, [len(payload)])
        self.assertEqual(client.ranges, ["bytes=0-1048575", "bytes=1048576-2097151", f"bytes=2097152-{len(payload) - 1}"])

    async def test_unchunked_or_range_ignored_reads_once(self):
        payload = b"x" * 300000
        for client, track in ((ProxyRangeHttp(payload), self.track(None)), (ProxyRangeHttp(payload, ignore_range=True), self.track())):
            data, _ = await self.read(client, track)
            self.assertEqual((data, len(client.ranges)), (payload, 1))

    async def test_interrupted_chunk_resumes_from_exact_offset(self):
        from tgdrive.offline.http import TransientError
        payload = bytes(range(256)) * (10 * 1024)
        class Dropping(ProxyRangeHttp):
            dropped = False
            @asynccontextmanager
            async def open(self, request, **kwargs):
                async with super().open(request, **kwargs) as response:
                    if self.ranges[-1] == "bytes=1048576-2097151" and not self.dropped:
                        self.dropped = True
                        async def half():
                            yield response.body[:300000]
                            raise TransientError("来源连接中断，可以稍后重试")
                        response.stream = half
                    yield response
        client = Dropping(payload)
        data, _ = await self.read(client, self.track())
        self.assertEqual(data, payload)
        # 断开后从已读取的位置继续，不重新请求已经交给调用方的字节。
        self.assertTrue(client.ranges[2].startswith(f"bytes={1048576 + 300000}-"))

    async def test_changed_total_fails(self):
        class Shifting(ProxyRangeHttp):
            @asynccontextmanager
            async def open(self, request, **kwargs):
                async with super().open(request, **kwargs) as response:
                    yield response
                self.total = len(self.data) + 1
        with self.assertRaises(DownloadError):
            await self.read(Shifting(b"y" * (3 * MIB)), self.track())


# ---- 用本地受控来源验证流式 HTTP，测试替身只在测试中允许回环连接 ----

class FixtureHttp(SafeHttpClient):
    async def resolve(self, host, port):
        return ["127.0.0.1"]


class HttpTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.requests = []
        self.server = await asyncio.start_server(self.serve, "127.0.0.1", 0)
        self.port = self.server.sockets[0].getsockname()[1]
        self.client = FixtureHttp()

    async def asyncTearDown(self):
        self.server.close()
        await self.server.wait_closed()

    async def serve(self, reader, writer):
        try:
            request = await reader.readuntil(b"\r\n\r\n")
            self.requests.append(request)
            path = request.split(b" ")[1]
            if path == b"/redirect":
                writer.write(f"HTTP/1.1 302 Found\r\nLocation: http://other.test:{self.port}/file\r\nContent-Length: 0\r\n\r\n".encode())
            elif path == b"/chunked":
                writer.write(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\none\r\n3\r\ntwo\r\n0\r\nX-OK: yes\r\n\r\n")
            elif path == b"/gzip":
                body = gzip.compress(b"x" * 1000000)
                writer.write(f"HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {len(body)}\r\n\r\n".encode() + body)
            elif path == b"/short":
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort")
            elif path == b"/ambiguous":
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nx")
            else:
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nfile")
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    def request(self, path, **kwargs):
        return DownloadRequest(f"http://origin.test:{self.port}{path}", **kwargs)

    async def test_redirect_strips_all_custom_headers(self):
        request = self.request("/redirect", headers=[("Cookie", "secret=hidden"), ("Authorization", "Bearer hidden"), ("X-Custom-Key", "hidden")])
        async with self.client.open(request) as response:
            self.assertEqual(await response.read(), b"file")
        self.assertIn(b"secret=hidden", self.requests[0])
        self.assertNotIn(b"hidden", self.requests[1])

    async def test_chunked_and_bounded_decompression(self):
        async with self.client.open(self.request("/chunked")) as response:
            self.assertEqual(await response.read(), b"onetwo")
        async with self.client.open(self.request("/gzip")) as response:
            sizes = [len(piece) async for piece in response.stream()]
            self.assertEqual(sum(sizes), 1000000)
            self.assertLessEqual(max(sizes), 65536)

    async def test_post_redirect_never_replays_body(self):
        with self.assertRaises(DownloadError):
            async with self.client.open(self.request("/redirect", method="POST", body="fixture=value")):
                pass
        self.assertEqual(len(self.requests), 1)

    async def test_truncated_and_conflicting_length_fail(self):
        for path in ("/short", "/ambiguous"):
            with self.subTest(path=path), self.assertRaises(DownloadError):
                async with self.client.open(self.request(path)) as response:
                    await response.read()

    async def test_production_client_rejects_loopback_and_mixed_dns(self):
        with self.assertRaises(DownloadError):
            await SafeHttpClient().resolve("127.0.0.1", self.port)
        loop = asyncio.get_running_loop()
        records = [(2, 1, 6, "", ("8.8.8.8", 80)), (2, 1, 6, "", ("10.0.0.1", 80))]
        with patch.object(loop, "getaddrinfo", new=AsyncMock(return_value=records)), self.assertRaises(DownloadError):
            await SafeHttpClient().resolve("mixed.test", 80)

    async def test_dns_failure_is_retryable(self):
        # DNS 一时查不到不能直接判失败：长时间的 M3U8 任务会因为一个分片的查询失败整体从头下载。
        loop = asyncio.get_running_loop()
        failure = socket.gaierror(socket.EAI_AGAIN, "Temporary failure in name resolution")
        with patch.object(loop, "getaddrinfo", new=AsyncMock(side_effect=failure)), \
                self.assertRaisesRegex(TransientError, "无法解析下载域名"):
            await SafeHttpClient().resolve("media.test", 443)


# ---- 解析直链时探测文件信息：首次响应慢或临时故障时自动重试，全部超时才提示；内容或权限错误不重试 ----

class ProbeRetryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(self.temp.name, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.offline = self.app.offline
        patches = [mock.patch.object(service, "PROBE_TIMEOUT", 0.2), mock.patch.object(service, "PROBE_RETRY_DELAY", 0.01),
                   mock.patch.object(service, "PROBE_BUDGET", 3)]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    async def asyncTearDown(self):
        await self.offline.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    async def parse(self, steps):
        self.offline.http = http = ScriptedHttp(steps)
        candidate = (await self.offline.parse(self.alice.id, "https://pan.example.com/file?sign=1"))["candidates"][0]
        return candidate, http.calls

    async def test_slow_first_response_is_retried(self):
        candidate, calls = await self.parse([1, 0])
        self.assertEqual((candidate["size"], candidate["name"]), (4096, "song.flac"))
        self.assertEqual(candidate["warnings"], [])
        self.assertEqual(calls, 2)

    async def test_temporary_failure_is_retried(self):
        candidate, calls = await self.parse(["503", 0])
        self.assertEqual(candidate["size"], 4096)
        self.assertEqual(calls, 2)

    async def test_timeout_warning_after_all_attempts(self):
        candidate, calls = await self.parse([1, 1])
        self.assertEqual(candidate["size"], None)
        self.assertIn("获取文件信息超时，开始下载时会再次校验来源", candidate["warnings"])
        self.assertEqual(calls, service.PROBE_ATTEMPTS)

    async def test_not_found_is_not_retried(self):
        candidate, calls = await self.parse(["404", "404"])
        self.assertTrue(any("HTTP 404" in warning for warning in candidate["warnings"]))
        self.assertEqual(calls, 1, "404 不是临时故障，不重试")


# ---- 直链下载到分片 MP4 时转成普通 MP4（moov 在前、无 moof）；普通 MP4 原样保存。需要本机 FFmpeg 生成样本，没有时跳过 ----

FFMPEG = shutil.which("ffmpeg")


def top_boxes(data: bytes) -> list[bytes]:
    boxes, position = [], 0
    while position + 8 <= len(data):
        size, kind = struct.unpack(">I4s", data[position:position + 8])
        boxes.append(kind)
        position += size
    return boxes


class StoredTypeTests(unittest.TestCase):
    def test_audio_names_are_not_saved_as_video(self):
        self.assertTrue(_stored_type("music/以父之名.flac", "video/x-flac").startswith("audio/"))
        self.assertTrue(_stored_type("a.mp3", "application/octet-stream").startswith("audio/"))
        self.assertEqual(_stored_type("a.mp4", "video/mp4"), "video/mp4")
        self.assertEqual(_stored_type("a.flac", "audio/flac"), "audio/flac")


@unittest.skipUnless(FFMPEG, "需要 FFmpeg 生成分片 MP4 样本")
class FragmentedDownloadTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(self.temp.name, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.offline = self.app.offline

    async def asyncTearDown(self):
        await self.offline.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    def sample(self, *flags: str) -> bytes:
        path = Path(self.temp.name) / "sample.mp4"
        subprocess.run([FFMPEG, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=3",
                        "-f", "lavfi", "-i", "sine=duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                        "-shortest", *flags, str(path)], check=True)
        return path.read_bytes()

    async def download(self, data: bytes) -> bytes:
        self.offline.http = BytesHttp(data)
        parsed = await self.offline.parse(self.alice.id, "https://example.com/video.mp4")
        task = self.offline.create(self.alice.id, [{"ticket": parsed["candidates"][0]["ticket"], "name": "video.mp4"}], "downloads/")[0]
        self.offline.start()
        async with asyncio.timeout(30):
            while self.offline._row(task["id"])["status"] not in ("completed", "failed"):
                await asyncio.sleep(0.02)
        row = self.offline._row(task["id"])
        self.assertEqual(row["status"], "completed", row["error"])
        info, chunks = await self.app.objects.get_object(Scope(self.alice.bucket_id), "downloads/video.mp4")
        return b"".join([chunk async for chunk in chunks])

    async def test_fragmented_mp4_is_saved_as_regular_mp4(self):
        source = self.sample("-movflags", "frag_keyframe+empty_moov+default_base_moof")
        self.assertTrue(is_fragmented(source[:65536]))
        saved = await self.download(source)
        boxes = top_boxes(saved)
        self.assertEqual(boxes[:3], [b"ftyp", b"moov", b"mdat"], "moov 在前，后面是一整个 mdat")
        self.assertNotIn(b"moof", boxes)
        self.assertFalse(is_fragmented(saved[:65536]))
        probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "-"],
                               input=saved, capture_output=True, check=True)
        self.assertAlmostEqual(float(probe.stdout), 3.0, delta=0.2)

    async def test_regular_mp4_is_saved_unchanged(self):
        source = self.sample("-movflags", "+faststart")
        self.assertFalse(is_fragmented(source[:65536]))
        self.assertEqual(await self.download(source), source)


# ---- 分片 MP4 直链边收边转换成普通 MP4，以及离线下载把 moov 放进最后上传的第 1 段 ----

def box(kind: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4s", 8 + len(payload), kind) + payload


def full(kind: bytes, version: int, flags: int, payload: bytes) -> bytes:
    return box(kind, struct.pack(">B", version) + flags.to_bytes(3, "big") + payload)


def track(track_id: int, timescale: int, handler: bytes, edit: bytes) -> bytes:
    tkhd = full(b"tkhd", 0, 3, struct.pack(">III", 0, 0, track_id) + bytes(68))
    mdhd = full(b"mdhd", 0, 0, struct.pack(">IIII", 0, 0, timescale, 0) + bytes(4))
    hdlr = full(b"hdlr", 0, 0, bytes(4) + handler + bytes(12) + b"\0")
    empty = b"".join(full(kind, 0, 0, struct.pack(">I", 0)) for kind in (b"stts", b"stsc", b"stco")) + full(b"stsz", 0, 0, bytes(8))
    stbl = box(b"stbl", full(b"stsd", 0, 0, struct.pack(">I", 0)) + empty)
    return box(b"trak", tkhd + box(b"edts", edit) + box(b"mdia", mdhd + hdlr + box(b"minf", stbl)))


# 两条轨：视频 90000（每 25 帧一个关键帧，带合成时间偏移）、音频 44100（全部是同步样本，用 trex 默认时长）。
VIDEO, AUDIO = 1, 2


def sample(track_id: int, fragment: int, index: int, size: int) -> bytes:
    return bytes([track_id, fragment, index % 256]) * (size // 3) + bytes(size % 3)


def fragmented_mp4(fragments: int, video_size: int = 300, audio_size: int = 50):
    """仿照 FFmpeg empty_moov+delay_moov+frag_keyframe+default_base_moof；返回文件和每条轨的样本 (字节, 时长, 关键帧, cts)。"""
    mvhd = full(b"mvhd", 0, 0, struct.pack(">IIII", 0, 0, 1000, 0) + bytes(80))
    trex = full(b"trex", 0, 0, struct.pack(">IIIII", VIDEO, 1, 3600, 0, 0x01010000)) + \
        full(b"trex", 0, 0, struct.pack(">IIIII", AUDIO, 1, 1024, 0, 0x02000000))
    video_edit = full(b"elst", 0, 0, struct.pack(">I", 2) + struct.pack(">IiI", 23, -1, 0x10000) + struct.pack(">IiI", 0, 0, 0x10000))
    audio_edit = full(b"elst", 0, 0, struct.pack(">I", 1) + struct.pack(">IiI", 0, 0, 0x10000))
    moov = box(b"moov", mvhd + track(VIDEO, 90000, b"vide", video_edit) + track(AUDIO, 44100, b"soun", audio_edit)
               + box(b"mvex", trex) + box(b"udta", bytes(20)))
    data = bytearray(box(b"ftyp", b"isom\0\0\x02\0isomiso6mp41") + moov)
    expected = {VIDEO: [], AUDIO: []}
    for fragment in range(fragments):
        video = [(sample(VIDEO, fragment, i, video_size + i), 3600, i == 0, 7200 if i % 2 else 0) for i in range(5)]
        audio = [(sample(AUDIO, fragment, i, audio_size), 1024 if i % 3 else 1023, True, 0) for i in range(8)]
        expected[VIDEO] += video
        expected[AUDIO] += audio

        def build(video_offset: int, audio_offset: int) -> bytes:
            # 视频：逐样本写时长、大小、标志、合成时间偏移；音频：只写大小和时长，标志用 trex 默认值。
            vrun = full(b"trun", 0, 0xF01, struct.pack(">Ii", len(video), video_offset) + b"".join(
                struct.pack(">IIII", duration, len(raw), 0x02000000 if key else 0x01010000, cts) for raw, duration, key, cts in video))
            arun = full(b"trun", 0, 0x301, struct.pack(">Ii", len(audio), audio_offset) + b"".join(
                struct.pack(">II", duration, len(raw)) for raw, duration, _, _ in audio))
            vtraf = box(b"traf", full(b"tfhd", 0, 0x020000, struct.pack(">I", VIDEO)) + full(b"tfdt", 1, 0, bytes(8)) + vrun)
            atraf = box(b"traf", full(b"tfhd", 0, 0x020000, struct.pack(">I", AUDIO)) + full(b"tfdt", 1, 0, bytes(8)) + arun)
            return box(b"moof", full(b"mfhd", 0, 0, struct.pack(">I", fragment + 1)) + vtraf + atraf)
        size = len(build(0, 0))
        video_bytes = sum(len(raw) for raw, *_ in video)
        data += build(size + 8, size + 8 + video_bytes)
        data += box(b"mdat", b"".join(raw for raw, *_ in video) + b"".join(raw for raw, *_ in audio))
    data += box(b"mfra", full(b"tfra", 1, 0, bytes(12)) + full(b"mfro", 0, 0, struct.pack(">I", 16)))
    return bytes(data), expected


async def pieces(data: bytes, size: int):
    for index in range(0, len(data), size):
        yield data[index:index + size]


def find(data: bytes, path: list[bytes], start: int = 0, end: int | None = None):
    """按路径找子盒子，返回 [(起点, 头长, 总长)]（最后一级的全部匹配）。"""
    end = len(data) if end is None else end
    matches = [(at, header, size) for kind, at, header, size in _boxes(data, start, end) if kind == path[0]]
    if len(path) == 1:
        return matches
    return [item for at, header, size in matches for item in find(data, path[1:], at + header, at + size)]


def read_samples(mp4: bytes) -> dict[int, list[tuple[bytes, int, bool, int]]]:
    """按普通 MP4 的样本表（stsz、stco、stsc、stts、ctts、stss）取出每个样本，验证转换结果。"""
    result = {}
    for at, header, size in find(mp4, [b"moov", b"trak"]):
        trak = mp4[at:at + size]
        track_id = struct.unpack(">I", trak[trak.index(b"tkhd") + 16:trak.index(b"tkhd") + 20])[0]
        def table(kind):
            found = find(trak, [b"trak", b"mdia", b"minf", b"stbl", kind])
            return trak[found[0][0] + 8:found[0][0] + found[0][2]] if found else None
        stsz = table(b"stsz")
        fixed, count = struct.unpack(">II", stsz[4:12])
        sizes = [fixed] * count if fixed else list(struct.unpack(f">{count}I", stsz[12:12 + 4 * count]))
        stco = table(b"stco")
        offsets = struct.unpack(f">{struct.unpack('>I', stco[4:8])[0]}I", stco[8:])
        stsc = table(b"stsc")
        runs = [struct.unpack(">III", stsc[8 + 12 * i:20 + 12 * i]) for i in range(struct.unpack(">I", stsc[4:8])[0])]
        per_chunk = []
        for number in range(1, len(offsets) + 1):
            per_chunk.append([samples for first, samples, _ in runs if first <= number][-1])
        stts = table(b"stts")
        durations = [duration for i in range(struct.unpack(">I", stts[4:8])[0])
                     for count_, duration in [struct.unpack(">II", stts[8 + 8 * i:16 + 8 * i])] for _ in range(count_)]
        ctts = table(b"ctts")
        offsets_cts = [value for i in range(struct.unpack(">I", ctts[4:8])[0])
                       for count_, value in [struct.unpack(">Ii", ctts[8 + 8 * i:16 + 8 * i])] for _ in range(count_)] if ctts else [0] * count
        stss = table(b"stss")
        sync = set(struct.unpack(f">{struct.unpack('>I', stss[4:8])[0]}I", stss[8:])) if stss else None
        samples, index = [], 0
        for offset, n in zip(offsets, per_chunk):
            for _ in range(n):
                samples.append((mp4[offset:offset + sizes[index]], durations[index],
                                sync is None or index + 1 in sync, offsets_cts[index]))
                offset += sizes[index]
                index += 1
        result[track_id] = samples
    return result


class DefragmenterTests(unittest.IsolatedAsyncioTestCase):
    async def convert(self, data: bytes, piece: int) -> tuple[bytes, Defragmenter]:
        converter = Defragmenter()
        payload = b"".join([chunk async for chunk in converter.payload(pieces(data, piece))])
        return converter.header() + payload, converter

    async def test_fragments_become_progressive_mp4_with_complete_sample_tables(self):
        data, expected = fragmented_mp4(4)
        for piece in (7, 4096, len(data)):
            mp4, _ = await self.convert(data, piece)
            self.assertEqual([kind for kind, *_ in _boxes(mp4)], [b"ftyp", b"moov", b"mdat"])
            self.assertEqual(read_samples(mp4), expected, piece)
        moov = mp4[find(mp4, [b"moov"])[0][0]:]
        self.assertNotIn(b"mvex", moov[:find(mp4, [b"moov"])[0][2]])
        mvhd = moov.index(b"mvhd") + 4
        self.assertEqual(struct.unpack(">I", moov[mvhd + 16:mvhd + 20])[0], 4 * 5 * 3600 * 1000 // 90000)
        # 视频编辑列表：23 ms 的空编辑保留，原来写 0 的媒体段改成实际时长。
        elst = moov.index(b"elst") + 4
        self.assertEqual(struct.unpack(">IiI", moov[elst + 20:elst + 32])[0], 4 * 5 * 3600 * 1000 // 90000 - 23)

    async def test_output_over_4_gib_uses_co64_and_large_mdat(self):
        # 超过 4 GB 的视频：stco 试算曾把位置塞进 32 位数组而 OverflowError，任务在 95% 处失败并从头重下。
        data, _ = fragmented_mp4(3)
        _, converter = await self.convert(data, 4096)
        gap = 1 << 32
        # 不真的转发 4 GB：把最后一个 mdat 的输出位置往后挪 4 GB，等同于中间还有 4 GB 数据。
        start, length, output = converter.segments[-1]
        converter.segments[-1] = (start, length, output + gap)
        converter.length += gap
        header = converter.header()
        boxes = header[:-16]  # 末尾是 mdat 头，声明的长度包含没有附上的数据，不参与遍历
        moov = find(boxes, [b"moov"])[0]
        tables = boxes[moov[0]:moov[0] + moov[2]]
        self.assertIn(b"co64", tables)
        self.assertNotIn(b"stco", tables)
        self.assertEqual(header[-16:-8], struct.pack(">I4s", 1, b"mdat"))
        self.assertEqual(struct.unpack(">Q", header[-8:])[0], 16 + converter.length)
        for at, _, _ in find(boxes, [b"moov", b"trak", b"mdia", b"minf", b"stbl", b"co64"]):
            count = struct.unpack(">I", boxes[at + 12:at + 16])[0]
            offsets = struct.unpack(f">{count}Q", boxes[at + 16:at + 16 + 8 * count])
            self.assertGreater(offsets[-1], gap, "最后一个分片的数据位于 4 GB 之后")
            self.assertLess(offsets[0], gap)

    async def test_truncated_or_unrecognised_output_fails(self):
        data, _ = fragmented_mp4(2)
        with self.assertRaises(DownloadError):
            await self.convert(data[:data.index(b"mfra") - 200], 64)   # 截断在最后一个 mdat 中间
        with self.assertRaises(DownloadError):
            await self.convert(b"not an mp4 stream at all" * 100, 7)


class OfflineVideoStagingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(self.temp.name, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.offline = self.app.offline
        self.offline.http = MemoryHttp()

    async def asyncTearDown(self):
        await self.offline.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    async def test_saved_video_is_progressive_across_parts(self):
        # 直链是分片 MP4 时边收边转换成普通 MP4。
        # 超过一个 16 MB 分段：开头的数据在内存中暂留、和 moov 一起作为第 1 段最后上传，其余分段先上传。
        data, expected = fragmented_mp4(6, video_size=700_000, audio_size=4000)
        self.assertGreater(len(data), 20 * 1024 * 1024)
        self.offline.http = BytesHttp(data)
        candidate = (await self.offline.parse(self.alice.id, "https://example.com/movie.mp4"))["candidates"][0]
        task = self.offline.create(self.alice.id, [{"ticket": candidate["ticket"], "name": "movie.mp4"}], "")[0]
        self.offline.start()
        async with asyncio.timeout(60):
            while self.offline._row(task["id"])["status"] not in ("completed", "failed"):
                await asyncio.sleep(0.02)
        row = self.offline._row(task["id"])
        self.assertEqual(row["status"], "completed", row["error"])
        _, stream = await self.app.objects.get_object(Scope(self.alice.bucket_id), row["key"])
        saved = b"".join([piece async for piece in stream])
        self.assertEqual([kind for kind, *_ in _boxes(saved)], [b"ftyp", b"moov", b"mdat"])
        self.assertEqual(read_samples(saved), expected)
        self.assertEqual(row["stored_bytes"], len(saved))
