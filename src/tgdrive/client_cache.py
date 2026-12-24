"""浏览器本地缓存（docs/client-cache-design.md）：文件内容由浏览器的 Service Worker 加密保存。

- 缓存主密钥 C 是随机 32 字节，用 KEK 子密钥 ``client-cache`` 包裹后存在 settings 表（``client_cache.key``），
  改加密口令时由 ``keystore.rotate`` 重新包裹，浏览器里已有的缓存不受影响。
- 普通层：会话有效时下发层级密钥 K_tier，条目密钥由浏览器从 K_tier 派生；别处删除的文件靠 ``check`` 对账清理。
- 私密层：私密授权有效时才下发层级密钥；每个条目的编号与密钥都由服务端逐个计算，只有私密区仍引用该版本时才给出。
- 手动缓存：解锁时创建任务，后续按登录会话和任务范围读取，不受私密空间锁定影响。
- 所有密钥都绑定 用户 ‖ 设备 ‖ 纪元 ‖ 密码哈希：改密码、重置纪元都会让旧缓存无法解开。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import threading
import time
from dataclasses import dataclass

from .api import UserApi
from .crypto import derive_subkey, open_sealed, seal
from .objects import MEDIA_LANGUAGE, PRIVATE_PREFIX, Scope
from .filekinds import kind_of
from .private import PrivateFiles

SETTING_KEY = "client_cache.key"
WRAP_PURPOSE = "client-cache"
WRAP_AAD = "client-cache-key"
DEVICE = re.compile(r"[A-Za-z0-9_-]{22,64}")
BATCH = 500
PRIVATE_CHECK_BATCH = 4096
SYNC_RULES = 64
SYNC_PAGE = 400


@dataclass
class CacheTask:
    user_id: int
    bucket_id: int
    device: str
    identity: tuple
    paths: tuple[str, ...]


# 本机缓存是每台设备上用户自己的选择：是否缓存、是否缓存私密文件、占用多少空间都在「设置 → 缓存设置」中设置，
# 服务端不再有管理员策略。接口仍返回固定的 policy 字段，兼容已经安装的旧版 Service Worker。
POLICY = {"enabled": True, "private_enabled": True}


def _b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode()


class CacheTaskGone(PermissionError):
    """服务端没有这个缓存任务（服务重启或任务已释放）：网页可以用当前的私密授权重新登记后继续。"""


class ClientCache:
    def __init__(self, user, private_space) -> None:
        self.user, self.private_space = user, private_space
        self.metadata = user.accounts.metadata
        self.keystore = user.accounts.keystore
        self._lock = threading.Lock()
        self._cached: tuple[bytes, bytes] | None = None
        self._tasks: dict[tuple[str, str], CacheTask] = {}

    # ---------- 主密钥与策略 ----------

    def _master(self) -> bytes:
        kek = self.keystore.require_kek()
        with self._lock:
            if self._cached is not None and self._cached[0] is kek:
                return self._cached[1]
            wrap = derive_subkey(kek, WRAP_PURPOSE)
            row = self.metadata.db.execute("SELECT value FROM settings WHERE key=?", (SETTING_KEY,)).fetchone()
            if row is None:
                key = os.urandom(32)
                with self.metadata.transaction() as db:
                    db.execute("INSERT INTO settings(key,value) VALUES(?,?)", (SETTING_KEY, base64.b64encode(seal(wrap, key, WRAP_AAD)).decode()))
            else:
                key = open_sealed(wrap, base64.b64decode(row["value"]), WRAP_AAD)
            self._cached = (kek, key)
            return key

    @staticmethod
    def policy() -> dict:
        return dict(POLICY)

    # ---------- 派生 ----------

    def _derive(self, *parts: object) -> bytes:
        message = "|".join(str(part) for part in parts).encode()
        return hmac.new(self._master(), message, hashlib.sha256).digest()

    def _identity(self, user_id: int, device: str) -> tuple:
        if not isinstance(device, str) or not DEVICE.fullmatch(device):
            raise ValueError("设备编号不合法")
        row = self.metadata.db.execute("SELECT password_hash, cache_epoch FROM users WHERE id=?", (user_id,)).fetchone()
        if row is None:
            raise ValueError("账号不存在")
        # 密码哈希只参与服务端派生，不会出现在响应里；改密码后同一设备得到不同的密钥。
        password = hashlib.sha256(row["password_hash"].encode()).hexdigest()
        return user_id, device, row["cache_epoch"], password

    def _namespace(self, user_id: int) -> str:
        # 本地存储只用这个不透明编号区分账号，不暴露账号 ID；不随设备变化，便于在同一浏览器里切换账号。
        return _b64(self._derive("ns", user_id))[:22]

    # ---------- 普通层 ----------

    def session(self, token: str, device: str) -> dict:
        scope = self.user._scope(token)
        account = self.user.accounts.account_for_session(self.user._session(token))
        return {"namespace": self._namespace(account.id), "bucket_id": scope.bucket_id, "policy": self.policy(),
                "key": _b64(self._derive("tier", "n", *self._identity(account.id, device)))}

    async def index_files(self, token: str, csrf: str, request: dict) -> dict:
        """桌面智能索引专用清单。只查普通空间元信息，不读取原件、字幕或封面字节。

        除旧版的路径分页、路径核验、修改时间增量外，可用 journal 游标获取本桶的待核对路径。"""
        scope = self.user._scope(token, csrf=csrf, mutation=True)
        root, cursor, paths, since, after = (request.get("root"), request.get("cursor", ""), request.get("paths"),
                                             request.get("since"), request.get("after"))
        if not isinstance(root, str) or not isinstance(cursor, str):
            raise ValueError("目录或游标不正确")
        root = self.user._path(root, directory=True) if root else ""
        if cursor and (not cursor.startswith(root) or cursor.endswith("/") or len(cursor) > 4096):
            raise ValueError("索引游标已失效")
        if paths is not None:
            if cursor or since is not None or not isinstance(paths, list) or not 1 <= len(paths) <= 200 \
                    or not all(isinstance(p, str) for p in paths):
                raise ValueError("每次只能核验 1 至 200 个文件")
            paths = [self.user._path(p) for p in paths]
            if any(not p.startswith(root) or p.endswith("/") for p in paths):
                raise ValueError("文件不在索引目录内")
        if since is not None:
            if cursor or type(since) not in (int, float) or not 0 <= since < 1e11:
                raise ValueError("增量索引的起点不正确")
            if after is not None and not (isinstance(after, list) and len(after) == 2 and type(after[0]) in (int, float)
                                          and isinstance(after[1], str) and after[1].startswith(root) and len(after[1]) <= 4096):
                raise ValueError("增量索引的游标已失效")
        elif after is not None:
            raise ValueError("增量索引的游标已失效")
        if "trashed" in request:
            result = {"bucket": scope.bucket_id, "files": [], "cursor": None,
                      "trashed": await self.metadata.run_in_thread(self._index_trashed, scope.bucket_id, self._etags(request["trashed"]))}
        elif "journal" in request:
            marker = request["journal"]
            if root or paths is not None or cursor or after is not None or not isinstance(marker, str) or not re.fullmatch(
                    r"0|[1-9][0-9]{0,15}\.[a-f0-9]{16}", marker):
                raise ValueError("索引变更游标不正确")
            result = await self.metadata.run_in_thread(self._index_changes, scope.bucket_id, marker)
        else:
            result = await self.metadata.run_in_thread(self._index_page, scope.bucket_id, root, cursor, paths, since, after)
        if self.user._scope(token, csrf=csrf, mutation=True).bucket_id != scope.bucket_id:
            raise PermissionError("账号已变化")
        return result

    def _index_cursor(self, bucket: int) -> str:
        row = self.metadata.db.execute("SELECT seq,nonce FROM index_changes WHERE bucket_id=? ORDER BY seq DESC LIMIT 1",
                                       (bucket,)).fetchone()
        return f"{row['seq']}.{row['nonce']}" if row else "0"

    def _index_trashed(self, bucket: int, etags: list[str]) -> list[dict]:
        """这些版本里还在普通回收站的，桌面据此保留分析结果，等待还原。不返回路径。"""
        if not etags:
            return []
        prefix = self.user.objects.TRASH_PREFIX
        rows = self.metadata.db.execute(
            f"SELECT DISTINCT etag,size,blob_uuid FROM objects WHERE bucket_id=? AND etag IN ({','.join('?' * len(etags))}) "
            "AND substr(key,1,?)=? AND blob_uuid IS NOT NULL", (bucket, *etags, len(prefix), prefix)).fetchall()
        return [{"etag": row["etag"], "size": row["size"], "source": _b64(self._derive("index-source-v1", bucket, row["blob_uuid"]))}
                for row in rows]

    def _index_changes(self, bucket: int, marker: str) -> dict:
        # 将锚点也读入同一 SQLite 快照，校验历史被截断、备份恢复或桶重建后的同号游标。
        seq = int(marker.split(".")[0])
        rows = self.metadata.db.execute("SELECT seq,nonce,key,destination FROM index_changes WHERE bucket_id=? "
                                        "AND seq>=? ORDER BY seq LIMIT 202", (bucket, seq)).fetchall()
        out = {"bucket": bucket, "files": [], "journal": marker, "changes": [], "more": False}
        if (seq and (not rows or f"{rows[0]['seq']}.{rows[0]['nonce']}" != marker)
                or not seq and rows and rows[0]["seq"] != 1):
            return {**out, "reset": True, "journal": self._index_cursor(bucket)}
        rows = rows[1:] if seq else rows
        if rows:
            last = rows[min(len(rows), 200) - 1]
            out.update(journal=f"{last['seq']}.{last['nonce']}", more=len(rows) > 200,
                       changes=[{"key": row["key"], **({"to": row["destination"], "seq": row["seq"]} if row["destination"] else {})}
                                for row in rows[:200] if row["destination"] or not row["key"].endswith("/")])
        return out

    @staticmethod
    def _index_kind(key: str, content_type: str | None) -> str:
        """桌面解析器按格式选择提取方式；kind_of 只区分筛选分组，这里细分出 PDF、EPUB、网页快照和 OOXML 三类。"""
        kind, name, mime = kind_of(key, content_type), key.lower(), (content_type or "").lower()
        if kind in ("document", "archive") and (name.endswith(".epub") or mime.startswith("application/epub")):
            return "epub"
        if kind == "archive" and name.endswith(".tessera-page.zip"):
            return "snapshot"
        if kind == "document":
            if mime == "application/pdf" or name.endswith(".pdf"):
                return "pdf"
            if name.endswith((".xlsx", ".xlsm")) or "spreadsheetml" in mime:
                return "spreadsheet"
            if name.endswith(".pptx") or "presentationml" in mime:
                return "presentation"
        return kind or "other"

    def _index_media(self, items) -> dict[str, dict]:
        """音视频另外可以取得文字的来源：文件自带的歌词、同目录同名的歌词／字幕文件、视频内置的文字字幕轨。

        只看已有的解析记录，不读取原件。刚上传还没解析的标记 parsing，桌面端稍后再核对一次。"""
        db, media = self.metadata.db, [item for item in items if kind_of(item.key, item.content_type) in ("audio", "video")]
        if not media:
            return {}
        marks = ",".join("?" * len(media))
        parsed = {row["blob_uuid"]: row for row in db.execute(
            f"SELECT blob_uuid,streams,lyrics FROM media_info WHERE blob_uuid IN ({marks})", [item.blob_uuid for item in media])}
        files = {row["id"]: row for row in db.execute(
            f"SELECT f.id,f.manual_lyrics,f.excluded_subtitles,f.fields_ready,f.state,EXISTS(SELECT 1 FROM file_media_assets a "
            f"WHERE a.metadata_id=f.id AND a.kind='lyrics') AS saved FROM file_metadata f WHERE f.id IN ({marks})",
            [item.metadata_id for item in media])}
        sidecars = self._index_sidecars(media)
        result = {}
        for item in media:
            info, record, extra = parsed.get(item.blob_uuid), files.get(item.metadata_id), {}
            audio = kind_of(item.key, item.content_type) == "audio"
            if info is None:
                if record is not None and not record["fields_ready"] and record["state"] in ("pending", "running", "retry"):
                    extra["parsing"] = True
            elif audio:
                # 与播放器一致：保存过或清空过歌词的，不再回退到文件自带的歌词。
                if info["lyrics"] and not (record and (record["saved"] or record["manual_lyrics"])):
                    extra["lyrics"] = True
            else:
                excluded = set(json.loads(record["excluded_subtitles"] or "[]")) if record else set()
                tracks = [stream["index"] for stream in json.loads(info["streams"] or "[]")
                          if stream.get("text") and f"embedded:{stream['index']}" not in excluded][:32]
                if tracks:
                    extra["tracks"] = tracks
            if item.key in sidecars:
                extra["sidecars"] = sidecars[item.key]
            if extra:
                result[item.key] = extra
        return result

    def _index_sidecars(self, media) -> dict[str, list[dict]]:
        """一批共用一条语句。各自沿 (bucket_id, key) 做前缀查找，先限 32 个候选再核验语言。"""
        result: dict[str, list[dict]] = {}
        for start in range(0, len(media), 64):
            batch = media[start:start + 64]
            args = []
            for i, item in enumerate(batch):
                directory, _, name = item.key.rpartition("/")
                stem, dot, _ = name.rpartition(".")
                if not dot or not stem:
                    continue
                prefix = (directory + "/" if directory else "") + stem + "."
                args.append((i, item.bucket_id, prefix, prefix[:-1] + "/", int(kind_of(item.key, item.content_type) == "audio")))
            if not args:
                continue
            values = ",".join(["(?,?,?,?,?)"] * len(args))
            rows = self.metadata.db.execute(f"""
                WITH wanted(i,bucket,lo,hi,audio) AS (VALUES {values})
                SELECT w.i, w.lo, o.key, o.size, o.etag
                FROM wanted w CROSS JOIN objects o
                WHERE o.bucket_id=w.bucket AND o.key IN (
                    SELECT key FROM objects WHERE bucket_id=w.bucket AND key>w.lo AND key<w.hi
                    AND instr(substr(key,length(w.lo)+1),'/')=0 AND blob_uuid IS NOT NULL
                    AND size BETWEEN 1 AND 2097152
                    AND ((w.audio=1 AND lower(substr(key,-4))='.lrc')
                      OR (w.audio=0 AND lower(substr(key,-4)) IN ('.srt','.vtt','.ass','.ssa')))
                    ORDER BY key LIMIT 32)
                ORDER BY w.i, o.key""", [value for group in args for value in group])
            for row in rows:
                language, separator, _ = row["key"][len(row["lo"]):].rpartition(".")
                if separator and not MEDIA_LANGUAGE.fullmatch(language):
                    continue
                result.setdefault(batch[row["i"]].key, []).append(
                    {"key": row["key"], "size": row["size"], "etag": row["etag"]})
        return result

    def _index_page(self, bucket, root, cursor, paths, since=None, after=None):
        # 只将同一桶普通空间内可复用的内容映射为不透明编号，不将全局 Blob 编号提供给客户端。
        db = self.metadata.db
        upper = root[:-1] + "0" if root else self.user.objects._PREFIX_END
        order = "key"
        condition, args = "key>? AND key<?", [cursor or root, upper]
        if paths is not None:
            condition = f"key IN ({','.join('?' * len(paths))})"
            args = paths
        elif since is not None:
            # objects_by_modified(bucket_id, modified_at DESC, key) 支持按时间顺序扫描。
            at, key = after if after is not None else (since, "")
            condition = "key>=? AND key<? AND modified_at>=? AND (modified_at>? OR key>?)"
            args = [root, upper, at, at, key]
            order = "modified_at,key"
        now = time.time()
        journal = self._index_cursor(bucket) if since is not None and after is None else None
        rows = db.execute(f"SELECT bucket_id,key,blob_uuid,size,etag,content_type,metadata_id,modified_at,NULL AS user_meta "
                          f"FROM objects WHERE bucket_id=? AND {condition} AND substr(key,1,9)!='.tgdrive/' "
                          f"AND substr(key,-1)!='/' AND blob_uuid IS NOT NULL ORDER BY {order} LIMIT 201", (bucket, *args)).fetchall()
        items = [self.user.objects._object(row) for row in rows[:200]]
        tags = self.user.objects.file_media_fields(items)
        covers = self.user.objects.file_thumbnail_versions(items)
        assets = {}
        ids = [item.metadata_id for item in items if item.metadata_id]
        if ids:
            for row in db.execute(f"SELECT metadata_id,id,kind,size,etag FROM file_media_assets WHERE metadata_id IN "
                                  f"({','.join('?' * len(ids))}) AND kind IN ('lyrics','subtitle') ORDER BY id", ids):
                assets.setdefault(row["metadata_id"], []).append({k: row[k] for k in ("id", "kind", "size", "etag")})
        sources = self._index_media(items)
        result = []
        for item in items:
            grid = covers.get((bucket, item.key), {}).get("grid")
            result.append({"key": item.key, "etag": item.etag, "size": item.size, "kind": self._index_kind(item.key, item.content_type),
                           "source": _b64(self._derive("index-source-v1", bucket, item.blob_uuid)),
                           "grid": grid if grid and grid.isdecimal() else None, "modified": item.modified_at,
                           "media": tags.get((bucket, item.key), {}), "assets": assets.get(item.metadata_id, []),
                           **sources.get(item.key, {})})
        more = len(rows) > 200
        if since is not None:
            last = rows[199] if more else None
            return {"files": result, "next": [last["modified_at"], last["key"]] if last else None, "now": now, "bucket": bucket,
                    **({"journal": journal} if journal is not None else {})}
        return {"files": result, "cursor": items[-1].key if more else None, "bucket": bucket}

    def check(self, token: str, etags: object) -> dict:
        """返回普通区（不含回收站、私密空间与系统区）仍在引用的版本；其余缓存由浏览器删除。"""
        scope = self.user._scope(token)
        values = self._etags(etags)
        if not values:
            return {"valid": []}
        rows = self.metadata.db.execute(
            f"SELECT DISTINCT etag FROM objects WHERE bucket_id=? AND etag IN ({','.join('?' * len(values))}) "
            "AND substr(key,1,9)!='.tgdrive/' AND substr(key,-1)!='/'", (scope.bucket_id, *values))
        return {"valid": sorted(row["etag"] for row in rows)}

    def reset(self, token: str, csrf: str) -> dict:
        session = self.user._session(token, csrf=csrf, mutation=True)
        account = self.user.accounts.account_for_session(session)
        with self.metadata.transaction() as db:
            db.execute("UPDATE users SET cache_epoch=cache_epoch+1 WHERE id=?", (account.id,))
        return {"ok": True}

    # ---------- 私密层 ----------

    def _private_account(self, token: str, access: str) -> tuple[int, int]:
        grant = self.private_space.require(token, access)
        account = self.user.accounts.account_for_session(self.user._session(token))
        if grant.user_id != account.id:
            raise PermissionError("私密授权不属于当前账号")
        return account.id, account.bucket_id

    def private_session(self, token: str, access: str, device: str, etags: object = None) -> dict:
        user_id, bucket_id = self._private_account(token, access)
        identity = self._identity(user_id, device)
        result: dict[str, object] = {"namespace": self._namespace(user_id), "key": _b64(self._derive("tier", "p", *identity)),
                                     "sync_version": 1}
        if etags is not None:
            result["keys"] = self._private_entry_keys(bucket_id, identity, etags)
        return result

    def private_keys(self, token: str, access: str, device: str, etags: object) -> dict:
        """逐个给出私密条目的编号与密钥；私密区（不含私密回收站）不再引用的版本返回 null，浏览器据此删除。"""
        user_id, bucket_id = self._private_account(token, access)
        identity = self._identity(user_id, device)
        return {"keys": self._private_entry_keys(bucket_id, identity, etags)}

    def _private_versions(self, bucket_id: int, values: list[str]) -> set[str]:
        valid = set()
        for start in range(0, len(values), BATCH):
            batch = values[start:start + BATCH]
            rows = self.metadata.db.execute(
                f"SELECT DISTINCT etag FROM objects WHERE bucket_id=? AND etag IN ({','.join('?' * len(batch))}) "
                "AND substr(key,1,?)=? AND substr(key,-1)!='/'", (bucket_id, *batch, len(PRIVATE_PREFIX), PRIVATE_PREFIX))
            valid.update(row["etag"] for row in rows)
        return valid

    async def private_check(self, token: str, access: str, etags: object) -> dict:
        """桌面端持有层级密钥，对账只需要仍被引用的版本，不需要逐项派生密钥。"""
        account = self._private_account(token, access)
        values = self._etags(etags, PRIVATE_CHECK_BATCH)
        valid = await self.metadata.run_in_thread(self._private_versions, account[1], values)
        if self._private_account(token, access) != account:
            raise PermissionError("账号已切换")
        # 每个版本都要有明确结论，客户端不得将缺失的字段视作删除指令。
        return {"checked": len(values), "valid": sorted(valid), "missing": [tag for tag in values if tag not in valid]}

    async def private_sync(self, token: str, access: str, requests: object) -> dict:
        """只读保留规则的文件清单，按请求顺序返回一段结果，锁定后不再交付。"""
        account = self._private_account(token, access)
        if not isinstance(requests, list) or not 1 <= len(requests) <= SYNC_RULES:
            raise ValueError("每次同步需要 1 至 64 条规则")
        rules = []
        for request in requests:
            if not isinstance(request, dict):
                raise ValueError("同步规则无效")
            path = PrivateFiles.path(request.get("path"))
            cursor, revision = request.get("cursor"), request.get("revision")
            if cursor is not None and (not path.endswith("/") or not isinstance(cursor, str)
                                       or not cursor.startswith(path) or cursor.endswith("/") or len(cursor) > 4096):
                raise ValueError("同步位置无效")
            if revision is not None and (not isinstance(revision, str) or not re.fullmatch("[0-9a-f]{64}", revision)):
                raise ValueError("同步版本无效")
            rules.append((path, cursor, revision))
        pages = await self.metadata.run_in_thread(self._sync_pages, account[1], rules)
        if self._private_account(token, access) != account:
            raise PermissionError("账号已切换")
        return {"pages": pages}

    def _sync_pages(self, bucket_id: int, rules: list[tuple[str, str | None, str | None]]) -> list[dict]:
        pages = []
        scanned = sent = 0
        for path, cursor, known in rules:
            # '/' 的下一个字符是 '0'。精确前缀范围利用 (bucket_id,key) 索引，避免 LIKE 通配符及逐层列目录。
            if path.endswith("/"):
                clause = "key>? AND key<? AND substr(key,-1)!='/'"
                args = (cursor or path, path[:-1] + "0")
            else:
                clause, args = "key=?", (path,)
            rows = self.metadata.db.execute(
                "SELECT bucket_id,key,blob_uuid,size,etag,content_type,metadata_id,modified_at,NULL AS user_meta "
                f"FROM objects WHERE bucket_id=? AND {clause} ORDER BY key LIMIT ?",
                (bucket_id, *args, SYNC_PAGE + 1)).fetchall()
            items = [self.user.objects._object(row) for row in rows[:SYNC_PAGE]]
            covers = self.user.objects.file_thumbnail_versions(items)
            files = []
            for item in items:
                versions = covers[(bucket_id, item.key)]
                fields = self.user.objects.thumbnail_fields(versions, versions)
                record = {"key": item.key, "etag": item.etag, "size": item.size, "content_type": item.content_type}
                if fields["thumbnails"]:
                    record.update(thumbnails=sorted(fields["thumbnails"]), thumbnail_versions=fields["thumbnail_versions"])
                files.append(record)
            after = items[-1].key if len(rows) > SYNC_PAGE else None
            digest = hashlib.sha256(json.dumps([path, cursor, after, files], ensure_ascii=False,
                                                sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            page = {"revision": digest, "next_cursor": after, "count": len(files)}
            if digest != known:
                page["objects"] = files
                sent += len(files)
            pages.append(page)
            scanned += len(files)
            if sent >= 800 or scanned >= 4000:
                break
        return pages

    def _private_entry_keys(self, bucket_id: int, identity: tuple, etags: object) -> dict:
        values = self._etags(etags)
        valid = self._private_versions(bucket_id, values)
        return {
            etag: {"id": _b64(self._derive("id", "p", *identity, etag))[:32],
                   "key": _b64(self._derive("entry", "p", *identity, etag))} if etag in valid else None
            for etag in values
        }

    @staticmethod
    def _etags(values: object, limit: int = BATCH) -> list[str]:
        if not isinstance(values, list) or len(values) > limit:
            raise ValueError(f"etags 必须是不超过 {limit} 项的列表")
        result = []
        for value in values:
            if not isinstance(value, str) or not 0 < len(value) <= 200:
                raise ValueError("etag 不合法")
            result.append(value)
        return list(dict.fromkeys(result))

    # ---------- 手动缓存任务：复用登录会话，不另发授权凭据或设置到期时间 ----------

    def start_task(self, token: str, csrf: str, access: str, device: str, task_id: str, paths: object) -> dict:
        self.user._session(token, csrf=csrf, mutation=True)
        user_id, bucket_id = self._private_account(token, access)
        if not isinstance(task_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", task_id):
            raise ValueError("缓存任务编号不合法")
        if not isinstance(paths, list) or not paths:
            raise ValueError("请选择需要缓存的文件或文件夹")
        normalized = tuple(dict.fromkeys(PrivateFiles.path(path) for path in paths))
        identity = self._identity(user_id, device)
        with self._lock:
            # 任务随网页结束移除；异常关闭遗漏的记录在下次创建时按登录会话清理。
            self._tasks = {key: task for key, task in self._tasks.items()
                           if self.user.accounts.sessions.peek(key[0]) is not None}
            self._tasks[token, task_id] = CacheTask(user_id, bucket_id, device, identity, normalized)
        return {"namespace": self._namespace(user_id), "bucket_id": bucket_id,
                "key": _b64(self._derive("tier", "p", *identity))}

    def _task(self, token: str, task_id: str) -> CacheTask:
        account = self.user.accounts.account_for_session(self.user._session(token))
        with self._lock:
            task = self._tasks.get((token, task_id))
        if task is None:
            # 任务只在内存中：服务重启后网页仍拿着旧编号，返回 410 让它重新登记，而不是当作暂时故障反复重试。
            raise CacheTaskGone("缓存任务已结束，请重新登记")
        if task.user_id != account.id or task.bucket_id != account.bucket_id:
            raise PermissionError("缓存任务不存在或已结束")
        if task.identity != self._identity(account.id, task.device):
            raise PermissionError("缓存密钥已变化，请重新加入缓存")
        return task

    def task_files(self, token: str, task_id: str):
        self._task(token, task_id)
        return CacheTaskFiles(self, token, task_id)

    def task_key(self, token: str, task_id: str, path: str, etag: str) -> dict:
        files = self.task_files(token, task_id)
        task = self._task(token, task_id)
        info = self.user.objects.head_object(files._scope(token), files._path(path))
        if info.etag != etag or info.key.endswith("/"):
            raise ValueError("文件已变化，请刷新列表后重新缓存")
        return {"key": _b64(self._derive("entry", "p", *task.identity, etag))}

    def finish_task(self, token: str, task_id: str) -> dict:
        self.user._session(token)
        with self._lock:
            self._tasks.pop((token, task_id), None)
        return {"ok": True}


class CacheTaskFiles(UserApi):
    """仅供 Worker 补齐指定范围的缓存；不可用于私密预览或任何写入操作。"""

    def __init__(self, cache: ClientCache, token: str, task_id: str):
        super().__init__(cache.user.accounts, cache.user.objects, cache.user.clients)
        self.cache, self.token, self.task_id = cache, token, task_id

    def _path(self, path, *, directory=False):
        key = PrivateFiles.path(path, directory=directory)
        task = self.cache._task(self.token, self.task_id)
        if not any(key == root or root.endswith("/") and key.startswith(root) for root in task.paths):
            raise PermissionError("文件超出已选定的缓存范围")
        return key

    def _scope(self, token, *, csrf=None, mutation=False):
        if mutation or token != self.token:
            raise PermissionError("缓存任务仅允许读取已选定的文件")
        task = self.cache._task(token, self.task_id)
        return Scope(task.bucket_id, PRIVATE_PREFIX, perms="ro", private_access=True,
                     authorize=lambda: self.cache._task(token, self.task_id))

    async def content(self, token, path, start=0, end=None, *, background=False):
        info, stream = await super().content(token, path, start, end, background=background)
        async def guarded():
            try:
                async for chunk in stream:
                    self.cache._task(token, self.task_id)
                    yield chunk
            finally:
                await stream.aclose()
        return info, guarded()
