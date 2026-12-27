"""照片的拍摄时间：写入文件时已读 EXIF（exif.py）；旧版本保存的照片没有记录、记的是换算过时区的时间，或是当时不支持的 HEIC，
在整理照片等需要拍摄时间的地方按需补读一次并记下。每张只读开头 64 KiB（HEIC 的 EXIF 在后面时再读那一段），不扫描全库。"""

from __future__ import annotations

import asyncio
import re
import time
from datetime import datetime, timezone

from . import exif

# 这些格式没有 EXIF 拍摄时间或不解析，不必回源读取。
_SKIP = ("image/png", "image/gif", "image/webp", "image/bmp", "image/svg", "image/avif", "image/x-icon")
_NAME = re.compile(r"(?<!\d)((?:19[89]|20[0-4])\d)([-_.]?)(0[1-9]|1[0-2])\2(0[1-9]|[12]\d|3[01])"
                   r"(?:[-_ T]{0,2}([01]\d|2[0-3])([-_.:]?)([0-5]\d)\6([0-5]\d)(?!\d)|(?!\d))")
_EXPORT = re.compile(r"mmexport(1\d{12})(?!\d)")  # 微信导出：毫秒时间戳


def from_name(name: str, zone=None) -> datetime | None:
    """手机、相机与聊天软件写在文件名里的日期，如 IMG_20240506_083000.jpg、VID-20240506-WA0001.mp4、mmexport1714955400000.jpg。"""
    if match := _EXPORT.search(name):
        return datetime.fromtimestamp(int(match[1]) / 1000, zone).replace(tzinfo=None)
    for match in _NAME.finditer(name):
        try:
            return datetime(int(match[1]), int(match[3]), int(match[4]), int(match[5] or 0), int(match[7] or 0), int(match[8] or 0))
        except ValueError:
            continue
    return None


async def _read(engine, blob: str, bucket_id: int, start: int, end: int) -> bytes:
    return b"".join([piece async for piece in engine.stream(blob, start, end, window=max(64 * 1024, end - start), bucket_id=bucket_id, background=True)])


async def taken(objects, bucket_id: int, items: list[tuple[str, str]], *, authorize=None, parallel: int = 6,
                seconds: float = 90) -> tuple[dict[str, datetime], set[str]]:
    """items 为（blob 编号，类型），返回（编号 → 拍摄地的墙上时间，这次没能读到的编号）。超过 seconds 后不再开始新的读取，下次接着补。"""
    metadata, engine = objects.metadata, objects.engine
    types = dict(items)

    def known():
        rows = {}
        blobs = list(types)
        for start in range(0, len(blobs), 500):
            part = blobs[start:start + 500]
            for row in metadata.db.execute(f"SELECT uuid,size,taken_at,taken_checked FROM blobs WHERE uuid IN ({','.join('?' * len(part))})", part):
                rows[row["uuid"]] = (row["size"] or 0, row["taken_at"], row["taken_checked"])
        return rows

    found = await metadata.run_in_thread(known)
    result = {blob: value[1] for blob, value in found.items() if value[2]}
    todo = [blob for blob, value in found.items() if not value[2] and types[blob].startswith("image/") and not types[blob].startswith(_SKIP)]
    failed, deadline, gate = set(), time.monotonic() + seconds, asyncio.Semaphore(parallel)

    async def one(blob: str) -> None:
        async with gate:
            if time.monotonic() > deadline:
                failed.add(blob)
                return
            if authorize is not None:
                authorize()
            size = found[blob][0]
            try:
                head = await _read(engine, blob, bucket_id, 0, min(size, exif.HEAD_BYTES))
                span = exif.heif_range(head)
                value = exif.heif_taken(await _read(engine, blob, bucket_id, span[0], min(size, sum(span)))) if span and span[0] < size else exif.taken_at(head)
            except (PermissionError, asyncio.CancelledError):
                raise
            except Exception:  # 存储暂时不可用等：这次当作未知，不记下结果，下次再读。
                failed.add(blob)
                return

        def save():
            with metadata.transaction() as db:
                db.execute("UPDATE blobs SET taken_at=?, taken_checked=1 WHERE uuid=?", (value, blob))
        await metadata.run_in_thread(save)
        result[blob] = value
    tasks = [asyncio.create_task(one(blob)) for blob in todo]
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            task.cancel()
    return {blob: datetime.fromtimestamp(value, timezone.utc).replace(tzinfo=None) for blob, value in result.items() if value is not None}, failed
