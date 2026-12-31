"""双频道副本：把加密分片在另一个 Telegram 频道再存一份。

- 复制在后台逐个进行，不拖慢上传；有上传正在写入时让路，并与上传共用写入名额、限速和 Bot 发送间隔。
- 复制前完整读取主副本并核对摘要，保证两份是独立上传的、内容一致的消息，而不是同一条消息的转发。
- 范围由管理员决定：全部文件，或由各账号选定的文件夹（settings 的 ``replicas.folders.<桶>``）。封面与回收站不复制。
  缩小范围或关闭后，已有的副本继续用于读取，并随文件一起删除。
- 读取时主副本失败自动改读副本（``BlobEngine._read_either``）；可疑的分片登记在 ``engine.suspects``，
  由这里完整核对后修复。巡检（``maintenance.Scrubber``）发现的坏分片同样先用副本修复。
- 两份是否分开按 Telegram 返回的数字频道 ID 判断（``telegram/places.py``），频道没有核实的 Bot 不参与；
  两份落在同一个频道的（几个 Bot 共用频道、用户名与数字 ID 混用），先在别的频道补一份再换掉原来的。
- 某个通道拒绝访问时只暂停这个通道，其他通道照常复制；断网、限流与资源不足才暂停整轮。读取与写入分开记：读不了的通道
  暂停复制保存在那里的分片，写不了的通道暂时不用来保存第二份，但里面的分片仍可以复制到别处。
"""

from __future__ import annotations

import asyncio
import json
import logging
import time

from .blobengine import BlobEngine
from .errors import IntegrityError, NotFoundError, NotReadyError, StorageAccessError
from .metadata import ChunkRecord, Metadata
from .telegram.client import TelegramError, TelegramRateLimitError, TelegramTransientError
from .telegram.places import bot_sql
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
_MAIN, _COPY = bot_sql("c.blob_ref"), bot_sql("r.blob_ref")
_JOIN = "chunk_replicas r ON r.blob_uuid=c.blob_uuid AND r.part_no=c.part_no AND r.sub_idx=c.sub_idx"


def _channel_fault(exc: Exception) -> bool:
    """只影响一个通道的失败：凭据失效、Bot 被移出频道、请求被拒绝。网络与限流影响全部通道。"""
    return isinstance(exc, StorageAccessError) or isinstance(exc, TelegramError) and not isinstance(exc, (TelegramRateLimitError, TelegramTransientError))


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
    MERGE_SECONDS = 5.0        # 空闲时有新文件写入：等这么久，把连续的写入合成一轮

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
        # 暂停的通道 → 下次重试时间、连续失败次数与原因。_paused 是读不了的（BlobStore.location），_refused 是写不了的 Bot。
        self._paused: dict[str, dict] = {}
        self._refused: dict[str, dict] = {}
        # 主副本与副本实际在同一个频道的 Bot 组合；通道变化或 wake() 之后重新统计。
        self._together: list[tuple[str, str]] = []
        self._known: dict[str, str | None] | None = None
        self.checked_at: float | None = None
        self._pass_at = 0.0
        self._loop: asyncio.AbstractEventLoop | None = None
        self._dirty = self._enabled = False

    # ---- 设置 ----

    def config(self) -> dict[str, object]:
        row = self.metadata.db.execute("SELECT value FROM settings WHERE key=?", (CONFIG_KEY,)).fetchone()
        try:
            value = json.loads(row["value"]) if row else {}
        except (TypeError, ValueError):
            value = {}
        return {"enabled": value.get("enabled") is True, "mode": value.get("mode") if value.get("mode") in MODES else "all"}

    def _enabled_places(self) -> list[str | None]:
        pool = self.store.pool()
        known = self.store.places()
        return [] if pool is None else [known.get(bot_id) for bot_id in pool.enabled_ids()]

    def channels(self) -> int:
        """已启用、并且确实不同的频道数。还没有核实的不计入。"""
        return len({place for place in self._enabled_places() if place is not None})

    async def aconfigure(self, enabled: object, mode: object = None) -> None:
        """先核实用户名写法的频道，再保存设置。"""
        if enabled is True:
            await self.store.resolve_places()
        self.configure(enabled, mode)

    def configure(self, enabled: object, mode: object = None) -> None:
        if type(enabled) is not bool:
            raise ValueError("请选择是否启用双频道副本")
        mode = self.config()["mode"] if mode is None else mode
        if mode not in MODES:
            raise ValueError("请选择全部文件或选定的文件夹")
        if enabled and self.channels() < 2:
            raise ValueError("有的存储通道还没有核实频道，请先检查连接" if None in self._enabled_places() else "需要至少两个已启用、且频道不同的存储通道")
        with self.metadata.transaction() as db:
            db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                       (CONFIG_KEY, json.dumps({"enabled": enabled, "mode": mode})))
        self._cursor, self._summary, self.error, self.failures = None, None, None, 0
        self._unreadable.clear()
        self._paused.clear()
        self._refused.clear()
        self._enabled = enabled
        self.wake()

    # ---- 查询 ----

    def _files(self, mode: object) -> tuple[str, list[object]]:
        """需要两份的文件（objects o）的 SQL 条件。"""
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
        return condition, args

    def _scope(self, mode: object) -> tuple[str, list[object]]:
        """「这个 Blob 至少被一个需要两份的文件引用」的 SQL 条件。"""
        condition, args = self._files(mode)
        return f"EXISTS(SELECT 1 FROM objects o WHERE o.blob_uuid=c.blob_uuid AND {condition})", args

    def _missing(self) -> tuple[str, list[object]]:
        """还没有第二份，或两份在同一个频道的 SQL 条件。"""
        where = "c.blob_uuid=r.blob_uuid AND c.part_no=r.part_no AND c.sub_idx=r.sub_idx"
        sql = f"NOT EXISTS(SELECT 1 FROM chunk_replicas r WHERE {where})"
        if not self._together:
            return sql, []
        pairs = ",".join("(?,?)" for _ in self._together)
        return (f"({sql} OR EXISTS(SELECT 1 FROM chunk_replicas r WHERE {where} AND ({_MAIN},{_COPY}) IN (VALUES {pairs})))",
                [bot_id for pair in self._together for bot_id in pair])

    def _stuck(self) -> list[str]:
        """现在复制不了的主副本位置（Bot 编号，本机存储为空串）：读不了，或没有另一个能写的频道。"""
        refused = self._waiting(self._refused)
        return [*(location.removeprefix("bot:") for location in self._waiting(self._paused) if location.startswith("bot:")),
                *(bot_id or "" for bot_id in (None, *self.store.places()) if not self.store.targets_from(bot_id) - refused)]

    def _candidates(self, mode: object, cursor, stuck: list[str]) -> list[ChunkRecord]:
        scope, args = self._scope(mode)
        missing, pairs = self._missing()
        after = f"AND ({_KEY}) > (?,?,?) " if cursor else ""
        # 复制不了的在查询里就排除，不必逐批翻过它们的全部分片。
        skip = f"AND COALESCE({_MAIN},'') NOT IN ({','.join('?' * len(stuck))}) " if stuck else ""
        rows = self.metadata.db.execute(
            "SELECT c.* FROM chunks c JOIN blobs b ON b.uuid=c.blob_uuid WHERE b.status='complete' " + after + skip +
            f"AND {missing} AND {scope} ORDER BY {_KEY} LIMIT ?", (*(cursor or ()), *stuck, *pairs, *args, self.BATCH)).fetchall()
        return [self.metadata._chunk(row) for row in rows]

    def _spread(self, mode: object) -> list:
        """按（主副本的 Bot，副本的 Bot）汇总分片，用来判断哪些两份确实分开。"""
        scope, args = self._scope(mode)
        return self.metadata.db.execute(
            f"SELECT {_MAIN} AS main, {_COPY} AS copy, r.blob_ref IS NOT NULL AS has_copy, COUNT(*) AS chunks, "
            f"COALESCE(SUM(c.cipher_size),0) AS bytes, MAX(r.created_at) AS latest FROM chunks c JOIN blobs b ON b.uuid=c.blob_uuid LEFT JOIN {_JOIN} "
            f"WHERE b.status='complete' AND {scope} GROUP BY 1,2,3", args).fetchall()

    def _totals(self, mode: object) -> dict[str, object]:
        """copied 只计确实在两个频道的；unverified 是有第二份、但频道还没有核实的；together 是两份在同一个频道的。"""
        known = self.store.places()
        result: dict[str, object] = dict.fromkeys(("total", "copied", "bytes", "pending_bytes", "unverified", "together"), 0)
        latest = None
        for row in self._spread(mode):
            place = "local" if row["main"] is None else known.get(row["main"])
            other = known.get(row["copy"]) if row["has_copy"] else None
            group = "pending" if not row["has_copy"] else "unverified" if place is None or other is None else "together" if place == other else "copied"
            result["total"] += row["chunks"]
            result["bytes"] += row["bytes"]
            if group != "pending":
                result[group] += row["chunks"]
                latest = max(latest or 0, row["latest"])
            if group in ("pending", "together"):
                result["pending_bytes"] += row["bytes"]
        # 期间被删除、替换或已经有第二份的，不再算读不出来。
        gone = [key for key in list(self._unreadable) if self.metadata.db.execute(
            "SELECT 1 FROM chunks c WHERE c.blob_uuid=? AND c.part_no=? AND c.sub_idx=? AND NOT EXISTS(SELECT 1 FROM chunk_replicas r "
            "WHERE r.blob_uuid=c.blob_uuid AND r.part_no=c.part_no AND r.sub_idx=c.sub_idx)", key).fetchone() is None]
        self._unreadable.difference_update(gone)
        return {**result, "last_copied_at": latest}

    async def pending_accounts(self) -> list[dict[str, object]]:
        """只有一份的文件，按账号给出数量。管理员看不到用户的文件名，所以不列出具体文件。"""
        config = self.config()

        def read():
            files, args = self._files(config["mode"])
            missing, pairs = self._missing()
            accounts: dict[int, dict] = {}
            for row in self.metadata.db.execute(
                    f"SELECT o.bucket_id, o.key, c.blob_uuid, c.part_no, c.sub_idx, c.cipher_size FROM chunks c JOIN blobs b ON b.uuid=c.blob_uuid "
                    f"JOIN objects o ON o.blob_uuid=c.blob_uuid WHERE b.status='complete' AND {missing} AND {files} ORDER BY o.bucket_id, o.key", (*pairs, *args)):
                entry = accounts.setdefault(row["bucket_id"], {"files": 0, "bytes": 0, "unreadable": 0, "_key": None, "_bad": None})
                entry["files"] += entry["_key"] != row["key"]
                entry["_key"] = row["key"]
                entry["bytes"] += row["cipher_size"]
                if entry["_bad"] != row["key"] and (row["blob_uuid"], row["part_no"], row["sub_idx"]) in self._unreadable:
                    entry["_bad"] = row["key"]
                    entry["unreadable"] += 1
            names = {row["bucket_id"]: row["username"] for row in self.metadata.db.execute("SELECT bucket_id,username FROM users WHERE bucket_id IS NOT NULL")}
            return [{"username": names.get(bucket_id, "已删除的账号"), **{key: entry[key] for key in ("files", "bytes", "unreadable")}}
                    for bucket_id, entry in sorted(accounts.items(), key=lambda item: -item[1]["files"])]
        return await self.metadata.run_in_thread(read) if config["enabled"] else []

    async def status(self) -> dict[str, object]:
        """管理端显示的设置与进度；统计要扫描全部分片，短时间内复用。"""
        config = self.config()
        now = time.monotonic()
        if self._summary is None or now - self._summary[0] > self.SUMMARY_TTL:
            totals = await self.metadata.run_in_thread(self._totals, config["mode"])
            self._summary = (now, totals)
        names = {str(item["id"]): item["name"] for item in self.store.config.list()}
        paused: dict[str, dict] = {}
        for action, items in (("read", self._paused), ("write", self._refused)):
            for location, item in items.items() if config["enabled"] else ():
                bot_id = location.removeprefix("bot:")
                same = paused.get(bot_id)  # 读写都失败的通道只列一次
                paused[bot_id] = {"name": names.get(bot_id, "存储通道"), "action": "both" if same else action, "reason": same["reason"] if same else item["reason"],
                                  "retry_at": min(same["retry_at"], item["retry_at"]) if same else item["retry_at"]}
        return {**config, "channels": self.channels(), "unverified_channels": self._enabled_places().count(None), **self._summary[1],
                "state": self.state if config["enabled"] else "off", "error": self.error, "unreadable": len(self._unreadable),
                "paused": list(paused.values()), "checked_at": self.checked_at}

    # ---- 后台任务 ----

    def wake(self) -> None:
        self._summary = self._known = None  # 范围、文件或通道变了，下次重新统计
        self._wake.set()

    def committed(self, key: str) -> None:
        """有文件写入：空闲时提前开始下一轮，不等满 IDLE_SECONDS。可能在工作线程里调用。"""
        if self._loop is None or not self._enabled or self._dirty or key.startswith(_SKIPPED):
            return
        self._dirty = True
        try:
            self._loop.call_soon_threadsafe(self._wake.set)
        except RuntimeError:
            pass  # 正在关闭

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
                location = self.store.location(chunk.blob_ref)
                if location in self._waiting(self._paused):
                    continue
                try:
                    async with self.engine.transfers.slot(None, background=True):
                        await self.engine.read_cipher(chunk, chunk.blob_ref)
                except (StorageAccessError, TelegramError) as exc:
                    if not _channel_fault(exc):
                        raise
                    self._pause(self._paused, location, exc)  # 整个通道暂时读不了，不能据此判断分片坏了
                    continue
                except (NotFoundError, IntegrityError):
                    if await self.engine.repair_chunk(chunk):
                        log.info("分片的主副本已损坏，已改用另一个频道里的副本")
            self.engine.suspects.pop(key, None)

    @staticmethod
    def _waiting(items: dict[str, dict]) -> frozenset[str]:
        """现在还不到重试时间的通道。"""
        now = time.time()
        return frozenset(name for name, item in items.items() if item["retry_at"] > now)

    def _pause(self, items: dict[str, dict], name: str, exc: Exception) -> None:
        failures = items.get(name, {}).get("failures", 0) + 1
        delay = self.RETRY_SECONDS[min(failures, len(self.RETRY_SECONDS)) - 1]
        items[name] = {"retry_at": time.time() + delay, "failures": failures, "reason": self._reason(exc)}
        log.info("复制副本时一个存储通道不可用，%d 秒后重试，其他通道继续", delay)

    async def _copy(self, chunk: ChunkRecord) -> bool:
        """复制一个分片。读取失败记在主副本所在的通道，写入失败记在拒绝写入的那个通道，都只暂停它自己；其余错误抛出，暂停整轮。"""
        key = (chunk.blob_uuid, chunk.part_no, chunk.sub_idx)
        location, refused = self.store.location(chunk.blob_ref), self._waiting(self._refused)
        # 没有能写的通道时不必先把分片下载下来。
        if key in self._unreadable or location in self._waiting(self._paused) or not self.store.copy_targets(chunk.blob_ref) - refused:
            return False
        replaces = self.metadata.replica_ref(chunk)  # 只有两份在同一个频道时才会选中已有副本的分片
        await self._quiet()
        try:
            async with self.engine.transfers.slot(None, background=True):
                encrypted = await self.engine.read_cipher(chunk, chunk.blob_ref)
        except (NotFoundError, IntegrityError):
            self._unreadable.add(key)
            return False
        except (StorageAccessError, TelegramError) as exc:
            if not _channel_fault(exc):
                raise
            self._pause(self._paused, location, exc)
            return False
        self._paused.pop(location, None)
        failures: dict[str, Exception] = {}
        try:
            async with self.engine.upload_slots.slot():
                await self.engine.upload_rate.consume(len(encrypted))
                ref = await self.store.put_copy(":".join(map(str, key)), encrypted, chunk.blob_ref, avoid=refused, failures=failures)
        except (TelegramError, OSError):
            others = [exc for exc in failures.values() if not _channel_fault(exc)]
            if others:
                raise others[-1]  # 断网或限流：整轮稍后再试
            if not failures:
                raise
            return False
        finally:
            for bot_id, exc in failures.items():
                if _channel_fault(exc):
                    self._pause(self._refused, bot_id, exc)
        self._refused.pop(self.store.location(ref).removeprefix("bot:"), None)
        return self.metadata.add_replica(chunk, ref, time.time(), replaces=replaces)

    async def run_once(self) -> dict[str, int]:
        """复制一批，返回本批查到的与实际复制的数量；查到 0 个表示已全部复制。"""
        await self._settle_suspects()
        config = self.config()
        if not config["enabled"]:
            return {"found": 0, "copied": 0}
        if self._cursor is None:
            self._pass_at = time.time()
            await self._locate(config["mode"])
        rows = await self.metadata.run_in_thread(self._candidates, config["mode"], self._cursor, self._stuck())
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
            self._cursor, self.checked_at = None, time.time()
            # 这一轮开始时已到重试时间、又没有再次失败的通道：恢复了，或已经没有要复制的分片。
            self._paused, self._refused = ({key: item for key, item in items.items() if item["retry_at"] > self._pass_at} for items in (self._paused, self._refused))
        return {"found": len(rows), "copied": copied}

    async def _locate(self, mode: object) -> None:
        """每轮开始时核实频道；通道有变化时找出两份其实在同一个频道的组合。"""
        if None in self.store.places().values():
            await self.store.resolve_places()
        known = self.store.places()
        if known == self._known:
            return
        spread = await self.metadata.run_in_thread(self._spread, mode)
        self._together = [(row["main"], row["copy"]) for row in spread
                          if row["main"] and row["copy"] and known.get(row["main"]) and known.get(row["main"]) == known.get(row["copy"])]
        self._known, self._summary = known, None

    async def _sleep(self, seconds: float) -> None:
        self._wake.clear()
        if self._dirty:
            return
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
            self._enabled = self.config()["enabled"]
            if self._dirty:
                await asyncio.sleep(self.MERGE_SECONDS)
                self._dirty = False
            if not self.engine.keystore.unlocked or not (self._enabled or self.engine.suspects):
                self.state = "idle"
                await self._sleep(self.IDLE_SECONDS if not self._enabled else 30)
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
                paused = [*self._paused.values(), *self._refused.values()]
                self.state = "waiting" if paused else "idle"
                retry = min((item["retry_at"] for item in paused), default=float("inf")) - time.time()
                await self._sleep(min(self.IDLE_SECONDS, max(1.0, retry)))

    def start(self) -> None:
        if self._task is None:
            self._wake, self._loop = asyncio.Event(), asyncio.get_running_loop()
            self._task = asyncio.get_running_loop().create_task(self.run_forever())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = self._loop = None
