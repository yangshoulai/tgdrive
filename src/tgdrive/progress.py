"""观看与阅读进度：同一账号在各台设备上接着看。

按内容版本（ETag）记录，移动、改名后仍然有效；内容改变就是新的文件，不沿用旧位置。
- ``position``／``total``：视频与长音频为秒，PDF 为页码，EPUB 为「章节 + 章内比例」。position 为 0 表示看完或已移除，
  保留这条记录是为了让其他设备知道，不再跳回旧位置。
- 各设备的时钟可能不同，客户端只说「多久以前」（age 秒），由服务器换算成自己的时间；较早的记录不能覆盖较新的。
- 只接受普通空间里确实存在的内容：私密空间的进度只留在页面内存里，不上传。
"""

from __future__ import annotations

import math
import time

from .errors import NotFoundError

LIMIT = 1000        # 每个账号最多保留的条数，超出时丢掉最早的
BATCH = 300         # 一次最多提交的条数


def _number(value: object, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0 or value > 1e9:
        raise ValueError(f"{name}不正确")
    return float(value)


class ViewProgress:
    def __init__(self, metadata) -> None:
        self.metadata = metadata

    @staticmethod
    def _etag(value: object) -> str:
        if not isinstance(value, str) or not 1 <= len(value) <= 128:
            raise ValueError("文件版本不正确")
        return value

    def save(self, bucket_id: int, items: object, *, now: float | None = None) -> int:
        if not isinstance(items, list) or not 1 <= len(items) <= BATCH:
            raise ValueError(f"每次可以保存 1–{BATCH} 条进度")
        now = time.time() if now is None else now
        rows = []
        for item in items:
            if not isinstance(item, dict):
                raise ValueError("进度格式不正确")
            position, total = _number(item.get("position"), "进度"), _number(item.get("total"), "总长度")
            rows.append((self._etag(item.get("etag")), min(position, total), total, now - _number(item.get("age", 0), "时间")))
        saved = 0
        with self.metadata.transaction() as db:
            for etag, position, total, at in rows:
                saved += db.execute(
                    "INSERT INTO view_progress(bucket_id,etag,position,total,updated_at) SELECT ?,?,?,?,? "
                    "WHERE EXISTS(SELECT 1 FROM objects WHERE bucket_id=? AND etag=? AND substr(key,1,9)!='.tgdrive/') "
                    "ON CONFLICT(bucket_id,etag) DO UPDATE SET position=excluded.position,total=excluded.total,updated_at=excluded.updated_at "
                    "WHERE excluded.updated_at>=view_progress.updated_at", (bucket_id, etag, position, total, at, bucket_id, etag)).rowcount
            db.execute("DELETE FROM view_progress WHERE bucket_id=? AND etag IN (SELECT etag FROM view_progress WHERE bucket_id=? "
                       "ORDER BY updated_at DESC LIMIT -1 OFFSET ?)", (bucket_id, bucket_id, LIMIT))
        return saved

    def get(self, bucket_id: int, etag: str) -> dict[str, float]:
        row = self.metadata.db.execute("SELECT position,total,updated_at FROM view_progress WHERE bucket_id=? AND etag=?",
                                       (bucket_id, self._etag(etag))).fetchone()
        if row is None:
            raise NotFoundError("没有观看记录")
        return {"position": row["position"], "total": row["total"], "age": max(0.0, time.time() - row["updated_at"])}

    def unfinished(self, bucket_id: int) -> list:
        """没看完的内容，最近看的在前；同一内容有多个文件时只取路径最靠前的一个。"""
        return self.metadata.db.execute(
            "SELECT o.*,p.position AS progress_position,p.total AS progress_total,p.updated_at AS progress_at FROM view_progress p JOIN objects o "
            "ON o.bucket_id=p.bucket_id AND o.key=(SELECT MIN(x.key) FROM objects x WHERE x.bucket_id=p.bucket_id AND x.etag=p.etag AND substr(x.key,1,9)!='.tgdrive/') "
            "WHERE p.bucket_id=? AND p.position>0 ORDER BY p.updated_at DESC LIMIT 200", (bucket_id,)).fetchall()
