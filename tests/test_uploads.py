import asyncio
import hashlib
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

from tests.support import Client
from tgdrive.app import create_app
from tgdrive.blobengine import BlobEngine
from tgdrive.blobstore import LocalDiskBlobStore
from tgdrive.errors import QuotaExceededError, VersionConflict
from tgdrive.fingerprint import BlockHasher, combine
from tgdrive.keystore import KeyStore
from tgdrive.metadata import Metadata
from tgdrive.objects import ObjectService, Scope
from tgdrive.offline.resources import MIB, ResourceSettings
from tgdrive.work import Limiter, RateLimiter

# ---- 秒传：内容指纹随写入计算，同一存储桶内相同内容直接引用已有 Blob ----

BLOCK = 64  # 测试用的小分块


def reference(data: bytes, block: int = BLOCK) -> str:
    """按文档约定的算法独立计算指纹，用来校验服务端的实现。"""
    leaves = b"".join(hashlib.sha256(data[i:i + block]).digest() for i in range(0, len(data), block))
    return hashlib.sha256(b"tgdrive-fp-v1\n" + len(data).to_bytes(8, "big") + leaves).hexdigest()


class FingerprintTests(unittest.TestCase):
    def test_hasher_matches_reference_for_any_chunking(self):
        data = os.urandom(BLOCK * 5 + 17)
        for step in (1, 7, BLOCK - 1, BLOCK, BLOCK + 1, len(data)):
            hasher = BlockHasher(BLOCK)
            for i in range(0, len(data), step):
                hasher.update(data[i:i + step])
            self.assertEqual(combine(len(data), hasher.finish()), reference(data), step)

    def test_exact_multiple_has_no_trailing_empty_block(self):
        hasher = BlockHasher(BLOCK)
        hasher.update(b"x" * BLOCK * 2)
        self.assertEqual(len(hasher.finish()), 64)


class InstantUploadTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.metadata = Metadata(root / "meta.db")
        keys = KeyStore(self.metadata)
        keys.initialize("pass")
        self.engine = BlobEngine(self.metadata, LocalDiskBlobStore(root / "blobs"), keys.require_kek(),
                                 chunk_size=BLOCK, frame_size=16)
        self.engine.fingerprint_block = BLOCK
        self.service = ObjectService(self.metadata, self.engine)
        self.service.MIN_PART_SIZE = 1
        self.scope = Scope(self.service.create_bucket("user-a"))
        self.other = Scope(self.service.create_bucket("user-b"))

    async def asyncTearDown(self):
        self.metadata.close()
        self.temp.cleanup()

    def blob_count(self):
        return self.metadata.db.execute("SELECT COUNT(*) FROM blobs").fetchone()[0]

    async def test_single_put_hit_shares_blob_without_new_data(self):
        data = os.urandom(BLOCK * 3 + 5)
        first = await self.service.put_object(self.scope, "a/one.bin", data, len(data), "application/x-test")
        hit = self.service.instant_put(self.scope, "b/two.bin", len(data), reference(data))
        self.assertIsNotNone(hit)
        self.assertEqual((hit.etag, hit.size), (first.etag, first.size))
        self.assertEqual(hit.content_type, "application/x-test")
        self.assertEqual(self.blob_count(), 1)
        refcount = self.metadata.db.execute("SELECT refcount FROM blobs").fetchone()[0]
        self.assertEqual(refcount, 2)
        stream = (await self.service.get_object(self.scope, "b/two.bin"))[1]
        self.assertEqual(b"".join([piece async for piece in stream]), data)

    async def test_deleting_one_copy_keeps_the_other_readable(self):
        data = os.urandom(BLOCK * 2)
        await self.service.put_object(self.scope, "a.bin", data, len(data))
        self.service.instant_put(self.scope, "b.bin", len(data), reference(data))
        await self.service.delete_objects(self.scope, ["a.bin"])
        stream = (await self.service.get_object(self.scope, "b.bin"))[1]
        self.assertEqual(b"".join([piece async for piece in stream]), data)

    async def test_miss_on_unknown_content_or_wrong_size(self):
        data = os.urandom(BLOCK + 1)
        await self.service.put_object(self.scope, "a.bin", data, len(data))
        self.assertIsNone(self.service.instant_put(self.scope, "b.bin", len(data), reference(os.urandom(BLOCK + 1))))
        self.assertIsNone(self.service.instant_put(self.scope, "b.bin", len(data) + 1, reference(data)))

    async def test_never_matches_other_buckets_or_outside_scope_prefix(self):
        data = os.urandom(BLOCK * 2)
        await self.service.put_object(self.scope, "private/a.bin", data, len(data))
        self.assertIsNone(self.service.instant_put(self.other, "copy.bin", len(data), reference(data)))
        narrow = Scope(self.scope.bucket_id, prefix="public/")
        self.assertIsNone(self.service.instant_put(narrow, "public/copy.bin", len(data), reference(data)))

    async def test_size_probe_matches_fingerprint_scope(self):
        # 秒传预检：只在同一存储桶、授权前缀内按大小判断；没有同样大小的文件时前端可以跳过计算指纹。
        data = os.urandom(BLOCK * 2)
        await self.service.put_object(self.scope, "private/a.bin", data, len(data))
        self.assertTrue(self.service.has_size_candidate(self.scope, len(data)))
        self.assertFalse(self.service.has_size_candidate(self.scope, len(data) + 1))
        self.assertFalse(self.service.has_size_candidate(self.other, len(data)), "不透露其他存储桶的文件")
        self.assertFalse(self.service.has_size_candidate(Scope(self.scope.bucket_id, prefix="public/"), len(data)))

    async def test_trash_internal_prefix_is_ignored(self):
        data = os.urandom(BLOCK * 2)
        await self.service.put_object(self.scope, "a.bin", data, len(data))
        await self.service.trash(self.scope, ["a.bin"])
        self.assertIsNone(self.service.instant_put(self.scope, "b.bin", len(data), reference(data)))

    async def test_overwrite_keeps_public_link(self):
        data = os.urandom(BLOCK * 2)
        await self.service.put_object(self.scope, "a.bin", data, len(data))
        await self.service.put_object(self.scope, "b.bin", b"old", 3)
        token = self.service.set_public(self.scope, "b.bin", True).public_token
        hit = self.service.instant_put(self.scope, "b.bin", len(data), reference(data))
        self.assertEqual(hit.public_token, token)

    async def test_writing_identical_content_merges_into_existing_blob(self):
        data = os.urandom(BLOCK * 3 + 5)
        first = await self.service.put_object(self.scope, "a.jpg", data, len(data))
        second = await self.service.put_object(self.scope, "copy/a.jpg", data, len(data))
        self.assertEqual(second.blob_uuid, first.blob_uuid, "写入后发现相同内容：改为引用已有数据")
        self.assertEqual(self.blob_count(), 1, "新写入的那份已删除")
        self.assertEqual(self.metadata.db.execute("SELECT refcount FROM blobs").fetchone()[0], 2)
        used = self.metadata.db.execute("SELECT used_bytes FROM buckets WHERE id=?", (self.scope.bucket_id,)).fetchone()[0]
        self.assertEqual(used, 2 * len(data), "配额与秒传一样按文件计算")
        await self.service.delete_objects(self.scope, ["a.jpg"])
        stream = (await self.service.get_object(self.scope, "copy/a.jpg"))[1]
        self.assertEqual(b"".join([piece async for piece in stream]), data)
        # 其他存储桶、系统小对象不合并。
        other = await self.service.put_object(self.other, "a.jpg", data, len(data))
        self.assertNotEqual(other.blob_uuid, first.blob_uuid)
        small = await self.service.put_object(self.scope, ".tgdrive/thumbnails/x/thumb", data, len(data), small=True)
        self.assertNotEqual(small.blob_uuid, first.blob_uuid)

    async def test_multipart_merge_keeps_its_own_etag_and_completion_record(self):
        data = os.urandom(BLOCK * 2 + 9)
        first = await self.service.put_object(self.scope, "a.bin", data, len(data))
        upload = await self.service.create_multipart(self.scope, "b.bin")
        part = await self.service.upload_part(self.scope, upload, 1, data)
        info = await self.service.complete_multipart(self.scope, upload, [(1, part.etag)])
        self.assertEqual(info.blob_uuid, first.blob_uuid)
        self.assertTrue(info.etag.endswith("-1"), "S3 分段上传的 ETag 不变")
        self.assertEqual(self.blob_count(), 1)
        again = await self.service.complete_multipart(self.scope, upload, [(1, part.etag)])
        self.assertEqual(again.key, "b.bin", "重复完成请求仍按幂等返回")

    async def test_quota_is_still_enforced(self):
        data = os.urandom(BLOCK * 2)
        await self.service.put_object(self.scope, "a.bin", data, len(data))
        self.metadata.db.execute("UPDATE buckets SET quota_bytes = ? WHERE id = ?", (len(data) + 10, self.scope.bucket_id))
        self.metadata.db.commit()
        with self.assertRaises(QuotaExceededError):
            self.service.instant_put(self.scope, "b.bin", len(data), reference(data))

    async def test_same_path_reupload_is_safe(self):
        data = os.urandom(BLOCK * 2)
        await self.service.put_object(self.scope, "a.bin", data, len(data))
        self.assertIsNotNone(self.service.instant_put(self.scope, "a.bin", len(data), reference(data)))
        self.assertEqual(self.metadata.db.execute("SELECT refcount FROM blobs").fetchone()[0], 1)
        stream = (await self.service.get_object(self.scope, "a.bin"))[1]
        self.assertEqual(b"".join([piece async for piece in stream]), data)

    async def test_multipart_aligned_parts_produce_same_fingerprint(self):
        data = os.urandom(BLOCK * 5 + 9)
        upload = await self.service.create_multipart(self.scope, "big.bin")
        sizes = [BLOCK * 2, BLOCK * 2, BLOCK + 9]
        parts, offset = [], 0
        for number, size in enumerate(sizes, 1):
            info = await self.service.upload_part(self.scope, upload, number, data[offset:offset + size], size)
            parts.append((number, info.etag))
            offset += size
        await self.service.complete_multipart(self.scope, upload, parts)
        hit = self.service.instant_put(self.scope, "again.bin", len(data), reference(data))
        self.assertIsNotNone(hit)
        self.assertEqual(self.blob_count(), 1)

    async def test_multipart_parts_can_arrive_out_of_order(self):
        data = os.urandom(BLOCK * 3 + 1)
        upload = await self.service.create_multipart(self.scope, "big.bin")
        sizes = [BLOCK, BLOCK, BLOCK + 1]
        slices = [data[:BLOCK], data[BLOCK:BLOCK * 2], data[BLOCK * 2:]]
        etags = {}
        for number in (3, 1, 2):
            etags[number] = (await self.service.upload_part(self.scope, upload, number, slices[number - 1], sizes[number - 1])).etag
        await self.service.complete_multipart(self.scope, upload, [(n, etags[n]) for n in (1, 2, 3)])
        self.assertIsNotNone(self.service.instant_put(self.scope, "x.bin", len(data), reference(data)))

    async def test_multipart_unaligned_parts_get_no_fingerprint(self):
        data = os.urandom(BLOCK * 3)
        upload = await self.service.create_multipart(self.scope, "odd.bin")
        sizes = [BLOCK + 8, BLOCK + 8, BLOCK * 3 - 2 * (BLOCK + 8)]
        parts, offset = [], 0
        for number, size in enumerate(sizes, 1):
            info = await self.service.upload_part(self.scope, upload, number, data[offset:offset + size], size)
            parts.append((number, info.etag))
            offset += size
        await self.service.complete_multipart(self.scope, upload, parts)
        self.assertIsNone(self.service.instant_put(self.scope, "x.bin", len(data), reference(data)))

    async def test_server_side_copy_keeps_fingerprint(self):
        data = os.urandom(BLOCK * 2)
        await self.service.put_object(self.scope, "a.bin", data, len(data))
        await self.service.copy_object(self.scope, "a.bin", self.scope, "copy.bin")
        await self.service.delete_objects(self.scope, ["a.bin"])
        self.assertIsNotNone(self.service.instant_put(self.scope, "c.bin", len(data), reference(data)))

    async def test_invalid_input_and_empty_files_are_rejected(self):
        with self.assertRaises(ValueError):
            self.service.instant_put(self.scope, "a.bin", 10, "nothex")
        with self.assertRaises(ValueError):
            self.service.instant_put(self.scope, "a.bin", 0, reference(b""))


class InstantUploadHttpTests(unittest.TestCase):
    """网页接口与访问密钥接口使用同一套指纹算法；默认 16 MiB 分块在小文件上就是单块。"""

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

    def test_web_api_hit_miss_and_isolation(self):
        data = b"hello instant world" * 100
        fp = reference(data, 16 * 1024 * 1024)

        async def run():
            alice = await self.client.login("user", "alice@example.com", "alice password")
            bob = await self.client.login("user", "bob@example.com", "bob password")
            status, _, _ = await self.client.request("PUT", "/api/user/v1/files?path=a/one.txt", data,
                                                     {**alice, "content-type": "text/plain", "content-length": str(len(data))})
            self.assertEqual(status, 200)

            def probe(auth, path, **extra):
                payload = {"path": path, "size": len(data), "fingerprint": fp, **extra}
                return self.client.request("POST", "/api/user/v1/files/instant", json.dumps(payload).encode(), auth)

            status, _, body = await probe(alice, "b/two.txt", public=True)
            result = json.loads(body)
            self.assertEqual((status, result["hit"], result["key"], result["size"]), (200, True, "b/two.txt", len(data)))
            self.assertTrue(result["public_token"])
            status, _, body = await self.client.request("GET", "/api/user/v1/content?path=b/two.txt", b"", alice)
            self.assertEqual((status, body), (200, data))
            status, _, body = await probe(bob, "mine.txt")
            self.assertEqual((status, json.loads(body)), (200, {"hit": False}))
            status, _, _ = await self.client.request("POST", "/api/user/v1/files/instant", b"{}", {**alice})
            self.assertEqual(status, 400)
            status, _, _ = await probe({"cookie": alice["cookie"]}, "x.txt")
            self.assertIn(status, (401, 403))

        asyncio.run(run())

    def test_key_api_hit_and_miss(self):
        data = os.urandom(5000)
        fp = reference(data, 16 * 1024 * 1024)
        auth = self.app.s3.auth
        cid = auth.create_client("cli", owner_user_id=self.alice.id)
        ak, secret = auth.create_key(cid)
        auth.grant(cid, self.alice.bucket_id, "", "rw")
        headers = {"authorization": f"Bearer {ak}:{secret}"}

        async def run():
            status, _, _ = await self.client.request("PUT", "/api/v1/files?path=one.bin", data,
                                                     {**headers, "content-length": str(len(data))})
            self.assertEqual(status, 200)
            payload = json.dumps({"path": "two.bin", "size": len(data), "fingerprint": fp}).encode()
            status, _, body = await self.client.request("POST", "/api/v1/files/instant", payload, headers)
            self.assertEqual((status, json.loads(body)["hit"]), (200, True))
            miss = json.dumps({"path": "three.bin", "size": len(data), "fingerprint": "0" * 64}).encode()
            status, _, body = await self.client.request("POST", "/api/v1/files/instant", miss, headers)
            self.assertEqual((status, json.loads(body)), (200, {"hit": False}))

        asyncio.run(run())


# ---- 上传限制：全局写入名额、平均限速、Bot 发送间隔与网页并发都来自「下载与资源」配置并随时生效 ----

class ResourceBudgetTests(unittest.TestCase):
    """只计算资源预算，不初始化应用、数据库或外部组件。"""

    def effective(self, memory=750 * MIB, cpu=1, **config):
        resources = ResourceSettings.__new__(ResourceSettings)
        resources._config = ResourceSettings.validate(config)
        resources.detected = {"cpu_cores": cpu, "memory_bytes": memory}
        resources.platform_tools = {"x_available": True}
        return resources.effective()

    def parallel(self, effective):
        return tuple(effective[key] for key in ("transfer_concurrency", "bucket_concurrency", "upload_concurrency", "web_part_concurrency"))

    def test_7z_memory_uses_auto_or_admin_limit_within_container_budget(self):
        for memory, configured, expected in ((None, 0, 256), (256, 0, 128), (1024, 0, 256),
                                              (2048, 0, 512), (8192, 0, 1024), (2048, 768, 768),
                                              (2048, 2048, 1024), (2048, 128, 128)):
            with self.subTest(memory=memory, configured=configured):
                budget = memory * MIB if memory is not None else None
                effective = self.effective(memory=budget, sevenzip_memory_mib=configured)
                self.assertEqual(effective["sevenzip_memory_mib"], expected)
        for invalid in (-1, 127, 8193, 256.5, True, "512"):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, "解压内存上限"):
                ResourceSettings.validate({"sevenzip_memory_mib": invalid})

    def test_low_defaults_allow_parallel_transfers_in_personal_deployment(self):
        effective = self.effective()
        # 个人部署：低资源档也允许每个账号用满读取名额（不再减半），离线下载默认同时 3 个（自定义可到 4 个）。
        self.assertEqual((effective["mode"], effective["concurrency"]), ("low", 3))
        self.assertEqual(self.effective(mode="custom", concurrency=4)["concurrency"], 4)
        self.assertEqual(self.parallel(effective), (8, 6, 4, 4))
        self.assertFalse(effective["transfer_reduced"] or effective["upload_reduced"])
        self.assertEqual((effective["web_file_concurrency"], effective["bot_interval_ms"]), (2, 1000))

    def test_explicit_low_mode_still_caps_higher_admin_limits(self):
        effective = self.effective(memory=8192 * MIB, cpu=4, mode="low", transfer_concurrency=16,
                                   bucket_concurrency=16, upload_concurrency=16, web_part_concurrency=8)
        self.assertEqual(self.parallel(effective), (8, 8, 8, 8))
        self.assertTrue(effective["transfer_reduced"] and effective["upload_reduced"])

    def test_small_or_unknown_memory_keeps_conservative_limits(self):
        # 读取每路约 24 MB、写入每路约 32 MB，最多各占内存的三分之一；不足 512 MiB 或未知时读写最多 3 路。
        for memory, expected in ((None, (3, 3, 3, 3)), (128, (2, 2, 1, 1)), (256, (3, 3, 2, 2)),
                                 (511, (3, 3, 3, 3)), (512, (7, 6, 4, 4))):
            with self.subTest(memory=memory):
                effective = self.effective(memory=memory * MIB if memory else None)
                self.assertEqual(self.parallel(effective), expected)
                self.assertEqual(effective["concurrency"], 3 if memory and memory >= 512 else 2 if memory else 1)
                self.assertEqual(self.effective(memory=memory * MIB if memory else None, mode="custom", concurrency=4)["concurrency"], 3 if memory == 512 else 2 if memory else 1)

    def test_lower_admin_limits_are_preserved(self):
        effective = self.effective(transfer_concurrency=2, bucket_concurrency=1, upload_concurrency=1, web_part_concurrency=1)
        self.assertEqual(self.parallel(effective), (2, 1, 1, 1))
        self.assertFalse(effective["transfer_reduced"] or effective["upload_reduced"])

    def test_standard_and_custom_memory_budgets_remain_unchanged(self):
        config = {"transfer_concurrency": 8, "bucket_concurrency": 3, "upload_concurrency": 6, "web_part_concurrency": 6}
        standard = self.effective(memory=8192 * MIB, cpu=4, **config)
        self.assertEqual((standard["mode"], standard["concurrency"]), ("standard", 2))
        self.assertEqual(self.parallel(standard), (8, 3, 6, 6))
        custom = self.effective(memory=512 * MIB, cpu=4, mode="custom", **config)
        # 网页上传并发不超过写入存储的分片数（这里按内存收紧到 5）。
        self.assertEqual(self.parallel(custom), (7, 3, 5, 5))


    def test_raised_limits_and_memory_ceiling_for_offline_tasks(self):
        # 1 GiB 以上的机器：离线下载按每个任务约 64 MB、默认最多占内存 60% 封顶，最多 16 个。
        for memory, expected in ((1024, 9), (2048, 16), (16384, 16)):
            with self.subTest(memory=memory):
                self.assertEqual(self.effective(memory=memory * MIB, cpu=4, mode="custom", concurrency=16, download_connections=1)["concurrency"], expected)
        self.assertTrue(self.effective(memory=1024 * MIB, cpu=4, mode="custom", concurrency=16, download_connections=1)["reduced"])
        # 封顶比例可配置（10%–80%）。
        for percent, expected in ((80, 12), (30, 4), (10, 1)):
            with self.subTest(percent=percent):
                self.assertEqual(self.effective(memory=1024 * MIB, cpu=4, mode="custom", concurrency=16, download_connections=1,
                                                download_memory_percent=percent)["concurrency"], expected)
        # 每多一个连接，任务按多 32 MiB 估算：默认 4 个连接时每个任务约 160 MiB（2 GiB 7 个、4 GiB 15 个、8 GiB 起 16 个）。
        for connections, memory, expected in ((4, 2048, 7), (4, 4096, 15), (4, 8192, 16), (8, 2048, 4)):
            with self.subTest(connections=connections, memory=memory):
                effective = self.effective(memory=memory * MIB, cpu=1, mode="custom", concurrency=16, download_connections=connections)
                self.assertEqual((effective["concurrency"], effective["download_connections"]), (expected, connections))
        self.assertEqual(self.effective(memory=750 * MIB, mode="custom", download_connections=8)["download_connections"], 2,
                         "内存不足 1 GiB 时每个任务最多 2 个连接")
        for bad in (0, 9):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.effective(download_connections=bad)
        for bad in (9, 81, 60.5, True):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.effective(download_memory_percent=bad)
        # 内存不足 1 GiB 仍按原来的分档，不受比例影响。
        self.assertEqual(self.effective(memory=750 * MIB, mode="custom", concurrency=16, download_memory_percent=80)["concurrency"], 4)
        # 单核但内存充足：下载上限只看内存，不因核数少而固定在 4 个。
        self.assertEqual(self.effective(memory=2048 * MIB, cpu=1, mode="custom", concurrency=16, download_connections=1)["concurrency"], 16)
        self.assertEqual(self.effective(memory=1024 * MIB, cpu=1, mode="custom", concurrency=16, download_connections=1)["concurrency"], 9)
        raised = self.effective(memory=16384 * MIB, cpu=8, mode="custom", transfer_concurrency=32, bucket_concurrency=32,
                                upload_concurrency=32, web_part_concurrency=16, web_file_concurrency=8, thumbnail_concurrency=32)
        self.assertEqual(self.parallel(raised), (32, 32, 32, 16))
        self.assertEqual((raised["web_file_concurrency"], raised["thumbnail_concurrency"]), (8, 32))

    def test_thumbnail_concurrency_defaults_and_small_machines(self):
        self.assertEqual(self.effective(memory=8192 * MIB, cpu=4)["thumbnail_concurrency"], 16)
        self.assertEqual(self.effective()["thumbnail_concurrency"], 16, "512 MiB 以上的低资源机器不收紧")
        self.assertEqual(self.effective(memory=256 * MIB)["thumbnail_concurrency"], 3, "内存很小时按低资源档收紧")


class LimiterTests(unittest.IsolatedAsyncioTestCase):
    async def test_limiter_caps_concurrency_and_accepts_new_limit(self):
        limiter, active, peak = Limiter(2), 0, 0

        async def job():
            nonlocal active, peak
            async with limiter.slot():
                active += 1
                peak = max(peak, active)
                await asyncio.sleep(0.02)
                active -= 1

        await asyncio.gather(*(job() for _ in range(6)))
        self.assertEqual(peak, 2)
        limiter.set_limit(4)
        peak = 0
        await asyncio.gather(*(job() for _ in range(8)))
        self.assertEqual(peak, 4)
        with self.assertRaises(ValueError):
            limiter.set_limit(0)

    async def test_rate_limiter_spaces_bytes_and_zero_is_unlimited(self):
        limiter = RateLimiter(0)
        started = time.monotonic()
        for _ in range(5):
            await limiter.consume(10 ** 9)
        self.assertLess(time.monotonic() - started, 0.05)
        limiter.set_rate(1000)
        started = time.monotonic()
        await asyncio.gather(limiter.consume(50), limiter.consume(50), limiter.consume(50))
        self.assertGreaterEqual(time.monotonic() - started, 0.09, "第三个调用要等前两个的 100 字节按 1000 B/s 发完")


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.app.accounts.create_user("alice@example.com", "alice password", quota_bytes=10_000_000)
        self.client = Client(self.app)
        self.app.resources.detected.update(cpu_cores=4, memory_bytes=8 * 1024 ** 3)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def test_legacy_read_defaults_upgrade_once(self):
        # 1.38 之前默认每账号 2 路读取：仍是旧默认值的配置升级为新默认值，管理员改过的值和之后再设的值不受影响。
        metadata, data_dir = self.app.metadata, self.app.resources.data_dir
        def stored(value):
            with metadata.transaction() as db:
                db.execute("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)", (ResourceSettings.KEY, json.dumps(value)))
                db.execute("DELETE FROM settings WHERE key=?", (ResourceSettings.READ_UPGRADE_KEY,))
        stored({"mode": "auto", "transfer_concurrency": 4, "bucket_concurrency": 2})
        upgraded = ResourceSettings(metadata, data_dir).config()
        self.assertEqual((upgraded["transfer_concurrency"], upgraded["bucket_concurrency"]), (8, 6))
        stored({"mode": "auto", "transfer_concurrency": 4, "bucket_concurrency": 3})
        kept = ResourceSettings(metadata, data_dir).config()
        self.assertEqual((kept["transfer_concurrency"], kept["bucket_concurrency"]), (4, 3))
        resources = ResourceSettings(metadata, data_dir)
        resources.update({"transfer_concurrency": 4, "bucket_concurrency": 2})
        again = ResourceSettings(metadata, data_dir).config()
        self.assertEqual((again["transfer_concurrency"], again["bucket_concurrency"]), (4, 2), "升级只做一次")

    def test_admin_settings_apply_immediately_and_web_reads_them(self):
        resources, engine = self.app.resources, self.app.objects.engine
        store = engine.store
        saved = resources.update({"mode": "auto", "upload_concurrency": 6, "upload_kib": 2048, "bot_interval_ms": 2500,
                                  "web_part_concurrency": 6, "web_file_concurrency": 3})["effective"]
        self.assertEqual((saved["upload_concurrency"], saved["upload_reduced"]), (6, False))
        self.assertEqual((engine.upload_slots.limit, engine.upload_rate.rate, store.bot_interval), (6, 2048 * 1024, 2.5))
        store._telegram = SimpleNamespace(pool=SimpleNamespace(min_interval=1.0))
        resources.update({"bot_interval_ms": 300})
        self.assertEqual(store._telegram.pool.min_interval, 0.3, "已建立的 Bot 池立即使用新间隔")
        store._telegram = None
        user = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        status, _, data = asyncio.run(self.client.request("GET", "/api/user/v1/upload-config", b"", user))
        self.assertEqual((status, json.loads(data)), (200, {"part_concurrency": 6, "file_concurrency": 6, "read_concurrency": 6, "cache_concurrency": 4, "diagnostics": True}))
        self.assertEqual(asyncio.run(self.client.request("GET", "/api/user/v1/upload-config", b"", {}))[0], 401)
        low = resources.update({"mode": "low"})["effective"]
        # 低资源档在内存充足时最多 8 路，管理员设的 6 路不再被收紧。
        self.assertEqual((low["upload_concurrency"], low["web_part_concurrency"], low["upload_reduced"]), (6, 6, False))
        # 自定义模式不按低资源档收紧，只按检测到的内存留余量（自动模式在 1 GB 以下会选低资源档）。
        resources.update({"mode": "custom"})
        resources.detected.update(memory_bytes=512 * 1024 ** 2)
        self.assertEqual(resources.effective()["upload_concurrency"], 5, "每个分片约 32 MB，最多占内存的三分之一")
        for bad in ({"upload_concurrency": 0}, {"upload_kib": -1}, {"bot_interval_ms": 10001}, {"web_part_concurrency": 17},
                    {"web_file_concurrency": 9}, {"upload_kib": 1.5}):
            with self.assertRaises(ValueError):
                resources.update(bad)


# ---- 文本编辑保存：网页上传带 If-Match 时只覆盖打开的那个版本，文件已在别处改动则 409，不写入 ----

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
