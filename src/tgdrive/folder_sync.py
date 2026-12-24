"""桌面端文件夹同步的服务器接口（docs/folder-sync-design.md §9）。

桌面端用「本地、云端、上次一致时的基线」三方对比决定动作，这里提供：完整清单、变更后的当前状态、
按版本移到回收站。所有写入都带版本条件，过期的请求不会改动别的电脑刚写入的文件。
只处理普通空间；私密空间与系统区的路径由 ``normalize_user_path`` 拒绝。
"""

from __future__ import annotations

import asyncio
import re
import secrets
import time
from dataclasses import replace

from .api import normalize_user_path

PAGE = 500
CHANGES = 1000
JOURNAL = re.compile(r"0|[1-9][0-9]{0,15}\.[a-f0-9]{16}")


class FolderSync:
    TRASH_LIMIT = 1000
    # 事件流：没有通知时也隔这么久核对一次，同时作为心跳；一次操作的多条变更合并成一个通知。
    EVENT_IDLE = 25.0
    EVENT_MERGE = 0.3
    EVENT_STREAMS = 16

    def __init__(self, user) -> None:
        self.user = user
        self.objects = user.objects
        self.metadata = user.accounts.metadata
        self._waiters: dict[int, set] = {}
        self._closed = False
        self.objects.on_change = self._notify

    # ---------- 读取 ----------

    @staticmethod
    def _root(value: object) -> str:
        if not isinstance(value, str) or not value:
            raise ValueError("请选择云端文件夹")
        return normalize_user_path(value, directory=True)

    @staticmethod
    def _entry(row) -> dict[str, object]:
        if row["key"].endswith("/"):
            return {"key": row["key"]}
        return {"key": row["key"], "size": row["size"], "etag": row["etag"], "modified": row["modified_at"],
                "fingerprint": row["fingerprint"]}

    _FIELDS = ("SELECT o.key,o.size,o.etag,o.modified_at,b.fingerprint FROM objects o "
               "LEFT JOIN blobs b ON b.uuid=o.blob_uuid WHERE o.bucket_id=? AND ")

    def _cursor(self, bucket: int) -> str:
        row = self.metadata.db.execute("SELECT seq,nonce FROM index_changes WHERE bucket_id=? ORDER BY seq DESC LIMIT 1",
                                       (bucket,)).fetchone()
        return f"{row['seq']}.{row['nonce']}" if row else "0"

    async def listing(self, token: str, csrf: str, request: dict) -> dict[str, object]:
        """同步目录下的全部文件与文件夹标记，按路径分页。第一页附带变更游标：桌面端读完后从它回放，不会漏掉读取期间的改动。"""
        scope = self.user._scope(token, csrf=csrf, mutation=True)
        root, cursor = self._root(request.get("root")), request.get("cursor", "")
        if not isinstance(cursor, str) or (cursor and not cursor.startswith(root)) or len(cursor) > 4096:
            raise ValueError("清单游标已失效")
        return await self.metadata.run_in_thread(self._listing, scope.bucket_id, root, cursor)

    def _listing(self, bucket: int, root: str, cursor: str) -> dict[str, object]:
        journal = None if cursor else self._cursor(bucket)
        rows = self.metadata.db.execute(
            self._FIELDS + f"o.key{'>' if cursor else '>='}? AND o.key<? ORDER BY o.key LIMIT ?",
            (bucket, cursor or root, root + self.objects._PREFIX_END, PAGE + 1)).fetchall()
        more = len(rows) > PAGE
        rows = rows[:PAGE]
        return {"bucket": bucket, "entries": [self._entry(row) for row in rows], "cursor": rows[-1]["key"] if more else None,
                **({"journal": journal} if journal is not None else {})}

    async def changes(self, token: str, csrf: str, request: dict) -> dict[str, object]:
        """游标之后有变化的路径及其当前状态；不存在的路径在 gone 里。

        reset 表示游标已失效，需要重新读取完整清单。其中 rewound 说明数据库回到了过去（从备份恢复）：
        云端的「旧版本」不代表有人改过文件，桌面端必须放弃基线，按首次同步合并。"""
        scope = self.user._scope(token, csrf=csrf, mutation=True)
        root, marker = self._root(request.get("root")), request.get("journal")
        if not isinstance(marker, str) or not JOURNAL.fullmatch(marker):
            raise ValueError("变更游标不正确")
        return await self.metadata.run_in_thread(self._changes, scope.bucket_id, root, marker)

    def _changes(self, bucket: int, root: str, marker: str) -> dict[str, object]:
        db = self.metadata.db
        # 游标与当前状态取自同一个快照，否则可能漏掉两次读取之间的改动。
        db.execute("BEGIN")
        try:
            seq = int(marker.split(".")[0])
            rows = db.execute("SELECT seq,nonce,key FROM index_changes WHERE bucket_id=? AND seq>=? ORDER BY seq LIMIT ?",
                              (bucket, seq, CHANGES + 2)).fetchall()
            valid = bool(rows) and f"{rows[0]['seq']}.{rows[0]['nonce']}" == marker if seq else not rows or rows[0]["seq"] == 1
            if not valid:
                first = db.execute("SELECT min(seq) FROM index_changes WHERE bucket_id=?", (bucket,)).fetchone()[0]
                # 早于最旧一条：只是记录被裁剪。其他情况是序号或随机数对不上，说明历史不同。
                trimmed = first is not None and seq < first
                return {"bucket": bucket, "reset": True, "rewound": not trimmed}
            rows = rows[1:] if seq else rows
            more = len(rows) > CHANGES
            rows = rows[:CHANGES]
            last = rows[-1] if rows else None
            keys = sorted({row["key"] for row in rows if row["key"].startswith(root)})
            entries = []
            for start in range(0, len(keys), 400):
                part = keys[start:start + 400]
                entries += [self._entry(row) for row in db.execute(
                    self._FIELDS + f"o.key IN ({','.join('?' * len(part))}) ORDER BY o.key", (bucket, *part))]
            found = {entry["key"] for entry in entries}
            return {"bucket": bucket, "journal": f"{last['seq']}.{last['nonce']}" if last else marker, "more": more,
                    "entries": entries, "gone": [key for key in keys if key not in found]}
        finally:
            db.rollback()

    # ---------- 变更通知 ----------

    def _notify(self, bucket: int) -> None:
        """可能在工作线程里调用。只唤醒等待的连接，有没有变化以游标为准。"""
        for loop, event in list(self._waiters.get(bucket, ())):
            try:
                loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass  # 事件循环已经结束

    def close(self) -> None:
        """服务停止时结束全部事件流，否则会一直等这些长连接断开。"""
        self._closed = True
        for bucket in list(self._waiters):
            self._notify(bucket)

    async def events(self, token: str):
        """有变化时通知桌面端来取，不含路径。每次唤醒都重新核对登录，会话失效后连接随即结束。"""
        bucket = self.user._scope(token).bucket_id
        waiters = self._waiters.setdefault(bucket, set())
        if len(waiters) >= self.EVENT_STREAMS:
            raise ValueError("同步连接过多")
        event = asyncio.Event()
        waiter = (asyncio.get_running_loop(), event)
        waiters.add(waiter)
        try:
            last = await self.metadata.run_in_thread(self._cursor, bucket)
            yield {"type": "ready"}
            while not self._closed:
                try:
                    await asyncio.wait_for(event.wait(), self.EVENT_IDLE)
                    if not self._closed:
                        await asyncio.sleep(self.EVENT_MERGE)
                except TimeoutError:
                    pass
                event.clear()
                try:
                    if self.user._scope(token).bucket_id != bucket:
                        return
                except Exception:
                    return
                now = await self.metadata.run_in_thread(self._cursor, bucket)
                yield {"type": "ping"} if now == last else {"type": "change"}
                last = now
        finally:
            waiters.discard(waiter)
            if not waiters and self._waiters.get(bucket) is waiters:
                del self._waiters[bucket]

    # ---------- 按版本移到回收站 ----------

    async def trash(self, token: str, csrf: str, request: dict) -> dict[str, object]:
        """items：[{path, etag}]，只删除当前版本相符的文件。folder：本地整个删掉的文件夹。

        文件夹里的全部文件都在 items 中且版本相符时，作为一个回收站条目整体移走，便于整体还原；
        否则逐个处理相符的文件，文件夹保留。items 为空时只删除空文件夹。"""
        scope = self.user._scope(token, csrf=csrf, mutation=True)
        items, folder = request.get("items", []), request.get("folder")
        if (not isinstance(items, list) or len(items) > self.TRASH_LIMIT or not all(
                isinstance(item, dict) and isinstance(item.get("path"), str) and isinstance(item.get("etag"), str) and item["etag"]
                for item in items) or folder is not None and not isinstance(folder, str)):
            raise ValueError("删除清单不正确")
        expected = {normalize_user_path(item["path"]): item["etag"] for item in items}
        if len(expected) != len(items) or any(path.endswith("/") for path in expected):
            raise ValueError("删除清单不正确")
        folder = normalize_user_path(folder, directory=True) if folder is not None else None
        if folder is None and not expected or folder is not None and any(not path.startswith(folder) for path in expected):
            raise ValueError("删除清单不正确")
        try:
            return await self.metadata.run_in_thread(self._trash, scope, expected, folder)
        finally:
            self.objects._changed(scope.bucket_id)

    def _trash(self, scope, expected: dict[str, str], folder: str | None) -> dict[str, object]:
        with self.metadata.transaction() as db:
            if folder is not None:
                rows = db.execute("SELECT key,etag,size FROM objects WHERE bucket_id=? AND key>=? AND key<?",
                                  (scope.bucket_id, folder, folder + self.objects._PREFIX_END)).fetchall()
                if not rows:
                    return {"folder": "gone", "results": [{"path": path, "status": "gone"} for path in expected]}
                files = {row["key"]: row["etag"] for row in rows if not row["key"].endswith("/")}
                if all(expected.get(key) == etag for key, etag in files.items()):
                    self._move_to_trash(db, scope, folder, sum(row["size"] or 0 for row in rows), len(rows))
                    return {"folder": "trashed", "results": [
                        {"path": path, "status": "trashed" if path in files else "gone"} for path in expected]}
            results = []
            for path, etag in expected.items():
                row = db.execute("SELECT etag,size FROM objects WHERE bucket_id=? AND key=?", (scope.bucket_id, path)).fetchone()
                if row is None:
                    results.append({"path": path, "status": "gone"})
                elif row["etag"] != etag:
                    results.append({"path": path, "status": "conflict"})
                else:
                    self._move_to_trash(db, scope, path, int(row["size"] or 0), 1)
                    results.append({"path": path, "status": "trashed"})
            return {**({"folder": "kept"} if folder is not None else {}), "results": results}

    def _move_to_trash(self, db, scope, key: str, size: int, count: int) -> None:
        """移动与回收站记录在同一个事务里：中途失败时文件仍在原处，不会留下找不到的条目。"""
        entry = f"{int(time.time() * 1000)}-{secrets.token_hex(3)}"
        target, internal = self.objects._trash_key(entry, key), replace(scope, prefix="")
        folder = key.endswith("/")
        self.objects._move(internal, key, target, "overwrite", False)
        if folder and not db.execute("SELECT 1 FROM objects WHERE bucket_id=? AND key=?", (scope.bucket_id, target)).fetchone():
            self.objects._write_directory_marker(internal, target)
        db.execute("INSERT INTO trash(id,bucket_id,original_path,is_folder,size,item_count,deleted_at) VALUES(?,?,?,?,?,?,?)",
                   (entry, scope.bucket_id, key, int(folder), size, count, time.time()))
