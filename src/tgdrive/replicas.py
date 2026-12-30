"""双频道副本：把加密分片在另一个 Telegram 频道再存一份。

- 复制在后台逐个进行，不拖慢上传；有上传正在写入时让路，并与上传共用写入名额、限速和 Bot 发送间隔。
- 复制前完整读取主副本并核对摘要，保证两份是独立上传的、内容一致的消息，而不是同一条消息的转发。
- 范围由管理员决定：全部文件，或由各账号选定的文件夹（settings 的 ``replicas.folders.<桶>``）。封面与回收站不复制。
  缩小范围或关闭后，已有的副本继续用于读取，并随文件一起删除。
- 读取时主副本失败自动改读副本（``BlobEngine._read_either``）；可疑的分片登记在 ``engine.suspects``，
  由这里完整核对后修复。巡检（``maintenance.Scrubber``）发现的坏分片同样先用副本修复。
"""

from __future__ import annotations

import asyncio
import json
import logging
import time

from .blobengine import BlobEngine
from .errors import IntegrityError, NotFoundError, NotReadyError, StorageAccessError
from .metadata import ChunkRecord, Metadata
from .telegram.client import TelegramError
from .work import WorkBusyError

log = logging.getLogger("tgdrive.replicas")

CONFIG_KEY = "replicas.config"
MODES = ("all", "folders")
FOLDER_LIMIT = 50
PRIVATE_PREFIX = ".tgdrive/private/"
_END = "\U0010ffff"
# 封面可以重新生成；回收站里的文件即将删除。
_SKIPPED = (".tgdrive/thumbnails/", ".tgdrive/trash/", ".tgdrive/private-trash/")
_KEY = "c.blob_uuid,c.part_no,c.sub_idx"


def _allowed(path: object) -> bool:
    return isinstance(path, str) and path.endswith("/") and (path.startswith(PRIVATE_PREFIX) or not path.startswith(".tgdrive/"))


def _folders_key(bucket_id: int) -> str:
    return f"replicas.folders.{bucket_id}"


def load_folders(db, bucket_id: int) -> list[str]:
    row = db.execute("SELECT value FROM settings WHERE key=?", (_folders_key(bucket_id),)).fetchone()
    try:
        value = json.loads(row["value"]) if row else []
    except (TypeError, ValueError):
        return []
    return [path for path in value if _allowed(path)][:FOLDER_LIMIT] if isinstance(value, list) else []


def store_folders(db, bucket_id: int, paths: list[str]) -> None:
    if paths:
        db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                   (_folders_key(bucket_id), json.dumps(sorted(set(paths)), ensure_ascii=False)))
    else:
        db.execute("DELETE FROM settings WHERE key=?", (_folders_key(bucket_id),))


def set_folder(db, bucket_id: int, path: str, enabled: bool) -> list[str]:
    if not _allowed(path):
        raise ValueError("只能为文件夹保存两份")
    paths = [item for item in load_folders(db, bucket_id) if item != path]
    if enabled:
        if any(path.startswith(item) for item in paths):
            raise ValueError("上级文件夹已经设为保存两份")
        if len(paths) >= FOLDER_LIMIT:
            raise ValueError(f"最多为 {FOLDER_LIMIT} 个文件夹保存两份")
        paths = [item for item in paths if not item.startswith(path)] + [path]
    store_folders(db, bucket_id, paths)
    return sorted(paths)


def moved(db, bucket_id: int, old: str, new: str) -> None:
    """文件夹移动或改名时跟着改写；移入回收站等系统区时移除。与 favorites.moved 在同一事务里调用。"""
    current = load_folders(db, bucket_id)
    if any(path.startswith(old) for path in current):
        store_folders(db, bucket_id, [path for path in (new + item[len(old):] if item.startswith(old) else item for item in current)
                                      if _allowed(path)])


class Replicator:
    BATCH = 32
    START_DELAY = 20.0
    IDLE_SECONDS = 300.0       # 已全部复制时，多久再查一次新文件
    RETRY_SECONDS = (30.0, 120.0, 600.0)
    YIELD_SECONDS = 60.0       # 有上传时最多让路这么久，持续上传时也能慢慢推进
    SUMMARY_TTL = 20.0

    def __init__(self, metadata: Metadata, engine: BlobEngine, store, *, pressure=None) -> None:
        self.metadata, self.engine, self.store = metadata, engine, store
        self.pressure = pressure or (lambda: None)
        self._task: asyncio.Task | None = None
        self._wake = asyncio.Event()
        self._cursor: tuple[str, int, int] | None = None
        self._summary: tuple[float, dict] | None = None
        self.state, self.error, self.failures = "idle", None, 0
        # 本次运行里读不出主副本、又没有副本可用的分片：等巡检报告，不反复下载。
        self._unreadable: set[tuple[str, int, int]] = set()

    # ---- 设置 ----

    def config(self) -> dict[str, object]:
        row = self.metadata.db.execute("SELECT value FROM settings WHERE key=?", (CONFIG_KEY,)).fetchone()
        try:
            value = json.loads(row["value"]) if row else {}
        except (TypeError, ValueError):
            value = {}
        return {"enabled": value.get("enabled") is True, "mode": value.get("mode") if value.get("mode") in MODES else "all"}

    def channels(self) -> int:
        pool = self.store.pool()
        return 0 if pool is None else len({str(pool.get(bot_id).channel_id) for bot_id in pool.enabled_ids()})

    def configure(self, enabled: object, mode: object = None) -> None:
        if type(enabled) is not bool:
            raise ValueError("请选择是否启用双频道副本")
        mode = self.config()["mode"] if mode is None else mode
        if mode not in MODES:
            raise ValueError("请选择全部文件或选定的文件夹")
        if enabled and self.channels() < 2:
            raise ValueError("需要至少两个已启用、且频道不同的存储通道")
        with self.metadata.transaction() as db:
            db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                       (CONFIG_KEY, json.dumps({"enabled": enabled, "mode": mode})))
        self._cursor, self._summary, self.error, self.failures = None, None, None, 0
        self._unreadable.clear()
        self.wake()

    # ---- 查询 ----

    def _scope(self, mode: object) -> tuple[str, list[object]]:
        """返回「这个 Blob 至少被一个需要两份的文件引用」的 SQL 条件。"""
        db = self.metadata.db
        if mode == "all":
            condition = " AND ".join("NOT (o.key>=? AND o.key<?)" for _ in _SKIPPED)
            args: list[object] = [value for prefix in _SKIPPED for value in (prefix, prefix + _END)]
        else:
            clauses, args = [], []
            for row in db.execute("SELECT key FROM settings WHERE key LIKE 'replicas.folders.%'").fetchall():
                bucket_id = int(row["key"].rsplit(".", 1)[1])
                # 歌词、字幕等媒体资源不在文件夹里，按账号一起保存。
                for path in [*load_folders(db, bucket_id), ".tgdrive/media/"]:
                    clauses.append("(o.bucket_id=? AND o.key>=? AND o.key<?)")
                    args += [bucket_id, path, path + _END]
            condition = "(" + " OR ".join(clauses) + ")" if clauses else "0"
        return f"EXISTS(SELECT 1 FROM objects o WHERE o.blob_uuid=c.blob_uuid AND {condition})", args

    def _candidates(self, mode: object, cursor) -> list[ChunkRecord]:
        scope, args = self._scope(mode)
        after = f"AND ({_KEY}) > (?,?,?) " if cursor else ""
        rows = self.metadata.db.execute(
            "SELECT c.* FROM chunks c JOIN blobs b ON b.uuid=c.blob_uuid WHERE b.status='complete' " + after +
            "AND NOT EXISTS(SELECT 1 FROM chunk_replicas r WHERE r.blob_uuid=c.blob_uuid AND r.part_no=c.part_no AND r.sub_idx=c.sub_idx) "
            f"AND {scope} ORDER BY {_KEY} LIMIT ?", (*(cursor or ()), *args, self.BATCH)).fetchall()
        return [self.metadata._chunk(row) for row in rows]

    def _totals(self, mode: object) -> dict[str, int]:
        scope, args = self._scope(mode)
        row = self.metadata.db.execute(
            "SELECT COUNT(*) AS total, COUNT(r.blob_ref) AS copied, COALESCE(SUM(c.cipher_size),0) AS bytes, "
            "COALESCE(SUM(CASE WHEN r.blob_ref IS NULL THEN c.cipher_size ELSE 0 END),0) AS pending_bytes "
            "FROM chunks c JOIN blobs b ON b.uuid=c.blob_uuid LEFT JOIN chunk_replicas r "
            "ON r.blob_uuid=c.blob_uuid AND r.part_no=c.part_no AND r.sub_idx=c.sub_idx "
            f"WHERE b.status='complete' AND {scope}", args).fetchone()
        return {key: int(row[key]) for key in ("total", "copied", "bytes", "pending_bytes")}

    async def status(self) -> dict[str, object]:
        """管理端显示的设置与进度；统计要扫描全部分片，短时间内复用。"""
        config = self.config()
        now = time.monotonic()
        if self._summary is None or now - self._summary[0] > self.SUMMARY_TTL:
            totals = await self.metadata.run_in_thread(self._totals, config["mode"])
            self._summary = (now, totals)
        return {**config, "channels": self.channels(), **self._summary[1], "state": self.state if config["enabled"] else "off",
                "error": self.error, "unreadable": len(self._unreadable)}

    # ---- 后台任务 ----

    def wake(self) -> None:
        self._summary = None  # 范围或文件变了，下次显示时重新统计
        self._wake.set()

    async def _quiet(self) -> None:
        """有上传在写入存储时先让路。"""
        deadline = time.monotonic() + self.YIELD_SECONDS
        while self.engine.upload_slots.active and time.monotonic() < deadline:
            await asyncio.sleep(0.5)

    async def _settle_suspects(self) -> None:
        """读取文件时发现主副本有问题：完整核对，确认损坏后换成副本；只是偶发错误时什么也不做。"""
        for key in list(self.engine.suspects):
            chunk = next((item for item in self.metadata.list_chunks(key[0], part_no=key[1]) if item.sub_idx == key[2]), None)
            if chunk is not None:
                try:
                    async with self.engine.transfers.slot(None, background=True):
                        await self.engine.read_cipher(chunk, chunk.blob_ref)
                except (NotFoundError, IntegrityError):
                    if await self.engine.repair_chunk(chunk):
                        log.info("分片的主副本已损坏，已改用另一个频道里的副本")
            self.engine.suspects.pop(key, None)

    async def _copy(self, chunk: ChunkRecord) -> bool:
        key = (chunk.blob_uuid, chunk.part_no, chunk.sub_idx)
        if key in self._unreadable or not self.store.can_copy(chunk.blob_ref):
            return False
        await self._quiet()
        try:
            async with self.engine.transfers.slot(None, background=True):
                encrypted = await self.engine.read_cipher(chunk, chunk.blob_ref)
        except (NotFoundError, IntegrityError):
            self._unreadable.add(key)
            return False
        async with self.engine.upload_slots.slot():
            await self.engine.upload_rate.consume(len(encrypted))
            ref = await self.store.put_copy(":".join(map(str, key)), encrypted, chunk.blob_ref)
        return self.metadata.add_replica(chunk, ref, time.time())

    async def run_once(self) -> dict[str, int]:
        """复制一批，返回本批查到的与实际复制的数量；查到 0 个表示已全部复制。"""
        await self._settle_suspects()
        config = self.config()
        if not config["enabled"]:
            return {"found": 0, "copied": 0}
        rows = await self.metadata.run_in_thread(self._candidates, config["mode"], self._cursor)
        copied = 0
        for chunk in rows:
            if not self.config()["enabled"]:
                return {"found": 0, "copied": copied}
            reason = self.pressure()
            if reason:
                raise WorkBusyError(reason)
            copied += await self._copy(chunk)
            self._cursor = (chunk.blob_uuid, chunk.part_no, chunk.sub_idx)
        if len(rows) < self.BATCH:
            self._cursor = None
        return {"found": len(rows), "copied": copied}

    async def _sleep(self, seconds: float) -> None:
        self._wake.clear()
        try:
            await asyncio.wait_for(self._wake.wait(), seconds)
        except TimeoutError:
            pass

    @staticmethod
    def _reason(exc: Exception) -> str:
        if isinstance(exc, StorageAccessError):
            return str(exc)
        if isinstance(exc, (NotReadyError, WorkBusyError)):
            return str(exc)
        if isinstance(exc, TelegramError):
            return f"Telegram 返回错误：{str(exc)[:160]}"
        return "连接 Telegram 失败" if isinstance(exc, OSError) else type(exc).__name__

    async def run_forever(self) -> None:
        await self._sleep(self.START_DELAY)
        while True:
            if not self.engine.keystore.unlocked or not (self.config()["enabled"] or self.engine.suspects):
                self.state = "idle"
                await self._sleep(self.IDLE_SECONDS if not self.config()["enabled"] else 30)
                continue
            try:
                self.state = "running"
                result = await self.run_once()
                self.error, self.failures = None, 0
            except Exception as exc:  # 通道失效、断网、限流：退避后从同一处继续
                if not isinstance(exc, (TelegramError, OSError, StorageAccessError, NotReadyError, WorkBusyError)):
                    log.exception("复制副本失败")
                self.error, self.state = self._reason(exc), "waiting"
                delay = self.RETRY_SECONDS[min(self.failures, len(self.RETRY_SECONDS) - 1)]
                self.failures += 1
                await self._sleep(delay)
                continue
            if self._cursor is None:
                self.state = "idle"
                await self._sleep(self.IDLE_SECONDS)

    def start(self) -> None:
        if self._task is None:
            self._wake = asyncio.Event()
            self._task = asyncio.get_running_loop().create_task(self.run_forever())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
