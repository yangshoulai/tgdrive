"""下载预读流水线：顺序正确、并行度受限、中断时取消预读。"""
import asyncio
import os
import tempfile
import unittest
from pathlib import Path

from tgdrive.blobengine import BlobEngine
from tgdrive.blobstore import LocalDiskBlobStore
from tgdrive.keystore import KeyStore
from tgdrive.metadata import Metadata
from tgdrive.thumbnail_cache import ThumbnailCacheMiss
from tgdrive.work import TransferSlots, WorkBusyError, background_limit


class SlowStore(LocalDiskBlobStore):
    """每次读取都有固定延迟，并记录同时进行的读取数。"""

    def __init__(self, root, delay: float) -> None:
        super().__init__(root)
        self.delay, self.active, self.peak, self.calls = delay, 0, 0, 0

    async def get(self, ref, start=None, end=None):
        self.calls += 1
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            await asyncio.sleep(self.delay)
            return await super().get(ref, start, end)
        finally:
            self.active -= 1


class DownloadPipelineTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.metadata = Metadata(root / "meta.db")
        keys = KeyStore(self.metadata)
        keys.initialize("pass")
        self.store = SlowStore(root / "blobs", 0.02)
        self.engine = BlobEngine(self.metadata, self.store, keys.require_kek(), chunk_size=256, frame_size=16)
        self.data = os.urandom(256 * 6 + 37)
        blob = self.engine.begin_blob()
        await self.engine.put_part(blob, 1, self.data)
        self.engine.finalize(blob, [1])
        self.blob = blob

    async def asyncTearDown(self):
        self.metadata.close()
        self.temp.cleanup()

    async def test_ranges_are_ordered_and_correct_with_read_ahead(self):
        for start, end in ((0, None), (5, 1000), (255, 257), (256 * 3, None), (len(self.data) - 1, None)):
            got = b"".join([piece async for piece in self.engine.stream(self.blob, start, end, window=64)])
            self.assertEqual(got, self.data[start:end], (start, end))

    async def test_read_ahead_overlaps_requests_but_is_bounded(self):
        self.engine.read_ahead = 2
        [piece async for piece in self.engine.stream(self.blob, window=64)]
        self.assertGreater(self.store.peak, 1)
        self.assertLessEqual(self.store.peak, 3)

    async def test_no_read_ahead_is_sequential(self):
        self.engine.read_ahead = 0
        [piece async for piece in self.engine.stream(self.blob, window=64)]
        self.assertEqual(self.store.peak, 1)

    async def test_remote_long_read_starts_small_and_short_range_stays_single(self):
        self.store.read_window = lambda ref: 128
        self.engine.read_ahead = 0
        stream = self.engine.stream(self.blob, window=64)
        try:
            self.assertEqual(await anext(stream), self.data[:64])
            self.assertEqual(await anext(stream), self.data[64:192])
        finally:
            await stream.aclose()
        calls = self.store.calls
        pieces = [piece async for piece in self.engine.stream(self.blob, 5, 105, window=64)]
        self.assertEqual(pieces, [self.data[5:105]])
        self.assertEqual(self.store.calls - calls, 1)

    async def test_aborted_remote_read_does_not_prefetch_large_windows(self):
        # 浏览器播放视频时会连发开放式 Range 并很快中断：只读了首段就中断的请求不应触发预读。
        self.store.read_window = lambda ref: 1024
        self.engine.read_ahead = 2
        stream = self.engine.stream(self.blob, window=16)
        self.assertEqual(await anext(stream), self.data[:16])
        await stream.aclose()
        self.assertEqual(self.store.calls, 1)
        # 持续读取时窗口按 4 倍放大、预读逐步加深，最终结果不变。
        calls = self.store.calls
        self.assertEqual(b"".join([piece async for piece in self.engine.stream(self.blob, window=16)]), self.data)
        self.assertGreater(self.store.peak, 1)
        self.assertLess(self.store.calls - calls, len(self.data) // 16)

    def test_telegram_transport_stops_reading_when_cancelled(self):
        import io
        import threading
        from tgdrive.telegram.client import PooledTransport
        transport = PooledTransport()
        cancel = threading.Event()
        class Response(io.BytesIO):
            def read(self, size=-1):
                cancel.set()   # 读到第一段后调用方取消
                return super().read(size)
        self.assertIsNone(transport._read_body(Response(b"x" * (PooledTransport.READ_PIECE * 4)), cancel))
        self.assertEqual(transport._read_body(io.BytesIO(b"abc"), threading.Event()), b"abc")

    async def test_global_and_bucket_limits_survive_cancellation(self):
        slots = TransferSlots(total=2, per_bucket=1, wait_seconds=0.03)
        async with slots.slot(1):
            async with slots.slot(2):
                with self.assertRaises(WorkBusyError):
                    async with slots.slot(3):
                        self.fail("超过全局上限")
                with self.assertRaises(WorkBusyError):
                    async with slots.slot(1):
                        self.fail("超过账号上限")
                async def waiting():
                    async with slots.slot(1):
                        pass
                pending = asyncio.create_task(waiting())
                await asyncio.sleep(0)
                pending.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await pending
        self.assertEqual(slots._buckets, {})
        async with slots.slot(1):
            pass

    async def test_background_reads_leave_a_slot_for_playback(self):
        # 本机缓存（后台读取）最多占「名额 - 1」路，播放和预览总能拿到剩下的一路；只有一路时不限制后台。
        slots = TransferSlots(total=3, per_bucket=3, wait_seconds=0.03)
        async with slots.slot(1, background=True), slots.slot(1, background=True):
            with self.assertRaises(WorkBusyError):
                async with slots.slot(1, background=True):
                    self.fail("后台读取占用了为播放保留的名额")
            async with slots.slot(1):
                pass
        single = TransferSlots(total=1, per_bucket=1, wait_seconds=0.03)
        async with single.slot(1, background=True):
            pass

    async def test_background_reads_keep_a_third_for_foreground_and_yield_to_waiters(self):
        # 本机缓存最多用三分之二（至少给前台留一路）；有前台读取在排队时，空出的名额先给前台，后台不能插队。
        self.assertEqual([background_limit(value) for value in (1, 2, 3, 6, 12, 16)], [1, 1, 2, 4, 8, 11])
        slots = TransferSlots(total=6, per_bucket=6, wait_seconds=0.2)
        holders = [slots.slot(1, background=True) for _ in range(4)]
        for holder in holders:
            await holder.__aenter__()
        foreground = [slots.slot(1) for _ in range(3)]
        await foreground[0].__aenter__(); await foreground[1].__aenter__()
        order = []
        async def take(background: bool):
            async with slots.slot(1, background=background):
                order.append("background" if background else "foreground")
                await asyncio.sleep(0.01)
        waiting_background = asyncio.create_task(take(True))
        await asyncio.sleep(0.01)
        waiting_foreground = asyncio.create_task(take(False))
        await asyncio.sleep(0.01)
        await holders[0].__aexit__(None, None, None)
        await waiting_foreground
        self.assertEqual(order, ["foreground"])
        for holder in holders[1:]:
            await holder.__aexit__(None, None, None)
        await waiting_background
        self.assertEqual(order, ["foreground", "background"])
        await foreground[0].__aexit__(None, None, None); await foreground[1].__aexit__(None, None, None)
        self.assertEqual(slots._buckets, {})

    async def test_uploads_do_not_take_read_slots(self):
        # 大批网页上传只受上传名额约束：读取名额被播放占满时上传照常写入，上传也不会把读取名额占满。
        self.engine.transfers = TransferSlots(total=1, per_bucket=1, wait_seconds=0.05)
        async with self.engine.transfers.slot(1):
            blob = self.engine.begin_blob()
            await self.engine.put_part(blob, 1, b"x" * 300, bucket_id=1)
            self.engine.finalize(blob, [1])
        self.engine.upload_requests.set_limit(1)
        self.engine.transfers = TransferSlots(total=1, per_bucket=1, wait_seconds=0.05)
        async with self.engine.upload_requests.slot():
            with self.assertRaises(WorkBusyError):
                await self.engine.put_part(self.engine.begin_blob(), 1, b"y", bucket_id=1)

    async def test_background_reads_do_not_fill_the_cover_staging_cache(self):
        class Staging:
            def __init__(self): self.puts = 0
            def get(self, *args): raise ThumbnailCacheMiss("miss")
            def put(self, *args): self.puts += 1
        staging = Staging()
        self.engine.thumbnail_cache = staging
        self.assertEqual(b"".join([piece async for piece in self.engine.stream(self.blob, window=64, background=True)]), self.data)
        self.assertEqual(staging.puts, 0, "本机缓存的整文件读取不写入封面暂存区")
        self.assertEqual(b"".join([piece async for piece in self.engine.stream(self.blob, window=64)]), self.data)
        self.assertGreater(staging.puts, 0, "播放与预览仍写入，供后台生成封面复用")

    async def test_background_reads_skip_the_small_window_ramp(self):
        class WindowStore(SlowStore):
            def read_window(self, ref):
                return 64 * 1024
        root = Path(self.temp.name)
        store = WindowStore(root / "window-blobs", 0)
        engine = BlobEngine(self.metadata, store, self.engine.kek, chunk_size=128 * 1024, frame_size=4096)
        data = os.urandom(300 * 1024)
        blob = engine.begin_blob()
        await engine.put_part(blob, 1, data)
        engine.finalize(blob, [1])
        sizes = []
        original = store.get
        async def recording(ref, start=None, end=None):
            sizes.append((end or 0) - (start or 0))
            return await original(ref, start, end)
        store.get = recording
        # 前台（播放）从小窗口起步、逐步放大；后台整段读取（本机缓存）从 1 MiB 起步（这里后端窗口更小，直接用后端窗口）。
        self.assertEqual(b"".join([piece async for piece in engine.stream(blob, window=1024)]), data)
        foreground = sizes[:]
        sizes.clear()
        self.assertEqual(b"".join([piece async for piece in engine.stream(blob, window=1024, background=True)]), data)
        self.assertLess(foreground[0], 8 * 1024)
        self.assertGreaterEqual(sizes[0], 64 * 1024)
        self.assertLess(len(sizes), len(foreground))

    async def test_closing_stream_cancels_pending_reads(self):
        stream = self.engine.stream(self.blob, window=64)
        await anext(stream)
        await stream.aclose()
        await asyncio.sleep(0.1)
        self.assertEqual(self.store.active, 0)
        self.assertEqual(self.engine.transfers._buckets, {})
        self.assertLess(self.store.calls, len(self.data) // 64)


if __name__ == "__main__":
    unittest.main()
