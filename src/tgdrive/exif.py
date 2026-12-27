"""照片拍摄时间：从文件开头读 EXIF 的 DateTimeOriginal（相册按拍摄时间排列）。

解析 JPEG（APP1 Exif）、HEIC／HEIF 与 TIFF 结构的文件（TIFF 与多数相机 RAW），写入第 1 段时顺带读取，不额外回源。
一律按拍摄地的「墙上时间」记录为 UTC 时间戳，不按照片里的时区换算：显示、分月与归档时按 UTC 取出就是照片上的日期。
读不到、格式不对或日期不合理时返回 None。
"""

from __future__ import annotations

import re
import struct
from datetime import datetime, timezone

HEAD_BYTES = 64 * 1024  # 手机照片的 EXIF（含缩略图）通常在开头 64 KiB 内
_DATE = re.compile(rb"^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})")
DATETIME_ORIGINAL, DATETIME_DIGITIZED, DATETIME, EXIF_IFD = 0x9003, 0x9004, 0x0132, 0x8769
_HEIF_BRANDS = {b"heic", b"heix", b"heim", b"heis", b"hevc", b"mif1", b"msf1"}
HEIF_LIMIT = 1024 * 1024  # HEIC 里 Exif 数据的大小上限，超过视为损坏


def taken_at(data) -> float | None:
    """返回拍摄时间；不是带 EXIF 的照片时返回 None。值是拍摄地的墙上时间按 UTC 记的时间戳：照片写了时区也不换算，
    否则清晨拍的照片会被归到前一天。data 是文件开头；HEIC 的 EXIF 可能在后面，见 heif_range。"""
    head = bytes(data[:HEAD_BYTES])
    try:
        if found := heif_range(head):
            return heif_taken(bytes(data[found[0]:sum(found)]))
        tiff = _tiff_block(head)
        return _parse_tiff(tiff) if tiff else None
    except (struct.error, ValueError, IndexError, OverflowError):
        return None


def heif_taken(payload: bytes) -> float | None:
    """HEIC 的 Exif 条目：开头 4 字节是 TIFF 数据的偏移。"""
    try:
        return _parse_tiff(payload[4 + struct.unpack(">I", payload[:4])[0]:])
    except (struct.error, ValueError, IndexError, OverflowError):
        return None


def heif_range(head: bytes) -> tuple[int, int] | None:
    """HEIC／HEIF 里 Exif 条目在文件中的（位置，长度）：meta 盒子的 iinf 给出条目编号，iloc 给出位置。"""
    if head[4:8] != b"ftyp" or head[8:12] not in _HEIF_BRANDS:
        return None
    try:
        meta = next((body for kind, body in _boxes(head) if kind == b"meta"), None)
        if meta is None:
            return None
        boxes = dict(_boxes(meta[4:]))
        found = _iloc(boxes[b"iloc"], _exif_item(boxes[b"iinf"]))
    except (struct.error, KeyError, IndexError, ValueError):
        return None
    return found if found and 8 < found[1] <= HEIF_LIMIT else None


def _boxes(data: bytes):
    position = 0
    while position + 8 <= len(data):
        size, kind = struct.unpack(">I4s", data[position:position + 8])
        header = 8
        if size == 1:
            size, header = struct.unpack(">Q", data[position + 8:position + 16])[0], 16
        end = len(data) if size == 0 else position + size
        if end < position + header:
            return
        yield kind, data[position + header:end]
        position = end


def _exif_item(iinf: bytes) -> int:
    for kind, body in _boxes(iinf[6 if iinf[0] == 0 else 8:]):
        if kind == b"infe" and body[0] in (2, 3):
            ident, _, name = struct.unpack(">HH4s" if body[0] == 2 else ">IH4s", body[4:12 if body[0] == 2 else 14])
            if name == b"Exif":
                return ident
    raise KeyError("Exif")


def _iloc(data: bytes, wanted: int) -> tuple[int, int] | None:
    version, position = data[0], 6
    offsets, lengths, bases, indexes = data[4] >> 4, data[4] & 15, data[5] >> 4, data[5] & 15 if version else 0

    def take(size: int) -> int:
        nonlocal position
        if position + size > len(data):
            raise ValueError("iloc")
        value = int.from_bytes(data[position:position + size], "big")
        position += size
        return value
    for _ in range(take(2 if version < 2 else 4)):
        ident, method = take(2 if version < 2 else 4), take(2) & 15 if version else 0
        take(2)
        base, extents = take(bases), []
        for _ in range(take(2)):
            take(indexes)
            extents.append((base + take(offsets), take(lengths)))
        if ident == wanted:
            return extents[0] if method == 0 and len(extents) == 1 else None
    return None


def _tiff_block(head: bytes) -> bytes | None:
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return head
    if head[:2] != b"\xff\xd8":
        return None
    position = 2
    while position + 4 <= len(head):
        if head[position] != 0xFF:
            return None
        marker = head[position + 1]
        if marker in (0xD9, 0xDA):  # 图像结束或开始压缩数据：之后不会再有 EXIF
            return None
        length = struct.unpack(">H", head[position + 2:position + 4])[0]
        if marker == 0xE1 and head[position + 4:position + 10] == b"Exif\x00\x00":
            return head[position + 10:position + 2 + length]
        position += 2 + length
    return None


def _parse_tiff(data: bytes) -> float | None:
    order = "<" if data[:2] == b"II" else ">" if data[:2] == b"MM" else None
    if order is None:
        return None
    first = struct.unpack(order + "I", data[4:8])[0]
    tags = _ifd(data, order, first)
    if EXIF_IFD in tags:
        tags = {**tags, **_ifd(data, order, tags[EXIF_IFD])}
    for tag in (DATETIME_ORIGINAL, DATETIME_DIGITIZED, DATETIME):
        value = tags.get(tag)
        if isinstance(value, bytes) and (stamp := _stamp(value)):
            return stamp
    return None


def _ifd(data: bytes, order: str, offset: int) -> dict[int, object]:
    """读一个目录里需要的几项：ASCII 值返回字节串，LONG 值（子目录位置）返回整数。"""
    if not 8 <= offset <= len(data) - 2:
        return {}
    count = struct.unpack(order + "H", data[offset:offset + 2])[0]
    result: dict[int, object] = {}
    for index in range(min(count, 512)):
        entry = offset + 2 + index * 12
        if entry + 12 > len(data):
            break
        tag, kind, number = struct.unpack(order + "HHI", data[entry:entry + 8])
        if tag == EXIF_IFD and kind == 4:
            result[tag] = struct.unpack(order + "I", data[entry + 8:entry + 12])[0]
        elif tag in (DATETIME_ORIGINAL, DATETIME_DIGITIZED, DATETIME) and kind == 2:
            if number <= 4:
                result[tag] = data[entry + 8:entry + 8 + number]
            else:
                start = struct.unpack(order + "I", data[entry + 8:entry + 12])[0]
                result[tag] = data[start:start + number]
    return result


def _stamp(value: bytes) -> float | None:
    match = _DATE.match(value)
    if not match:
        return None
    year, month, day, hour, minute, second = (int(part) for part in match.groups())
    if not 1900 < year < 2200:
        return None
    return datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc).timestamp()
