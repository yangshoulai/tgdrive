"""PDF 与 Office 文档的文字提取入口（docs/assistant-design.md §52）。

解析在短时子进程（doctext_worker）里进行，内容不落盘；存储访问仍由主进程逐段读取并复核授权。
"""

from __future__ import annotations

import asyncio
import json
import struct
import sys
from collections.abc import Awaitable, Callable

READ_CHUNK = 256 * 1024
MAX_READ = 512 * 1024 * 1024
MAX_RESULT = 8 * 1024 * 1024
# 解析进程到时间就返回已得到的部分与续读位置；主进程的超时只处理卡死的情况。
SECONDS = 60
TIMEOUT = SECONDS + 45
SUFFIXES = ("pdf", "docx", "docm", "dotx", "xlsx", "xlsm", "xltx", "pptx", "pptm", "potx", "ppsx")
_slots = asyncio.Semaphore(2)

ERRORS = {
    "invalid": "文件已损坏，或不是有效的 PDF／Office 文档",
    "password": "这份文档设置了打开密码，无法读取内容",
    "legacy": "这是旧版 Office 格式（.doc、.xls、.ppt）或加了密码的 Office 文档，无法读取；请另存为没有密码的 .docx、.xlsx 或 .pptx",
    "unsupported": "暂不支持读取这种文档，只支持 PDF、Word（.docx）、Excel（.xlsx）与 PowerPoint（.pptx）",
    "limit": "文档内容过大，超过安全读取上限",
    "start": "起始位置超出文档范围",
}


class DocumentError(ValueError):
    pass


async def extract(read: Callable[[int, int], Awaitable[bytes]], size: int, *, start: int = 1, end: int | None = None,
                  offset: int = 0, limit: int = 30_000, query: str = "", budget: int = 1_000_000) -> dict:
    """提取文字。start／end 为页、幻灯片或工作表序号（从 1 开始，Word 固定为 1），offset 是 start 那一部分里的字符位置，
    limit 为字符数上限，budget 为正文写成 JSON 后的字节上限。query 不为空时只返回命中的片段。"""
    if size <= 0:
        raise DocumentError("文件是空的")
    request = {"size": size, "start": start, "end": end, "offset": offset, "limit": limit, "query": query,
               "budget": min(budget, MAX_RESULT // 2), "seconds": SECONDS}
    async with _slots:
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-m", "tgdrive.doctext_worker",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, limit=4096,
        )
        try:
            async with asyncio.timeout(TIMEOUT):
                process.stdin.write(json.dumps(request).encode() + b"\n")
                await process.stdin.drain()
                consumed = 0
                while True:
                    line = await process.stdout.readline()
                    if not line:
                        raise DocumentError("文档解析中断，文件可能已损坏或过大")
                    message = json.loads(line)
                    if "read" in message:
                        first, last = message["read"]
                        if not (isinstance(first, int) and isinstance(last, int) and 0 <= first < last <= size
                                and last - first <= READ_CHUNK and consumed + last - first <= MAX_READ):
                            raise DocumentError(ERRORS["limit"])
                        consumed += last - first
                        data = await read(first, last)
                        if len(data) != last - first:
                            raise DocumentError("文件读取不完整，请稍后重试")
                        process.stdin.write(struct.pack(">I", len(data)) + data)
                        await process.stdin.drain()
                    elif "result" in message:
                        length = message["result"]
                        if not isinstance(length, int) or not 0 < length <= MAX_RESULT:
                            raise DocumentError(ERRORS["limit"])
                        return json.loads(await process.stdout.readexactly(length))
                    else:
                        raise DocumentError(ERRORS.get(message.get("error"), ERRORS["invalid"]))
        except TimeoutError:
            raise DocumentError("读取文档超时，请缩小页数范围后重试") from None
        except (EOFError, BrokenPipeError, ConnectionResetError, asyncio.IncompleteReadError, json.JSONDecodeError):
            raise DocumentError("文档解析中断，请稍后重试") from None
        finally:
            if process.returncode is None:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
            await process.communicate()
