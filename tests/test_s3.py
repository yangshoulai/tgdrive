import base64
import datetime as dt
import hashlib
import hmac
import tempfile
import unittest
import zlib
from pathlib import Path
from urllib.parse import urlencode
from xml.etree import ElementTree

from tgdrive.blobengine import BlobEngine
from tgdrive.blobstore import LocalDiskBlobStore
from tgdrive.errors import QuotaExceededError
from tgdrive.keystore import KeyStore
from tgdrive.metadata import Metadata
from tgdrive.objects import ObjectService, Scope
from tgdrive.s3.auth import ClientAuthStore
from tgdrive.s3.gateway import S3Gateway
from tgdrive.s3.payload import EMPTY_SHA256
from tgdrive.s3.sigv4 import SignedRequest, SigV4Error, SigV4Verifier

# ---- s3_signature ----

class M4Tests(unittest.TestCase):
    def test_sigv4_header_verification_and_tamper(self):
        verifier = SigV4Verifier()
        now = dt.datetime(2026, 10, 1, 12, 0, 0, tzinfo=dt.UTC)
        body = b"hello"
        amz_date = "20261001T120000Z"
        headers = {"Host": "s3.example.test", "x-amz-date": amz_date,
                   "x-amz-content-sha256": hashlib.sha256(body).hexdigest()}
        signed = "host;x-amz-content-sha256;x-amz-date"
        # 使用 verifier 相同的规范化过程构造测试请求签名。
        canonical = "\n".join(("PUT", "/bucket/a.txt", "", "host:s3.example.test\n"
                                 "x-amz-content-sha256:" + headers["x-amz-content-sha256"] + "\n"
                                 "x-amz-date:" + amz_date + "\n", signed, headers["x-amz-content-sha256"]))
        scope = "20261001/us-east-1/s3/aws4_request"
        string_to_sign = "\n".join(("AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical.encode()).hexdigest()))
        signing_key = verifier._signing_key("secret", "20261001", "us-east-1", "s3")
        signature = hmac.new(signing_key, string_to_sign.encode(), hashlib.sha256).hexdigest()
        headers["Authorization"] = ("AWS4-HMAC-SHA256 Credential=AKID/20261001/us-east-1/s3/aws4_request, "
                                     f"SignedHeaders={signed}, Signature={signature}")
        result = verifier.verify("PUT", "https://s3.example.test/bucket/a.txt", headers, body, secret="secret", now=now)
        self.assertEqual(result.access_key_id, "AKID")
        headers["Host"] = "evil.example.test"
        with self.assertRaises(SigV4Error):
            verifier.verify("PUT", "https://s3.example.test/bucket/a.txt", headers, body, secret="secret", now=now)

    def test_client_secret_is_rewrapped_with_kek_rotation(self):
        with tempfile.TemporaryDirectory() as temp:
            metadata = Metadata(Path(temp) / "meta.db")
            keys = KeyStore(metadata)
            keys.initialize("old")
            auth = ClientAuthStore(metadata, keys.require_kek())
            client_id = auth.create_client("backup")
            access_key, secret = auth.create_key(client_id)
            principal, loaded = auth.secret_for(access_key)
            self.assertEqual(principal.client_id, client_id)
            self.assertEqual(loaded, secret)
            keys.rotate("old", "new")
            auth.kek = keys.require_kek()
            _, loaded_after = auth.secret_for(access_key)
            self.assertEqual(loaded_after, secret)
            auth.disable_key(access_key)
            with self.assertRaises(Exception):
                auth.secret_for(access_key)

    def test_presigned_request_verification(self):
        verifier = SigV4Verifier()
        now = dt.datetime(2026, 10, 1, 12, 0, 0, tzinfo=dt.UTC)
        params = {
            "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": "AKID/20261001/us-east-1/s3/aws4_request",
            "X-Amz-Date": "20261001T120000Z", "X-Amz-Expires": "60", "X-Amz-SignedHeaders": "host",
            "X-Amz-Signature": "0" * 64,
        }
        url = "https://s3.example.test/bucket/a.txt?" + urlencode(params)
        from tgdrive.s3.sigv4 import _canonical_query, _canonical_uri
        canonical = "\n".join(("GET", _canonical_uri("/bucket/a.txt"), _canonical_query(url.split("?", 1)[1], omit={"X-Amz-Signature"}),
                                 "host:s3.example.test\n", "host", "UNSIGNED-PAYLOAD"))
        string_to_sign = "\n".join(("AWS4-HMAC-SHA256", params["X-Amz-Date"], "20261001/us-east-1/s3/aws4_request",
                                     hashlib.sha256(canonical.encode()).hexdigest()))
        key = verifier._signing_key("secret", "20261001", "us-east-1", "s3")
        params["X-Amz-Signature"] = hmac.new(key, string_to_sign.encode(), hashlib.sha256).hexdigest()
        url = "https://s3.example.test/bucket/a.txt?" + urlencode(params)
        self.assertEqual(verifier.verify_presigned("GET", url, {"Host": "s3.example.test"}, secret="secret", now=now).access_key_id, "AKID")

    def test_s3_gateway_put_get(self):
        import asyncio
        async def run():
            with tempfile.TemporaryDirectory() as temp:
                metadata = Metadata(Path(temp) / "meta.db")
                keys = KeyStore(metadata)
                keys.initialize("pass")
                engine = BlobEngine(metadata, LocalDiskBlobStore(Path(temp) / "blobs"), keys.require_kek(), chunk_size=32, frame_size=8)
                objects = ObjectService(metadata, engine)
                bucket = objects.create_bucket("user-a")
                client_store = ClientAuthStore(metadata, keys.require_kek())
                client_id = client_store.create_client("cli")
                access_key, secret = client_store.create_key(client_id)
                client_store.grant(client_id, bucket, "", "rw")
                gateway = S3Gateway(objects, client_store)
                verifier = SigV4Verifier()
                now = dt.datetime.now(dt.UTC)

                def signed(method, url, body, timestamp):
                    stamp = timestamp.strftime("%Y%m%dT%H%M%SZ")
                    date = timestamp.strftime("%Y%m%d")
                    payload = hashlib.sha256(body).hexdigest()
                    h = {"Host": "s3.example.test", "x-amz-date": stamp, "x-amz-content-sha256": payload}
                    names = "host;x-amz-content-sha256;x-amz-date"
                    canonical = "\n".join((method, url.split(".test", 1)[1], "", "host:s3.example.test\n"
                                             "x-amz-content-sha256:" + payload + "\n" + "x-amz-date:" + stamp + "\n", names, payload))
                    sts = "\n".join(("AWS4-HMAC-SHA256", stamp, f"{date}/us-east-1/s3/aws4_request", hashlib.sha256(canonical.encode()).hexdigest()))
                    sig = hmac.new(verifier._signing_key(secret, date, "us-east-1", "s3"), sts.encode(), hashlib.sha256).hexdigest()
                    h["Authorization"] = f"AWS4-HMAC-SHA256 Credential={access_key}/{date}/us-east-1/s3/aws4_request, SignedHeaders={names}, Signature={sig}"
                    return h

                url = "https://s3.example.test/user-a/a.txt"
                put_headers = signed("PUT", url, b"hello", now)
                verifier.verify("PUT", url, put_headers, b"hello", secret=secret, now=now)
                gateway._authenticate("PUT", url, put_headers)
                put = await gateway.handle("PUT", url, put_headers, b"hello")
                self.assertEqual(put.status, 200, put.body)
                get = await gateway.handle("GET", url, signed("GET", url, b"", now), b"")
                self.assertEqual((get.status, b"".join([chunk async for chunk in get.stream])), (200, b"hello"))
                root_url = "https://s3.example.test/"
                root = await gateway.handle("GET", root_url, signed("GET", root_url, b"", now), b"")
                self.assertEqual(root.status, 200)
                self.assertIn(b"user-a", root.body)
                head_bucket = await gateway.handle("HEAD", "https://s3.example.test/user-a", signed("HEAD", "https://s3.example.test/user-a", b"", now), b"")
                self.assertEqual(head_bucket.status, 200)
                metadata.close()
        asyncio.run(run())


# ---- M13：S3 请求体流式校验、大小上限、配额预检与失败分片回收 ----

BASE = "https://s3.example.test"
SIGNING_KEY = b"k" * 32
SEED = "a" * 64
AMZ_DATE = "20261001T120000Z"
SCOPE = "20261001/us-east-1/s3/aws4_request"


def signed_chunks(data_parts, *, tamper=False):
    previous, body = SEED, bytearray()
    for data in [*data_parts, b""]:
        sts = "\n".join(("AWS4-HMAC-SHA256-PAYLOAD", AMZ_DATE, SCOPE, previous, EMPTY_SHA256, hashlib.sha256(data).hexdigest()))
        signature = hmac.new(SIGNING_KEY, sts.encode(), hashlib.sha256).hexdigest()
        previous = signature
        payload = (b"X" * len(data)) if tamper and data else data
        body += f"{len(data):x};chunk-signature={signature}\r\n".encode() + payload + b"\r\n"
    return bytes(body)


def unsigned_trailer(data_parts, checksum):
    body = bytearray()
    for data in data_parts:
        body += f"{len(data):x}\r\n".encode() + data + b"\r\n"
    body += b"0\r\n" + f"x-amz-checksum-crc32:{checksum}\r\n\r\n".encode()
    return bytes(body)


async def chunks_of(data, size=7):
    for index in range(0, len(data), size):
        yield data[index:index + size]


class S3PayloadTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.metadata = Metadata(root / "meta.db")
        keys = KeyStore(self.metadata)
        keys.initialize("pass")
        engine = BlobEngine(self.metadata, LocalDiskBlobStore(root / "blobs"), keys.require_kek(), chunk_size=32, frame_size=8)
        self.objects = ObjectService(self.metadata, engine)
        self.bucket = self.objects.create_bucket("user-a")
        self.scope = Scope(self.bucket)
        auth = ClientAuthStore(self.metadata, keys.require_kek())
        client = auth.create_client("cli")
        auth.grant(client, self.bucket, "", "rw")
        principal = auth.secret_for(auth.create_key(client)[0])[0]
        self.gateway = S3Gateway(self.objects, auth)
        self.payload_hash = "UNSIGNED-PAYLOAD"
        self.gateway._authenticate = lambda *args: (principal, SignedRequest(
            "ak", "us-east-1", "s3", ("host",), "", self.payload_hash, SEED, AMZ_DATE, SCOPE, SIGNING_KEY))

    async def asyncTearDown(self):
        self.metadata.close()
        self.temp.cleanup()

    async def put(self, key, body, headers=None, payload_hash="UNSIGNED-PAYLOAD"):
        self.payload_hash = payload_hash
        return await self.gateway.handle("PUT", f"{BASE}/user-a/{key}", headers or {}, body)

    async def read(self, key):
        _, stream = await self.objects.get_object(self.scope, key)
        return b"".join([chunk async for chunk in stream])

    def code(self, response):
        return ElementTree.fromstring(response.body).findtext("Code")

    def exists(self, key):
        return self.metadata.db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key=?", (self.bucket, key)).fetchone() is not None

    async def test_sha256_payload_is_verified_while_streaming(self):
        data = b"payload " * 20
        ok = await self.put("ok.bin", chunks_of(data), {"content-length": str(len(data))}, hashlib.sha256(data).hexdigest())
        self.assertEqual(ok.status, 200, ok.body)
        self.assertEqual(await self.read("ok.bin"), data)
        bad = await self.put("bad.bin", chunks_of(b"tampered" * 20), {}, hashlib.sha256(data).hexdigest())
        self.assertEqual((bad.status, self.code(bad)), (400, "XAmzContentSHA256Mismatch"))
        self.assertFalse(self.exists("bad.bin"))
        # 未声明哈希时按空请求体签名，携带任何内容都会被拒绝。
        smuggled = await self.put("x.bin", b"data", {}, EMPTY_SHA256)
        self.assertEqual(self.code(smuggled), "XAmzContentSHA256Mismatch")

    async def test_streaming_signed_chunks(self):
        parts = [b"a" * 40, b"b" * 25]
        headers = {"content-encoding": "aws-chunked", "x-amz-decoded-content-length": "65"}
        ok = await self.put("signed.bin", chunks_of(signed_chunks(parts), 11), headers, "STREAMING-AWS4-HMAC-SHA256-PAYLOAD")
        self.assertEqual(ok.status, 200, ok.body)
        self.assertEqual(await self.read("signed.bin"), b"".join(parts))
        bad = await self.put("forged.bin", signed_chunks(parts, tamper=True), headers, "STREAMING-AWS4-HMAC-SHA256-PAYLOAD")
        self.assertEqual((bad.status, self.code(bad)), (403, "SignatureDoesNotMatch"))
        self.assertFalse(self.exists("forged.bin"))
        truncated = await self.put("short.bin", signed_chunks(parts)[:-30], headers, "STREAMING-AWS4-HMAC-SHA256-PAYLOAD")
        self.assertEqual((truncated.status, self.code(truncated)), (400, "IncompleteBody"))

    async def test_unsigned_payload_with_crc32_trailer(self):
        parts = [b"hello ", b"trailer"]
        crc = base64.b64encode(zlib.crc32(b"".join(parts)).to_bytes(4, "big")).decode()
        headers = {"content-encoding": "aws-chunked", "x-amz-trailer": "x-amz-checksum-crc32"}
        ok = await self.put("t.bin", unsigned_trailer(parts, crc), headers, "STREAMING-UNSIGNED-PAYLOAD-TRAILER")
        self.assertEqual(ok.status, 200, ok.body)
        self.assertEqual(await self.read("t.bin"), b"hello trailer")
        bad = await self.put("t2.bin", unsigned_trailer(parts, "AAAAAA=="), headers, "STREAMING-UNSIGNED-PAYLOAD-TRAILER")
        self.assertEqual((bad.status, self.code(bad)), (400, "BadDigest"))
        self.assertFalse(self.exists("t2.bin"))

    async def test_declared_size_limits_and_xml_cap(self):
        too_big = await self.put("huge.bin", b"", {"content-length": str(6 * 1024 ** 3)})
        self.assertEqual((too_big.status, self.code(too_big)), (400, "EntityTooLarge"))
        self.payload_hash = "UNSIGNED-PAYLOAD"
        huge_xml = b"<Delete>" + b"<Object><Key>k</Key></Object>" * 80_000 + b"</Delete>"
        response = await self.gateway.handle("POST", f"{BASE}/user-a?delete", {}, huge_xml)
        self.assertEqual((response.status, self.code(response)), (400, "EntityTooLarge"))

    async def test_quota_is_checked_before_and_during_upload(self):
        self.metadata.db.execute("UPDATE buckets SET quota_bytes=100 WHERE id=?", (self.bucket,))
        self.metadata.db.commit()
        stored = []
        original = self.objects.engine.store.put

        async def counting_put(key, data):
            stored.append(key)
            return await original(key, data)
        self.objects.engine.store.put = counting_put
        declared = await self.put("big.bin", chunks_of(b"x" * 200), {"content-length": "200"})
        self.assertEqual((declared.status, self.code(declared)), (403, "QuotaExceeded"))
        self.assertEqual(stored, [], "declared oversize upload must be rejected before writing anything")
        unknown = await self.put("big2.bin", chunks_of(b"x" * 200))
        self.assertEqual(self.code(unknown), "QuotaExceeded")
        self.assertLessEqual(len(stored), 4, "unknown-size upload must stop as soon as the quota is exceeded")
        # 覆盖同名对象时，旧对象的大小计入可用空间。
        await self.objects.put_object(self.scope, "a.bin", b"y" * 80)
        overwrite = await self.put("a.bin", b"z" * 90, {"content-length": "90"})
        self.assertEqual(overwrite.status, 200, overwrite.body)

    async def test_failed_upload_enqueues_written_chunks(self):
        async def failing():
            yield b"x" * 100  # 先写入若干个 32 字节分片
            raise ConnectionError("client went away")
        with self.assertRaises(ConnectionError):
            await self.objects.put_object(self.scope, "broken.bin", failing())
        queued = self.metadata.db.execute("SELECT COUNT(*) FROM gc_queue").fetchone()[0]
        self.assertGreaterEqual(queued, 3)

    async def test_multipart_quota_counts_other_parts(self):
        self.metadata.db.execute("UPDATE buckets SET quota_bytes=100 WHERE id=?", (self.bucket,))
        self.metadata.db.commit()
        upload = await self.objects.create_multipart(self.scope, "m.bin")
        await self.objects.upload_part(self.scope, upload, 1, b"a" * 60, 60)
        with self.assertRaises(QuotaExceededError):
            await self.objects.upload_part(self.scope, upload, 2, b"b" * 60, 60)
        # 重传同一个分段不会重复计算自己。
        await self.objects.upload_part(self.scope, upload, 1, b"c" * 90, 90)

    async def test_get_streams_ranges(self):
        data = bytes(range(200))
        await self.objects.put_object(self.scope, "r.bin", data)
        self.payload_hash = "UNSIGNED-PAYLOAD"
        response = await self.gateway.handle("GET", f"{BASE}/user-a/r.bin", {"range": "bytes=10-49"})
        self.assertEqual((response.status, response.headers["Content-Length"], response.headers["Content-Range"]), (206, "40", "bytes 10-49/200"))
        self.assertEqual(b"".join([chunk async for chunk in response.stream]), data[10:50])
        full = await self.gateway.handle("GET", f"{BASE}/user-a/r.bin", {})
        self.assertEqual(b"".join([chunk async for chunk in full.stream]), data)


# ---- M11：S3 CopyObject、UploadPartCopy 与 DeleteObjects ----

NS = "http://s3.amazonaws.com/doc/2006-03-01/"


def local(tag):
    return tag.rsplit("}", 1)[-1]


class S3CopyDeleteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.metadata = Metadata(root / "meta.db")
        keys = KeyStore(self.metadata)
        keys.initialize("pass")
        engine = BlobEngine(self.metadata, LocalDiskBlobStore(root / "blobs"), keys.require_kek(), chunk_size=32, frame_size=8)
        self.objects = ObjectService(self.metadata, engine)
        self.bucket = self.objects.create_bucket("user-a", quota_bytes=10_000_000)
        self.other = self.objects.create_bucket("user-b")
        self.auth = ClientAuthStore(self.metadata, keys.require_kek())
        client = self.auth.create_client("cli")
        access_key, _ = self.auth.create_key(client)
        self.auth.grant(client, self.bucket, "", "rw")
        self.auth.grant(self.auth.create_client("other"), self.other, "", "rw")
        self.principal = self.auth.secret_for(access_key)[0]
        self.gateway = S3Gateway(self.objects, self.auth)
        # 签名在 test_s3_signature 中覆盖；这里直接注入已认证的客户端，专注于操作语义。
        self.gateway._authenticate = lambda *args: (self.principal, SignedRequest("ak", "us-east-1", "s3", ("host",), ""))
        self.scope = Scope(self.bucket)

    async def asyncTearDown(self):
        self.metadata.close()
        self.temp.cleanup()

    async def call(self, method, path, headers=None, body=b""):
        response = await self.gateway.handle(method, BASE + path, headers or {}, body)
        if response.stream is not None:
            content = b"".join([chunk async for chunk in response.stream])
            return type(response)(response.status, response.headers, content)
        return response

    async def read(self, key, scope=None):
        _, stream = await self.objects.get_object(scope or self.scope, key)
        return b"".join([chunk async for chunk in stream])

    def error_code(self, response):
        return ElementTree.fromstring(response.body).findtext("Code")

    async def test_copy_object_shares_blob_and_keeps_bytes(self):
        await self.objects.put_object(self.scope, "src.txt", b"hello world", content_type="text/plain")
        response = await self.call("PUT", "/user-a/dir/copy.txt", {"x-amz-copy-source": "/user-a/src.txt"})
        self.assertEqual(response.status, 200, response.body)
        root = ElementTree.fromstring(response.body)
        self.assertEqual(local(root.tag), "CopyObjectResult")
        self.assertTrue(root.findtext("LastModified").endswith("Z"))
        self.assertEqual(await self.read("dir/copy.txt"), b"hello world")
        copy = self.objects.head_object(self.scope, "dir/copy.txt")
        self.assertEqual(copy.content_type, "text/plain")
        self.assertEqual(copy.blob_uuid, self.objects.head_object(self.scope, "src.txt").blob_uuid)
        used = self.metadata.db.execute("SELECT used_bytes FROM buckets WHERE id=?", (self.bucket,)).fetchone()[0]
        self.assertEqual(used, 22)
        # 删除源后副本仍可读：Blob 引用计数正确。
        await self.objects.delete_objects(self.scope, ["src.txt"])
        self.assertEqual(await self.read("dir/copy.txt"), b"hello world")

    async def test_copy_never_writes_empty_object(self):
        await self.objects.put_object(self.scope, "keep.txt", b"important")
        missing = await self.call("PUT", "/user-a/keep.txt", {"x-amz-copy-source": "user-a/missing.txt"})
        self.assertEqual((missing.status, self.error_code(missing)), (404, "NoSuchKey"))
        denied = await self.call("PUT", "/user-a/keep.txt", {"x-amz-copy-source": "user-b/whatever"})
        self.assertIn(denied.status, (403, 404))
        self.assertEqual(await self.read("keep.txt"), b"important")

    async def test_copy_url_encoded_source_and_self_copy_rules(self):
        await self.objects.put_object(self.scope, "照片 1.png", b"img", content_type="image/png")
        encoded = await self.call("PUT", "/user-a/b.png", {"x-amz-copy-source": "/user-a/%E7%85%A7%E7%89%87%201.png"})
        self.assertEqual(encoded.status, 200, encoded.body)
        same = await self.call("PUT", "/user-a/b.png", {"x-amz-copy-source": "/user-a/b.png"})
        self.assertEqual((same.status, self.error_code(same)), (400, "InvalidRequest"))
        replace = await self.call("PUT", "/user-a/b.png", {"x-amz-copy-source": "/user-a/b.png",
                                                           "x-amz-metadata-directive": "REPLACE",
                                                           "content-type": "image/x-test", "x-amz-meta-owner": "alice@example.com"})
        self.assertEqual(replace.status, 200, replace.body)
        info = self.objects.head_object(self.scope, "b.png")
        self.assertEqual((info.content_type, info.user_meta), ("image/x-test", {"owner": "alice@example.com"}))
        self.assertEqual(await self.read("b.png"), b"img")

    async def test_copy_preconditions_and_quota(self):
        info = await self.objects.put_object(self.scope, "a.bin", b"abc")
        failed = await self.call("PUT", "/user-a/b.bin", {"x-amz-copy-source": "/user-a/a.bin", "x-amz-copy-source-if-match": '"nope"'})
        self.assertEqual((failed.status, self.error_code(failed)), (412, "PreconditionFailed"))
        ok = await self.call("PUT", "/user-a/b.bin", {"x-amz-copy-source": "/user-a/a.bin", "x-amz-copy-source-if-match": f'"{info.etag}"'})
        self.assertEqual(ok.status, 200)
        self.metadata.db.execute("UPDATE buckets SET quota_bytes=7 WHERE id=?", (self.bucket,))
        self.metadata.db.commit()
        over = await self.call("PUT", "/user-a/c.bin", {"x-amz-copy-source": "/user-a/a.bin"})
        self.assertEqual((over.status, self.error_code(over)), (403, "QuotaExceeded"))

    async def test_copy_keeps_destination_public_link_only(self):
        await self.objects.put_object(self.scope, "src.txt", b"new")
        await self.objects.put_object(self.scope, "dst.txt", b"old")
        token = self.objects.set_public(self.scope, "dst.txt", True).public_token
        self.objects.set_public(self.scope, "src.txt", True)
        await self.call("PUT", "/user-a/dst.txt", {"x-amz-copy-source": "/user-a/src.txt"})
        self.assertEqual(self.objects.head_object(self.scope, "dst.txt").public_token, token)
        await self.call("PUT", "/user-a/fresh.txt", {"x-amz-copy-source": "/user-a/src.txt"})
        self.assertIsNone(self.objects.head_object(self.scope, "fresh.txt").public_token)

    async def test_upload_part_copy_with_ranges(self):
        data = bytes(range(256)) * 40  # 10240 字节，按测试用的极小分片已有数百片
        await self.objects.put_object(self.scope, "big.bin", data)
        created = await self.call("POST", "/user-a/joined.bin?uploads")
        upload_id = ElementTree.fromstring(created.body).findtext("UploadId")
        split = 6 * 1024 * 1024
        self.assertLess(len(data), split)
        # 单段复制整个源对象；第二段只复制一个范围。
        first = await self.call("PUT", f"/user-a/joined.bin?partNumber=1&uploadId={upload_id}", {"x-amz-copy-source": "/user-a/big.bin"})
        self.assertEqual(first.status, 200, first.body)
        self.assertEqual(local(ElementTree.fromstring(first.body).tag), "CopyPartResult")
        etag1 = ElementTree.fromstring(first.body).findtext("ETag")
        complete = (f'<CompleteMultipartUpload xmlns="{NS}"><Part><PartNumber>1</PartNumber>'
                    f"<ETag>{etag1}</ETag></Part></CompleteMultipartUpload>").encode()
        done = await self.call("POST", f"/user-a/joined.bin?uploadId={upload_id}", {}, complete)
        self.assertEqual(done.status, 200, done.body)
        self.assertEqual(await self.read("joined.bin"), data)

        created = await self.call("POST", "/user-a/slice.bin?uploads")
        upload_id = ElementTree.fromstring(created.body).findtext("UploadId")
        part = await self.call("PUT", f"/user-a/slice.bin?partNumber=1&uploadId={upload_id}",
                               {"x-amz-copy-source": "/user-a/big.bin", "x-amz-copy-source-range": "bytes=100-299"})
        etag = ElementTree.fromstring(part.body).findtext("ETag")
        await self.call("POST", f"/user-a/slice.bin?uploadId={upload_id}", {},
                        f"<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>{etag}</ETag></Part></CompleteMultipartUpload>".encode())
        self.assertEqual(await self.read("slice.bin"), data[100:300])
        bad = await self.call("PUT", f"/user-a/slice2.bin?partNumber=1&uploadId={upload_id}",
                              {"x-amz-copy-source": "/user-a/big.bin", "x-amz-copy-source-range": "bytes=0-999999"})
        self.assertEqual(bad.status, 400)

    async def test_delete_objects_reports_each_key(self):
        for key in ("a.txt", "b.txt", "dir/c.txt"):
            await self.objects.put_object(self.scope, key, b"x")
        body = (f'<Delete xmlns="{NS}"><Object><Key>a.txt</Key></Object><Object><Key>dir/c.txt</Key></Object>'
                "<Object><Key>missing.txt</Key></Object><Object><Key>../evil</Key></Object></Delete>").encode()
        response = await self.call("POST", "/user-a?delete", {}, body)
        self.assertEqual(response.status, 200, response.body)
        root = ElementTree.fromstring(response.body)
        deleted = [node.findtext(f"{{{NS}}}Key") for node in root if local(node.tag) == "Deleted"]
        errors = [(node.findtext(f"{{{NS}}}Key"), node.findtext(f"{{{NS}}}Code")) for node in root if local(node.tag) == "Error"]
        self.assertEqual(deleted, ["a.txt", "dir/c.txt", "missing.txt"])
        self.assertEqual(errors, [("../evil", "InvalidArgument")])
        self.assertEqual([item.key for item in self.objects.list_objects(self.scope, "", None).objects], ["b.txt"])

        quiet = await self.call("POST", "/user-a?delete", {}, b"<Delete><Quiet>true</Quiet><Object><Key>b.txt</Key></Object></Delete>")
        self.assertEqual([local(node.tag) for node in ElementTree.fromstring(quiet.body)], [])

    async def test_delete_objects_respects_prefix_grants_and_rejects_bad_xml(self):
        limited = self.auth.create_client("limited")
        self.auth.grant(limited, self.bucket, "public/", "rw")
        access_key, _ = self.auth.create_key(limited)
        self.principal = self.auth.secret_for(access_key)[0]
        await self.objects.put_object(self.scope, "public/a.txt", b"x")
        await self.objects.put_object(self.scope, "private/b.txt", b"x")
        response = await self.call("POST", "/user-a?delete", {},
                                   b"<Delete><Object><Key>public/a.txt</Key></Object><Object><Key>private/b.txt</Key></Object></Delete>")
        codes = {node.findtext(f"{{{NS}}}Key"): node.findtext(f"{{{NS}}}Code") for node in ElementTree.fromstring(response.body) if local(node.tag) == "Error"}
        self.assertEqual(codes, {"private/b.txt": "AccessDenied"})
        self.assertEqual(self.objects.head_object(self.scope, "private/b.txt").size, 1)
        for bad in (b"not xml", b"<Delete></Delete>", b"<Other/>"):
            response = await self.call("POST", "/user-a?delete", {}, bad)
            self.assertEqual((response.status, self.error_code(response)), (400, "MalformedXML"))

    async def test_complete_multipart_accepts_namespaced_xml(self):
        created = await self.call("POST", "/user-a/m.bin?uploads")
        upload_id = ElementTree.fromstring(created.body).findtext("UploadId")
        part = await self.call("PUT", f"/user-a/m.bin?partNumber=1&uploadId={upload_id}", {}, b"payload")
        body = (f'<CompleteMultipartUpload xmlns="{NS}"><Part><PartNumber>1</PartNumber>'
                f'<ETag>{part.headers["ETag"]}</ETag></Part></CompleteMultipartUpload>').encode()
        done = await self.call("POST", f"/user-a/m.bin?uploadId={upload_id}", {}, body)
        self.assertEqual(done.status, 200, done.body)
        self.assertEqual(await self.read("m.bin"), b"payload")

    async def test_multipart_objects_can_be_deleted_overwritten_and_copied(self):
        async def multipart(key, payload):
            upload = await self.objects.create_multipart(self.scope, key)
            part = await self.objects.upload_part(self.scope, upload, 1, payload)
            await self.objects.complete_multipart(self.scope, upload, [(1, part.etag)])
        await multipart("m1.bin", b"one")
        await self.objects.put_object(self.scope, "m1.bin", b"overwritten")
        self.assertEqual(await self.read("m1.bin"), b"overwritten")
        await multipart("m2.bin", b"two")
        await self.call("PUT", "/user-a/m2-copy.bin", {"x-amz-copy-source": "/user-a/m2.bin"})
        await self.objects.delete_objects(self.scope, ["m2.bin"])
        self.assertEqual(await self.read("m2-copy.bin"), b"two")
        await self.objects.delete_objects(self.scope, ["m2-copy.bin"])
        self.assertEqual(self.metadata.db.execute("SELECT COUNT(*) FROM uploads").fetchone()[0], 0)

    async def test_list_objects_v2_recursive_and_pagination(self):
        for key in ("a.txt", "docs/b.txt", "docs/sub/c.txt"):
            await self.objects.put_object(self.scope, key, b"x")
        def parse(response):
            root = ElementTree.fromstring(response.body)
            keys = [node.findtext("Key") for node in root if local(node.tag) == "Contents"]
            prefixes = [node.findtext("Prefix") for node in root if local(node.tag) == "CommonPrefixes"]
            return root, keys, prefixes
        _, keys, prefixes = parse(await self.call("GET", "/user-a?list-type=2"))
        self.assertEqual((keys, prefixes), (["a.txt", "docs/b.txt", "docs/sub/c.txt"], []))
        _, keys, prefixes = parse(await self.call("GET", "/user-a?list-type=2&delimiter=/"))
        self.assertEqual((keys, prefixes), (["a.txt"], ["docs/"]))
        root, keys, _ = parse(await self.call("GET", "/user-a?list-type=2&max-keys=2"))
        self.assertEqual((keys, root.findtext("IsTruncated")), (["a.txt", "docs/b.txt"], "true"))
        self.assertTrue(root.find("Contents").findtext("LastModified").endswith("Z"))
        token = root.findtext("NextContinuationToken")
        root, keys, _ = parse(await self.call("GET", f"/user-a?list-type=2&max-keys=2&continuation-token={token}"))
        self.assertEqual((keys, root.findtext("IsTruncated")), (["docs/sub/c.txt"], "false"))

    async def test_abort_multipart_upload(self):
        created = await self.call("POST", "/user-a/aborted.bin?uploads")
        upload_id = ElementTree.fromstring(created.body).findtext("UploadId")
        await self.call("PUT", f"/user-a/aborted.bin?partNumber=1&uploadId={upload_id}", {}, b"partial")
        response = await self.call("DELETE", f"/user-a/aborted.bin?uploadId={upload_id}")
        self.assertEqual(response.status, 204, response.body)
        self.assertIsNone(self.metadata.db.execute("SELECT 1 FROM uploads WHERE upload_id=?", (upload_id,)).fetchone())
        self.assertGreater(self.metadata.db.execute("SELECT COUNT(*) FROM gc_queue").fetchone()[0], 0)
