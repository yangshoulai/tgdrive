"""加密分片 Blob 引擎：写入 part、定稿、范围读取和 scrub。"""

from __future__ import annotations

import asyncio
import hashlib
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from collections.abc import AsyncIterator, Iterable
from dataclasses import dataclass
from contextlib import aclosing

from .blobstore import BlobStore
from . import exif
from .sniff import HEAD_BYTES, sniff
from .crypto import (
    FORMAT_VERSION,
    FileKey,
    cipher_range,
    decrypt_range,
    encrypt_chunk,
    new_dek,
    open_sealed,
    seal,
    thumbnail_key,
    unwrap_dek,
    wrap_dek,
)
from .errors import IntegrityError, InvalidStateError, NotFoundError, StorageAccessError, TgDriveError
from .fingerprint import BLOCK_SIZE, BlockHasher
from .keystore import KeyStore
from .metadata import BlobRecord, ChunkRecord, Metadata
from .telegram.client import TelegramError, TelegramRateLimitError, TelegramTransientError
from .work import Limiter, RateLimiter, TransferSlots, WorkBusyError

# 后台读取（本机缓存整文件）的解密与磁盘读写用独立的小线程池：几路缓存同时满速下载时，
# 不能占满默认线程池（小机器上只有「CPU 核数 + 4」个线程），让封面、播放与页面请求里的 to_thread 排队。
_BACKGROUND_THREADS = ThreadPoolExecutor(max_workers=4, thread_name_prefix="tgdrive-background-read")


async def _in_background_thread(function, /, *args):
    return await asyncio.get_running_loop().run_in_executor(_BACKGROUND_THREADS, partial(function, *args))

# 小对象读取通道：并发数、单个对象上限与排队等待时间。
# 缩略图大图的独立读取通道默认并发；实际值由「下载与资源」的 thumbnail_concurrency 设置（app.apply_resources）。
SMALL_READ_CONCURRENCY = 16
# 系统小对象（封面大图、歌词与字幕资源）上限，须不小于 media.records.TEXT_LIMIT。
SMALL_READ_LIMIT = 2 * 1024 * 1024
SMALL_READ_WAIT = 60
# 主副本读取失败时改读第二份副本的错误；系统锁定（NotReadyError）等不在内。
READ_FAILURES = (NotFoundError, IntegrityError, StorageAccessError, TelegramError, OSError)
# 整个通道暂时读不了的错误：一段时间内先读副本，不必每个窗口都等主副本重试完。
CHANNEL_FAILURES = (StorageAccessError, TelegramRateLimitError, TelegramTransientError, OSError)
CHANNEL_RETRY_SECONDS = 60


@dataclass(frozen=True)
class PartResult:
    blob_uuid: str
    part_no: int
    size: int
    md5: str
    chunks: int
    # 本分段按 fingerprint_block 切块后各块 SHA-256 的拼接，用于计算内容指纹（见 fingerprint.py）。
    leaves: bytes = b""


class BlobEngine:
    def __init__(self, metadata: Metadata, store: BlobStore, kek: bytes | None = None,
                 *, keystore: KeyStore | None = None,
                 chunk_size: int = 16 * 1024 * 1024, frame_size: int = 64 * 1024,
                 transfer_concurrency: int = 8, bucket_concurrency: int = 6) -> None:
        if chunk_size <= 0 or frame_size <= 0:
            raise ValueError("chunk_size and frame_size must be positive")
        self.metadata, self.store, self.kek = metadata, store, kek
        if kek is None and keystore is None:
            raise ValueError("either kek or keystore is required")
        self.keystore = keystore
        self.chunk_size, self.frame_size = chunk_size, frame_size
        # 同一个分段内并行写入后端的分片数；内存上限约为 (并发数 + 1) × chunk_size。
        self.upload_concurrency = 3
        # 下载时提前取回并解密的窗口数；内存上限约为 (预读数 + 1) × 读取窗口。
        self.read_ahead = 2
        self.fingerprint_block = BLOCK_SIZE
        self.transfers = TransferSlots(transfer_concurrency, bucket_concurrency)
        # 缩略图大图等小对象的独立读取通道：网格视图会一次请求几十张，不能和下载、预览争抢传输名额。
        self.small_reads = Limiter(SMALL_READ_CONCURRENCY)
        # 全局写入存储（Telegram 发送）的分片数与平均速率，由「下载与资源」配置随时调整。
        # 每个在途分片约占明文加密文两份内存（约 32 MB）。
        self.upload_slots = Limiter(4)
        # 正在接收请求体的上传（网页、/api/v1、S3）：不占文件读取名额，只按写入名额的两倍放行，
        # 让一个分片写入存储时下一个可以先收数据；否则大批上传会占满读取名额，播放与预览排队。
        self.upload_requests = Limiter(8)
        self.upload_rate = RateLimiter(0)
        # 双频道副本（replicas.py）：暂时读不了的通道 → 恢复尝试时间；读取时发现主副本有问题的分片，由后台核对修复。
        self._unreadable: dict[str, float] = {}
        self.suspects: dict[tuple[str, int, int], None] = {}

    def _kek(self) -> bytes:
        if self.keystore is not None:
            return self.keystore.require_kek()
        assert self.kek is not None
        return self.kek

    def begin_blob(self) -> str:
        blob_uuid = str(uuid.uuid4())
        record = BlobRecord(blob_uuid, None, self.chunk_size, self.frame_size,
                            wrap_dek(self._kek(), new_dek(), blob_uuid), "uploading", 0)
        self.metadata.create_blob(record, time.time())
        return blob_uuid

    @staticmethod
    def _blob_key(blob_uuid: str) -> bytes:
        """按 v2.0 约定将 UUID 以 16 字节形式用于 HKDF info。"""
        try:
            return uuid.UUID(blob_uuid).bytes
        except ValueError:
            return blob_uuid.encode("ascii")

    def _thumbnail_key(self, blob_uuid: str) -> bytes:
        record = self.metadata.get_blob(blob_uuid)
        return thumbnail_key(unwrap_dek(self._kek(), record.wrapped_dek, blob_uuid), self._blob_key(blob_uuid))

    def seal_thumbnail(self, blob_uuid: str, variant: str, data: bytes) -> bytes:
        """缩略图用该 Blob 的 DEK 派生密钥加密，附加数据绑定规格，不能挪作其他规格或其他文件使用。"""
        return seal(self._thumbnail_key(blob_uuid), data, f"thumbnail:{variant}")

    def open_thumbnail(self, blob_uuid: str, variant: str, sealed: bytes) -> bytes:
        return open_sealed(self._thumbnail_key(blob_uuid), sealed, f"thumbnail:{variant}")

    async def put_part(self, blob_uuid: str, part_no: int, body: AsyncIterator[bytes] | Iterable[bytes] | bytes,
                       *, bucket_id: int | None = None, small: bool = False, buffered: bool = False) -> PartResult:
        if small:
            # 缩略图、歌词字幕等系统小对象（≤2 MiB，已在内存中）：只受上传名额与限速约束，不占文件传输名额，
            # 否则每张图片的三种缩略图会挤掉同一存储桶的离线下载与上传，让它们等待超时。
            if not isinstance(body, bytes) or len(body) > SMALL_READ_LIMIT:
                raise ValueError("系统小对象最多 2 MB")
            return await self._put_part(blob_uuid, part_no, body)
        if buffered:
            # 离线下载分段和有独立并发限制的解压写入只受上传名额与限速约束。
            # 否则多个任务同时写入会占满同一存储桶的名额，本机缓存、预览与播放排队超时（503 或反向代理 524）。
            return await self._put_part(blob_uuid, part_no, body)
        # 在读取请求体前取得名额，让 ASGI 的背压限制尚未获准的上传。
        # 排队最多 30 秒（与读取名额相同）后答复 503，客户端按暂时繁忙重试，不在反向代理的首字节超时后才失败。
        slot = self.upload_requests.slot()
        try:
            async with asyncio.timeout(self.transfers.wait_seconds):
                await slot.__aenter__()
        except TimeoutError as exc:
            raise WorkBusyError("上传繁忙，请稍后重试") from exc
        try:
            return await self._put_part(blob_uuid, part_no, body)
        finally:
            await slot.__aexit__(None, None, None)

    async def _put_part(self, blob_uuid: str, part_no: int, body: AsyncIterator[bytes] | Iterable[bytes] | bytes) -> PartResult:
        if part_no < 1 or part_no > 10000:
            raise ValueError("part_no must be between 1 and 10000")
        record = self.metadata.get_blob(blob_uuid)
        if record.status != "uploading":
            raise InvalidStateError("cannot upload a part after finalize")
        dek = unwrap_dek(self._kek(), record.wrapped_dek, blob_uuid)
        fk = FileKey(dek, self._blob_key(blob_uuid), record.frame_size)
        md5 = hashlib.md5()
        blocks = BlockHasher(self.fingerprint_block)
        pending: list[ChunkRecord] = []
        total = 0
        # 每个分片直接写进一块固定大小的缓冲区（未写到的部分不占物理内存），写满后整块交给加密，不再拼接。
        # 不要用 bytearray 追加后 del 头部：CPython 会让其底层分配不断增长，上传 400 MB 时常驻内存可涨到 1 GB 以上。
        buffer: bytearray | None = None
        buffered = 0

        async def consume() -> AsyncIterator[bytes]:
            if isinstance(body, bytes):
                yield body
            elif hasattr(body, "__aiter__"):
                async for item in body:  # type: ignore[union-attr]
                    yield item
            else:
                for item in body:  # type: ignore[union-attr]
                    yield item

        # 最多同时写入 upload_concurrency 个分片（多个 Bot 时并行上传），按顺序收集结果。
        inflight: list[asyncio.Task[ChunkRecord]] = []
        started = 0

        head: bytes | None = None
        taken: float | None = None

        async def launch(plain: memoryview) -> None:
            nonlocal started, total, head, taken
            if part_no == 1 and started == 0:
                # 第 1 段的开头：按内容判断类型（sniff.py）并读照片的拍摄时间（exif.py），分段全部写完后与分段一起登记。
                head, taken = bytes(plain[:HEAD_BYTES]), exif.taken_at(plain)
            md5.update(plain)
            blocks.update(plain)
            total += len(plain)
            inflight.append(asyncio.ensure_future(self._store_chunk(fk, blob_uuid, part_no, started, plain)))
            del plain  # 下面可能要等前一个分片写完；明文只由写入任务持有，加密后立即释放。
            started += 1
            if len(inflight) >= self.upload_concurrency:
                pending.append(await asyncio.shield(inflight[0]))
                inflight.pop(0)

        try:
            async for item in consume():
                if not isinstance(item, (bytes, bytearray, memoryview)):
                    raise TypeError("body must yield bytes")
                if not item:
                    continue
                view = memoryview(item)
                while len(view):
                    if buffer is None:
                        buffer = bytearray(record.chunk_size)
                    take = min(len(view), record.chunk_size - buffered)
                    buffer[buffered:buffered + take] = view[:take]
                    buffered += take
                    view = view[take:]
                    if buffered == record.chunk_size:
                        full, buffer, buffered = memoryview(buffer), None, 0
                        launching = launch(full)
                        del full
                        await launching
            if buffered or started == 0:
                launching, buffer = launch(memoryview(buffer or b"")[:buffered]), None
                await launching
            while inflight:
                pending.append(await asyncio.shield(inflight[0]))
                inflight.pop(0)
            self.metadata.replace_part(blob_uuid, part_no, pending, None, time.time())
            if head is not None:
                self.metadata.set_sniffed(blob_uuid, sniff(head), taken)
        except BaseException:
            # 不取消仍在进行的写入：被取消的写入可能已把数据存进后端却丢失引用，无法回收。
            # 等它们（最多 upload_concurrency 个）结束，再把全部引用交给 GC。
            finished = await asyncio.gather(*inflight, return_exceptions=True)
            pending.extend(item for item in finished if isinstance(item, ChunkRecord))
            # 分段只在全部写完后登记；中途失败时已写入后端的分片交给 GC 回收，否则会永久遗留在频道里。
            self.metadata.enqueue_refs([chunk.blob_ref for chunk in pending], time.time())
            raise
        return PartResult(blob_uuid, part_no, total, md5.hexdigest(), len(pending), blocks.finish())

    async def _store_chunk(self, fk: FileKey, blob_uuid: str, part_no: int, sub_idx: int, plain: memoryview) -> ChunkRecord:
        # 16 MB 的 AES-GCM 加密放到线程里，避免阻塞事件循环（cryptography 会释放 GIL）。
        async with self.upload_slots.slot():
            encrypted, salt = await asyncio.to_thread(encrypt_chunk, fk, plain)
            size = len(plain)
            del plain  # 写入后端（Telegram 可能要几秒）期间只保留密文。
            await self.upload_rate.consume(len(encrypted))
            ref = await self.store.put(f"{blob_uuid}:{part_no}:{sub_idx}", encrypted)
        return ChunkRecord(blob_uuid, part_no, sub_idx, None, size, len(encrypted), salt,
                           hashlib.sha256(encrypted).hexdigest(), ref)

    def finalize(self, blob_uuid: str, part_order: list[int]) -> int:
        if not part_order or len(set(part_order)) != len(part_order):
            raise ValueError("part_order must contain each part exactly once")
        return self.metadata.finalize_blob(blob_uuid, part_order)

    async def stream(self, blob_uuid: str, start: int = 0, end: int | None = None,
                     *, window: int = 1024 * 1024, bucket_id: int | None = None,
                     background: bool = False) -> AsyncIterator[bytes]:
        async with self.transfers.slot(bucket_id, background=background):
            async with aclosing(self._stream(blob_uuid, start, end, window=window, background=background)) as source:
                async for piece in source:
                    yield piece

    async def _stream(self, blob_uuid: str, start: int = 0, end: int | None = None,
                      *, window: int = 1024 * 1024, background: bool = False) -> AsyncIterator[bytes]:
        record = self.metadata.get_blob(blob_uuid)
        if record.status != "complete" or record.size is None:
            raise InvalidStateError("blob is not complete")
        if start < 0 or start > record.size:
            raise ValueError("invalid start")
        stop = record.size if end is None else min(end, record.size)
        if stop < start:
            raise ValueError("invalid end")
        if start == stop:
            return
        chunks = self.metadata.list_chunks(blob_uuid)
        dek = unwrap_dek(self._kek(), record.wrapped_dek, blob_uuid)
        fk = FileKey(dek, self._blob_key(blob_uuid), record.frame_size)
        # 远端后端（Telegram）每次请求的开销大，允许它要求更大的读取窗口。
        window_for = getattr(self.store, "read_window", None)
        def windows():
            # 远端长读取从小窗口起步、每次放大 4 倍直到后端窗口：浏览器播放视频时会连发多个开放式 Range
            # 并很快中断其中大部分，起步小可以让被中断的请求只浪费几百 KB，而不是整整一个后端窗口。
            ramp = None
            for chunk in chunks:
                if chunk.offset is None:
                    raise IntegrityError("complete blob has unassigned chunk offset")
                chunk_window = max(window, window_for(chunk.blob_ref)) if callable(window_for) else window
                chunk_end = chunk.offset + chunk.plain_size
                if chunk_end <= start or chunk.offset >= stop:
                    continue
                position = max(start, chunk.offset) - chunk.offset
                hi_exclusive = min(stop, chunk_end) - chunk.offset
                while position < hi_exclusive:
                    # 短 Range 和本地读取仍按原窗口一次取齐。
                    if ramp is None:
                        # 后台整段读取（本机缓存）不会被中途放弃，从 1 MiB 起步（1 → 4 → 8 MiB）：
                        # 直接取整个 8 MiB 窗口时，存储读得慢就要等很久才有第一个字节，浏览器会判为没有响应、反向代理按首字节超时断开。
                        ramp = (min(window, 256 * 1024) if chunk_window > window and stop - start > chunk_window and not background
                                else min(chunk_window, 1024 * 1024) if background else chunk_window)
                    width = min(ramp, chunk_window)
                    ramp = min(ramp * 4, 1 << 40)
                    local_end = min(hi_exclusive, position + max(width, record.frame_size))
                    yield chunk, position, local_end
                    position = local_end

        run = _in_background_thread if background else asyncio.to_thread

        async def fetch(chunk: ChunkRecord, lo: int, hi_exclusive: int) -> bytes:
            cipher_start, cipher_end, _, _ = cipher_range(record.frame_size, chunk.plain_size, lo, hi_exclusive - 1)

            async def read(ref: str) -> bytes:
                encrypted = await self.store.get(ref, cipher_start, cipher_end)
                return await run(decrypt_range, fk, chunk.salt, chunk.plain_size, encrypted, lo, hi_exclusive - 1)
            return await self._read_either(chunk, read)

        # 流水线：消费者处理当前窗口时，后面最多 read_ahead 个窗口已在并行取回与解密，
        # 把远端后端每次请求的往返延迟隐藏起来。结果仍按顺序返回。
        # 预读深度随已交付的窗口数逐步增加：刚开始就被中断的请求（浏览器探测、拖动进度条）不会触发大量预读。
        pending: deque[asyncio.Task[bytes]] = deque()
        source = windows()
        delivered = 0
        try:
            exhausted = False
            while True:
                while not exhausted and len(pending) <= min(self.read_ahead, 2 * delivered):
                    item = next(source, None)
                    if item is None:
                        exhausted = True
                    else:
                        pending.append(asyncio.ensure_future(fetch(*item)))
                if not pending:
                    return
                yield await pending.popleft()
                delivered += 1
        finally:
            # 客户端中断或某个窗口失败：取消尚未使用的预读，并等待它们结束以免遗留未处理的异常。
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

    def _location(self, ref: str) -> str | None:
        location = getattr(self.store, "location", None)
        return location(ref) if callable(location) else None

    async def _read_either(self, chunk: ChunkRecord, read) -> bytes:
        """先读主副本，读不到时读另一个频道里的副本；两份都读不到时报告主副本的错误。"""
        location = self._location(chunk.blob_ref)
        if location is not None and self._unreadable.get(location, 0) > time.monotonic():
            replica = self.metadata.replica_ref(chunk)
            if replica is not None:
                try:
                    return await read(replica)
                except READ_FAILURES:
                    pass  # 副本也读不到：照常再试主副本。
        try:
            return await read(chunk.blob_ref)
        except READ_FAILURES as exc:
            replica = self.metadata.replica_ref(chunk)
            if replica is None:
                raise
            try:
                data = await read(replica)
            except READ_FAILURES:
                raise exc
            if isinstance(exc, CHANNEL_FAILURES):
                if location is not None:
                    self._unreadable[location] = time.monotonic() + CHANNEL_RETRY_SECONDS
            elif len(self.suspects) < 1000:
                self.suspects[(chunk.blob_uuid, chunk.part_no, chunk.sub_idx)] = None
            return data

    async def read_cipher(self, chunk: ChunkRecord, ref: str) -> bytes:
        """读取一份完整密文并核对长度、格式版本与摘要；不符时抛 IntegrityError。"""
        encrypted = await self.store.get(ref)
        digest = await asyncio.to_thread(lambda: hashlib.sha256(encrypted).hexdigest())
        if len(encrypted) != chunk.cipher_size or not encrypted or encrypted[0] != FORMAT_VERSION or digest != chunk.cipher_sha256:
            raise IntegrityError("ciphertext checksum mismatch")
        return encrypted

    async def repair_chunk(self, chunk: ChunkRecord, *, old_ref: str | None = None) -> bool:
        """主副本已确认读不出来：完整校验副本后让它顶替，没有可用副本时返回 False。"""
        replica = self.metadata.replica_ref(chunk)
        if replica is None:
            return False
        try:
            await self.read_cipher(chunk, replica)
        except (NotFoundError, IntegrityError, StorageAccessError):
            return False
        return self.metadata.promote_replica(chunk, replica, time.time(), old_ref=old_ref)

    async def repair(self, blob_uuid: str, bad: list[tuple[int, int]]) -> list[tuple[int, int]]:
        """用副本修复巡检发现的坏分片，返回仍然读不出来的分片。"""
        chunks = {(chunk.part_no, chunk.sub_idx): chunk for chunk in self.metadata.list_chunks(blob_uuid)}
        return [key for key in bad if key in chunks and not await self.repair_chunk(chunks[key])]

    async def _check_replica(self, chunk: ChunkRecord) -> None:
        """巡检同时核对副本：坏掉的副本移除后由后台重新补一份，不算文件损坏。"""
        replica = self.metadata.replica_ref(chunk)
        if replica is None:
            return
        try:
            await self.read_cipher(chunk, replica)
        except (NotFoundError, IntegrityError):
            self.metadata.drop_replica(chunk, replica, time.time())
        except TgDriveError:
            pass  # 副本所在的通道暂时拒绝访问：主副本完好，不中断巡检。

    async def read_small(self, blob_uuid: str, limit: int = SMALL_READ_LIMIT) -> bytes:
        """读取一个小对象（缩略图大图），不占传输名额；等待过久时返回 WorkBusyError，浏览器稍后重试。"""
        record = self.metadata.get_blob(blob_uuid)
        if record.size is not None and record.size > limit:
            raise ValueError("对象过大，无法按小对象读取")
        slot = self.small_reads.slot()
        try:
            async with asyncio.timeout(SMALL_READ_WAIT):
                await slot.__aenter__()
        except TimeoutError as exc:
            raise WorkBusyError("传输繁忙，请稍后重试") from exc
        try:
            parts = [part async for part in self._stream(blob_uuid)]
        finally:
            await slot.__aexit__(None, None, None)
        return b"".join(parts)

    async def read(self, blob_uuid: str, start: int = 0, end: int | None = None) -> bytes:
        parts = [part async for part in self.stream(blob_uuid, start, end)]
        return b"".join(parts)

    async def scrub(self, blob_uuid: str, *, deep: bool = False) -> list[tuple[int, int]]:
        async with self.transfers.slot(None):
            return await self._scrub(blob_uuid, deep=deep)

    async def _scrub(self, blob_uuid: str, *, deep: bool = False) -> list[tuple[int, int]]:
        record = self.metadata.get_blob(blob_uuid)
        bad: list[tuple[int, int]] = []
        dek = unwrap_dek(self._kek(), record.wrapped_dek, blob_uuid)
        fk = FileKey(dek, self._blob_key(blob_uuid), record.frame_size)
        for chunk in self.metadata.list_chunks(blob_uuid):
            try:
                encrypted = await self.read_cipher(chunk, chunk.blob_ref)
                if deep and record.size is not None:
                    # 只要完整解密一次即可验证全部帧；结果不必留在内存中。
                    if chunk.plain_size:
                        start, end, _, _ = cipher_range(record.frame_size, chunk.plain_size, 0, chunk.plain_size - 1)
                        await asyncio.to_thread(decrypt_range, fk, chunk.salt, chunk.plain_size, encrypted[start:end], 0, chunk.plain_size - 1)
            except (IntegrityError, NotFoundError):
                bad.append((chunk.part_no, chunk.sub_idx))
                continue
            del encrypted
            await self._check_replica(chunk)
        return bad

    async def delete(self, blob_uuid: str) -> None:
        self.metadata.delete_blob(blob_uuid, time.time())
