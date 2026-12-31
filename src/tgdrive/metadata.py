"""SQLite 元数据访问层（M1 基础表）。"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextvars
import json
import shutil
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from pathlib import Path

from .errors import BlobNotFound, NotFoundError
from .filekinds import ensure_kind_index
from .library import ensure_book_index, ensure_tag_index
from .migrations import SCHEMA_VERSION, migrate


# 元数据查询与传输的加解密、磁盘缓存分开排队。传输会持续提交默认线程池任务，
# 小机器上即使读取名额还有空位，目录、搜索和管理页也可能一直等不到查询线程。
# 全进程共用有界的小池子，避免每个连接或请求各建线程池。
_database_pool = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix="tgdrive-db")


@dataclass(frozen=True)
class BlobRecord:
    uuid: str
    size: int | None
    chunk_size: int
    frame_size: int
    wrapped_dek: bytes
    status: str
    refcount: int


@dataclass(frozen=True)
class ChunkRecord:
    blob_uuid: str
    part_no: int
    sub_idx: int
    offset: int | None
    plain_size: int
    cipher_size: int
    salt: bytes
    cipher_sha256: str
    blob_ref: str


class Metadata:
    """短事务 SQLite 访问层；连接按实例复用，写事务由锁串行化。"""

    SCHEMA_VERSION = SCHEMA_VERSION

    def __init__(self, path: str | Path = ":memory:") -> None:
        self.path = str(path)
        self._lock = threading.RLock()
        self._thread = threading.local()
        self._cache_lock = threading.Lock()
        self._read_cache: dict[tuple, tuple[float, object]] = {}
        self._revision = 0
        self._db = sqlite3.connect(self.path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.execute("PRAGMA journal_mode = WAL")
        # 统一设置 SQLite 的等待和同步策略：同一进程由 RLock 串行写入，短暂的
        # 外部锁竞争应等待而不是立即失败；WAL 下 NORMAL 已足够保护事务提交。
        self.db.execute("PRAGMA busy_timeout = 5000")
        self.db.execute("PRAGMA synchronous = NORMAL")
        self._migrate()

    @property
    def db(self) -> sqlite3.Connection:
        return getattr(self._thread, "db", self._db)

    def close(self) -> None:
        self.db.close()

    def _migrate(self) -> None:
        version = self.db.execute("PRAGMA user_version").fetchone()[0]
        if version > self.SCHEMA_VERSION:
            raise RuntimeError(f"数据库版本 {version} 高于程序支持的 {self.SCHEMA_VERSION}")
        if 0 < version < self.SCHEMA_VERSION and self.path != ":memory:":
            backup = f"{self.path}.v{version}.{time.time_ns()}.bak"
            self.db.execute("VACUUM INTO ?", (backup,))
        with self.transaction() as db:
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version > self.SCHEMA_VERSION:
                raise RuntimeError(f"数据库版本 {version} 高于程序支持的 {self.SCHEMA_VERSION}")
            migrate(db, version)
            ensure_kind_index(db)
            ensure_book_index(db)
            ensure_tag_index(db)

    def cached_read(self, key: tuple, function, *, ttl: float = 2):
        """短期复用统计结果；提交写事务立即失效，缓存大小有界。"""
        now = time.monotonic()
        with self._cache_lock:
            revision = self._revision
            cached = self._read_cache.get(key)
            if cached is not None and cached[0] > now:
                return cached[1]
        result = function()
        with self._cache_lock:
            if revision == self._revision:
                if len(self._read_cache) >= 256:
                    self._read_cache.pop(next(iter(self._read_cache)))
                self._read_cache[key] = (now + ttl, result)
        return result

    @property
    def revision(self) -> int:
        """每次提交写事务加一：没有变化就说明期间没有任何写入。"""
        with self._cache_lock:
            return self._revision

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with (nullcontext() if hasattr(self._thread, "db") else self._lock):
            nested = self.db.in_transaction
            savepoint = f"tx_{time.time_ns()}"
            try:
                self.db.execute(f"SAVEPOINT {savepoint}" if nested else "BEGIN IMMEDIATE")
                yield self.db
                if nested:
                    self.db.execute(f"RELEASE SAVEPOINT {savepoint}")
                else:
                    self.db.commit()
                    with self._cache_lock:
                        self._revision += 1
                        self._read_cache.clear()
            except BaseException:
                if nested:
                    self.db.execute(f"ROLLBACK TO SAVEPOINT {savepoint}")
                    self.db.execute(f"RELEASE SAVEPOINT {savepoint}")
                else:
                    self.db.rollback()
                raise

    COMPACT_MIN_FREE = 64 * 1024 * 1024

    def compact(self, *, seconds: float = 5) -> dict[str, object]:
        """释放删除数据后留下的空闲页，让数据库文件真正变小。
        旧库没有开启 auto_vacuum：空闲页超过 64 MiB 且占文件四分之一时整体 VACUUM 一次并改为增量模式
        （期间其他写入会等待，所以只做一次，且要求磁盘剩余空间不少于数据库大小）；之后每轮做有时限的增量回收。"""
        db = self.db
        page = db.execute("PRAGMA page_size").fetchone()[0]
        total = db.execute("PRAGMA page_count").fetchone()[0] * page
        free = db.execute("PRAGMA freelist_count").fetchone()[0] * page
        if db.execute("PRAGMA auto_vacuum").fetchone()[0] == 2:
            deadline, before = time.monotonic() + seconds, free
            while free and time.monotonic() < deadline:
                db.execute("PRAGMA incremental_vacuum(2048)").fetchall()
                free = db.execute("PRAGMA freelist_count").fetchone()[0] * page
            return {"mode": "incremental", "freed": before - free, "free": free, "size": total - (before - free)}
        if free < self.COMPACT_MIN_FREE or free * 4 < total:
            return {"mode": "none", "free": free, "size": total}
        if self.path != ":memory:" and shutil.disk_usage(Path(self.path).resolve().parent).free < total:
            return {"mode": "none", "free": free, "size": total, "skipped": "磁盘剩余空间不足，暂不压缩数据库"}
        db.execute("PRAGMA auto_vacuum = INCREMENTAL")
        db.execute("VACUUM")
        if self.path != ":memory:":
            db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
        size = db.execute("PRAGMA page_count").fetchone()[0] * page
        return {"mode": "vacuum", "freed": total - size, "free": 0, "size": size}

    async def run_in_thread(self, function, /, *args, **kwargs):
        """在元数据专用线程池和独立连接中执行重查询或批量事务。

        磁盘数据库使用 WAL 独立连接，避免慢查询持有主连接锁，也避免其他
        请求读到线程中尚未提交的事务。纯内存数据库仅供测试，保持原连接。
        """
        def call():
            if self.path == ":memory:":
                with self._lock:
                    return function(*args, **kwargs)
            connection = sqlite3.connect(self.path, timeout=5)
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA foreign_keys = ON")
            connection.execute("PRAGMA synchronous = NORMAL")
            self._thread.db = connection
            try:
                return function(*args, **kwargs)
            finally:
                del self._thread.db
                connection.close()
        context = contextvars.copy_context()
        return await asyncio.get_running_loop().run_in_executor(_database_pool, context.run, call)

    def create_blob(self, record: BlobRecord, created_at: float) -> None:
        with self.transaction() as db:
            db.execute(
                "INSERT INTO blobs(uuid,size,chunk_size,frame_size,wrapped_dek,status,refcount,created_at) "
                "VALUES(?,?,?,?,?,?,?,?)",
                (record.uuid, record.size, record.chunk_size, record.frame_size,
                 record.wrapped_dek, record.status, record.refcount, created_at),
            )

    def get_blob(self, blob_uuid: str) -> BlobRecord:
        row = self.db.execute("SELECT * FROM blobs WHERE uuid = ?", (blob_uuid,)).fetchone()
        if row is None:
            raise BlobNotFound(blob_uuid)
        return BlobRecord(row["uuid"], row["size"], row["chunk_size"], row["frame_size"],
                          row["wrapped_dek"], row["status"], row["refcount"])

    def set_sniffed(self, blob_uuid: str, value: str, taken_at: float | None = None) -> None:
        with self.transaction() as db:
            db.execute("UPDATE blobs SET sniffed=?, taken_at=?, taken_checked=1 WHERE uuid=?", (value, taken_at, blob_uuid))

    def sniffed(self, blob_uuid: str) -> str | None:
        row = self.db.execute("SELECT sniffed FROM blobs WHERE uuid=?", (blob_uuid,)).fetchone()
        return row["sniffed"] if row else None

    def list_chunks(self, blob_uuid: str, *, part_no: int | None = None) -> list[ChunkRecord]:
        sql = "SELECT * FROM chunks WHERE blob_uuid = ?"
        args: list[object] = [blob_uuid]
        if part_no is not None:
            sql += " AND part_no = ?"
            args.append(part_no)
        sql += " ORDER BY part_no, sub_idx"
        return [self._chunk(row) for row in self.db.execute(sql, args)]

    def chunks_covering(self, blob_uuid: str, start: int, end: int) -> list[ChunkRecord]:
        """返回覆盖明文半开区间 [start, end) 的已定稿分片。"""
        if start < 0 or end < start:
            raise ValueError("invalid range")
        rows = self.db.execute(
            "SELECT * FROM chunks WHERE blob_uuid = ? AND offset IS NOT NULL "
            "AND offset + plain_size > ? AND offset < ? ORDER BY offset",
            (blob_uuid, start, end),
        )
        return [self._chunk(row) for row in rows]

    @staticmethod
    def _chunk(row: sqlite3.Row) -> ChunkRecord:
        return ChunkRecord(row["blob_uuid"], row["part_no"], row["sub_idx"], row["offset"],
                           row["plain_size"], row["cipher_size"], row["salt"],
                           row["cipher_sha256"], row["blob_ref"])

    def replica_ref(self, chunk: ChunkRecord) -> str | None:
        """这个分片的第二份副本（replicas.py）；没有时返回 None。只在主副本读不到时查询，不影响正常读取。"""
        row = self.db.execute("SELECT blob_ref FROM chunk_replicas WHERE blob_uuid=? AND part_no=? AND sub_idx=?",
                              (chunk.blob_uuid, chunk.part_no, chunk.sub_idx)).fetchone()
        return row[0] if row else None

    def add_replica(self, chunk: ChunkRecord, ref: str, now: float, *, replaces: str | None = None) -> bool:
        """登记副本。复制期间分片已被删除、替换或已有副本时不登记，刚写入的副本交给 GC。
        replaces：同一事务里换掉的旧副本（与主副本在同一个频道），新副本登记不成时旧的保留。"""
        with self.transaction() as db:
            if replaces is not None and db.execute(
                    "DELETE FROM chunk_replicas WHERE blob_uuid=? AND part_no=? AND sub_idx=? AND blob_ref=? AND EXISTS(SELECT 1 FROM chunks c "
                    "WHERE c.blob_uuid=chunk_replicas.blob_uuid AND c.part_no=chunk_replicas.part_no AND c.sub_idx=chunk_replicas.sub_idx AND c.blob_ref=?)",
                    (chunk.blob_uuid, chunk.part_no, chunk.sub_idx, replaces, chunk.blob_ref)).rowcount:
                db.execute("INSERT INTO gc_queue(blob_ref,enqueued_at) VALUES(?,?)", (replaces, now))
            added = db.execute(
                "INSERT OR IGNORE INTO chunk_replicas(blob_uuid,part_no,sub_idx,blob_ref,created_at) "
                "SELECT blob_uuid,part_no,sub_idx,?,? FROM chunks WHERE blob_uuid=? AND part_no=? AND sub_idx=? AND blob_ref=?",
                (ref, now, chunk.blob_uuid, chunk.part_no, chunk.sub_idx, chunk.blob_ref)).rowcount == 1
            if not added:
                db.execute("INSERT INTO gc_queue(blob_ref,enqueued_at) VALUES(?,?)", (ref, now))
            return added

    def drop_replica(self, chunk: ChunkRecord, ref: str, now: float) -> bool:
        """移除一份读不出来的副本，后台会重新补一份。"""
        with self.transaction() as db:
            dropped = db.execute("DELETE FROM chunk_replicas WHERE blob_uuid=? AND part_no=? AND sub_idx=? AND blob_ref=?",
                                 (chunk.blob_uuid, chunk.part_no, chunk.sub_idx, ref)).rowcount == 1
            if dropped:
                db.execute("INSERT INTO gc_queue(blob_ref,enqueued_at) VALUES(?,?)", (ref, now))
            return dropped

    def promote_replica(self, chunk: ChunkRecord, ref: str, now: float, *, old_ref: str | None = None) -> bool:
        """把已校验的副本改成主副本，坏掉的主副本交给 GC（old_ref：换一个 Bot 来删除）。之后由后台重新补一份副本。"""
        with self.transaction() as db:
            key = (chunk.blob_uuid, chunk.part_no, chunk.sub_idx)
            if db.execute("DELETE FROM chunk_replicas WHERE blob_uuid=? AND part_no=? AND sub_idx=? AND blob_ref=?", (*key, ref)).rowcount != 1:
                return False
            if db.execute("UPDATE chunks SET blob_ref=? WHERE blob_uuid=? AND part_no=? AND sub_idx=? AND blob_ref=?",
                          (ref, *key, chunk.blob_ref)).rowcount != 1:
                # 期间主副本已被替换（重新认领）：副本保留原样。
                db.execute("INSERT INTO chunk_replicas(blob_uuid,part_no,sub_idx,blob_ref,created_at) VALUES(?,?,?,?,?)", (*key, ref, now))
                return False
            db.execute("INSERT INTO gc_queue(blob_ref,enqueued_at) VALUES(?,?)", (old_ref or chunk.blob_ref, now))
            return True

    def replace_part(self, blob_uuid: str, part_no: int, chunks: list[ChunkRecord], old_refs: list[str] | None, now: float) -> None:
        """用 chunks 替换分段 part_no。

        被替换的引用在同一事务内现查现入队：同一分段并发重传时，先完成的那批分片已不在调用方开始时读到的列表里，
        只按旧列表入队会让它们删行却不进 GC，永久留在频道里。old_refs 仅为兼容旧调用，不再使用。
        """
        del old_refs
        with self.transaction() as db:
            current = [row[0] for row in db.execute(
                "SELECT blob_ref FROM chunks WHERE blob_uuid = ? AND part_no = ?", (blob_uuid, part_no))]
            db.execute("DELETE FROM chunks WHERE blob_uuid = ? AND part_no = ?", (blob_uuid, part_no))
            keep = {c.blob_ref for c in chunks}
            for ref in current:
                if ref not in keep:
                    db.execute("INSERT INTO gc_queue(blob_ref,enqueued_at) VALUES(?,?)", (ref, now))
            db.executemany(
                "INSERT INTO chunks(blob_uuid,part_no,sub_idx,offset,plain_size,cipher_size,salt,cipher_sha256,blob_ref) "
                "VALUES(?,?,?,?,?,?,?,?,?)",
                [(c.blob_uuid, c.part_no, c.sub_idx, c.offset, c.plain_size, c.cipher_size,
                  c.salt, c.cipher_sha256, c.blob_ref) for c in chunks],
            )

    def set_fingerprint(self, blob_uuid: str, fingerprint: str | None) -> None:
        with self.transaction() as db:
            db.execute("UPDATE blobs SET fingerprint = ? WHERE uuid = ?", (fingerprint, blob_uuid))

    def finalize_blob(self, blob_uuid: str, part_order: list[int]) -> int:
        with self.transaction() as db:
            row = db.execute("SELECT status FROM blobs WHERE uuid = ?", (blob_uuid,)).fetchone()
            if row is None:
                raise BlobNotFound(blob_uuid)
            if row["status"] == "complete":
                return int(db.execute("SELECT size FROM blobs WHERE uuid = ?", (blob_uuid,)).fetchone()[0])
            existing_parts = {r[0] for r in db.execute(
                "SELECT DISTINCT part_no FROM chunks WHERE blob_uuid = ?", (blob_uuid,)
            )}
            if existing_parts != set(part_order):
                raise NotFoundError("part_order does not include exactly the uploaded parts")
            all_chunks = []
            for part in part_order:
                part_chunks = list(db.execute(
                    "SELECT * FROM chunks WHERE blob_uuid = ? AND part_no = ? ORDER BY sub_idx",
                    (blob_uuid, part),
                ))
                if not part_chunks:
                    raise NotFoundError(f"part {part} not found")
                all_chunks.extend(part_chunks)
            offset = 0
            for row in all_chunks:
                db.execute("UPDATE chunks SET offset = ? WHERE blob_uuid = ? AND part_no = ? AND sub_idx = ?",
                           (offset, blob_uuid, row["part_no"], row["sub_idx"]))
                offset += row["plain_size"]
            db.execute("UPDATE blobs SET size = ?, status = 'complete' WHERE uuid = ?", (offset, blob_uuid))
            return offset

    def enqueue_refs(self, refs: list[str], now: float) -> None:
        if not refs:
            return
        with self.transaction() as db:
            db.executemany("INSERT INTO gc_queue(blob_ref,enqueued_at) VALUES(?,?)", ((r, now) for r in refs))

    def delete_blob(self, blob_uuid: str, now: float) -> None:
        with self.transaction() as db:
            refs = [r[0] for r in db.execute("SELECT blob_ref FROM chunks WHERE blob_uuid = ?", (blob_uuid,))]
            db.executemany("INSERT INTO gc_queue(blob_ref,enqueued_at) VALUES(?,?)", ((r, now) for r in refs))
            db.execute("DELETE FROM blobs WHERE uuid = ?", (blob_uuid,))

    def get_key_row(self) -> sqlite3.Row | None:
        return self.db.execute("SELECT * FROM keys WHERE id = 1").fetchone()

    def put_key_row(self, version: int, salt: bytes, params: dict[str, int], check_blob: bytes) -> None:
        with self.transaction() as db:
            db.execute("INSERT OR REPLACE INTO keys(id,version,kdf_salt,kdf_params,check_blob) VALUES(1,?,?,?,?)",
                       (version, salt, json.dumps(params, separators=(",", ":")), check_blob))

    def update_wrapped_deks(self, rows: list[tuple[str, bytes]]) -> None:
        with self.transaction() as db:
            db.executemany("UPDATE blobs SET wrapped_dek = ? WHERE uuid = ?", ((wrapped, uuid) for uuid, wrapped in rows))
