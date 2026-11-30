"""有界的压缩与解压任务历史。执行器与授权只留在内存。"""

from __future__ import annotations

import json
import logging
import secrets
import time
from contextlib import nullcontext

from .crypto import derive_subkey, open_sealed, seal
from .errors import IntegrityError, NotReadyError

HISTORY_KEEP = 7 * 86400
HISTORY_LIMIT = 50
MAX_RECIPE_BYTES = 3 * 1024 * 1024
ACTIVE = ("queued", "running")
RETRYABLE = ("interrupted",)
log = logging.getLogger(__name__)


def _aad(job_id: str, user_id: int, bucket_id: int) -> str:
    return f"archive-job:{user_id}:{bucket_id}:{job_id}"


def reseal_private_history(db, old_kek: bytes, new_kek: bytes) -> None:
    old_key = derive_subkey(old_kek, "archive-history")
    new_key = derive_subkey(new_kek, "archive-history")
    for row in db.execute("SELECT id,user_id,bucket_id,body,recipe FROM archive_jobs WHERE private=1"):
        aad = _aad(row["id"], row["user_id"], row["bucket_id"])
        body = seal(new_key, open_sealed(old_key, row["body"], aad), aad)
        recipe_aad = aad + ":recipe"
        recipe = row["recipe"]
        if recipe is not None:
            recipe = seal(new_key, open_sealed(old_key, recipe, recipe_aad), recipe_aad)
        db.execute("UPDATE archive_jobs SET body=?,recipe=? WHERE id=?", (body, recipe, row["id"]))


class ArchiveHistory:
    def __init__(self, metadata, keystore):
        self.metadata, self.keystore = metadata, keystore
        self.process = secrets.token_hex(16)
        self._pruned_at = 0.0

    @staticmethod
    def _encode(data) -> bytes:
        return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    def _encrypt(self, body, private, aad):
        if private:
            key = derive_subkey(self.keystore.require_kek(), "archive-history")
            return seal(key, body, aad)
        return body

    def _prune_owner(self, db, user_id):
        db.execute("DELETE FROM archive_jobs WHERE user_id=? AND id IN (SELECT id FROM archive_jobs WHERE user_id=? "
                   "AND (finished_at IS NOT NULL OR process<>?) ORDER BY updated_at DESC,id DESC LIMIT -1 OFFSET ?)",
                   (user_id, user_id, self.process, HISTORY_LIMIT))

    def create(self, *, job_id, user_id, bucket_id, private, status, created_at, data, recipe):
        now = time.time()
        recipe = self._encode(recipe) if recipe is not None else None
        if recipe is not None and len(recipe) > MAX_RECIPE_BYTES:
            recipe = None
        with self.keystore.consistency_lock if private else nullcontext():
            aad = _aad(job_id, user_id, bucket_id)
            body = self._encrypt(self._encode(data), private, aad)
            if recipe is not None:
                recipe = self._encrypt(recipe, private, aad + ":recipe")
            with self.metadata.transaction() as db:
                if now - self._pruned_at >= 3600:
                    db.execute("DELETE FROM archive_jobs WHERE updated_at<? AND (finished_at IS NOT NULL OR process<>?)",
                               (now - HISTORY_KEEP, self.process))
                self._prune_owner(db, user_id)
                inserted = db.execute("INSERT INTO archive_jobs(id,user_id,bucket_id,private,process,status,created_at,updated_at,body,recipe) "
                                      "SELECT ?,?,?,?,?,?,?,?,?,? FROM users WHERE id=? AND bucket_id=? AND status='active'",
                                      (job_id, user_id, bucket_id, int(private), self.process, status, created_at, now, body, recipe,
                                       user_id, bucket_id))
                if inserted.rowcount != 1:
                    raise PermissionError("账号或存储桶已不可用")
            if now - self._pruned_at >= 3600:
                self._pruned_at = now
        return now, recipe is not None

    def update(self, *, job_id, user_id, bucket_id, private, status, finished_at, data):
        now = time.time()
        with self.keystore.consistency_lock if private else nullcontext():
            try:
                body = self._encrypt(self._encode(data), private, _aad(job_id, user_id, bucket_id))
            except NotReadyError:
                if finished_at is None:
                    return None
                # 系统锁定时无法更新私密详情，仍可标记已停止，保留上一份加密摘要。
                body = None
            with self.metadata.transaction() as db:
                db.execute("UPDATE archive_jobs SET status=?,updated_at=?,finished_at=?,body=COALESCE(?,body) "
                           "WHERE id=? AND process=? AND finished_at IS NULL",
                           (status, now, finished_at, body, job_id, self.process))
                if finished_at is not None:
                    self._prune_owner(db, user_id)
        return now

    def records(self, user_id, bucket_id, private, *, ids=None, include_recipe=False):
        records = []
        with self.keystore.consistency_lock if private else nullcontext():
            key = derive_subkey(self.keystore.require_kek(), "archive-history") if private else None
            cutoff = time.time() - HISTORY_KEEP
            args = (user_id, bucket_id, int(private), self.process, user_id, self.process, cutoff, HISTORY_LIMIT)
            fields = "id,status,process,updated_at,finished_at,body,recipe IS NOT NULL AS has_recipe"
            if include_recipe:
                fields += ",recipe"
            sql = (f"SELECT {fields} FROM archive_jobs WHERE user_id=? AND bucket_id=? AND private=? AND "
                   "((process=? AND finished_at IS NULL) OR id IN (SELECT id FROM archive_jobs WHERE user_id=? "
                   "AND (finished_at IS NOT NULL OR process<>?) AND updated_at>=? ORDER BY updated_at DESC,id DESC LIMIT ?))")
            if ids is not None:
                sql += " AND id IN (" + ",".join("?" for _ in ids) + ")"
                args += tuple(ids)
            rows = self.metadata.db.execute(sql + " ORDER BY created_at DESC,id DESC", args).fetchall()
            for row in rows:
                status = row["status"]
                # 仍在执行的任务由 ArchiveService 的内存对象覆盖；只有历史可见时没有执行器。
                if status in ACTIVE:
                    status = "interrupted"
                try:
                    aad = _aad(row["id"], user_id, bucket_id)
                    body = row["body"] if key is None else open_sealed(key, row["body"], aad)
                    data = json.loads(body)
                    view = {**data, "status": status, "checkpoint_at": row["updated_at"],
                            "finished_at": row["finished_at"], "can_retry": status in RETRYABLE and bool(row["has_recipe"])}
                    recipe = None
                    if include_recipe and row["has_recipe"]:
                        recipe = row["recipe"] if key is None else open_sealed(key, row["recipe"], aad + ":recipe")
                        recipe = json.loads(recipe)
                except (IntegrityError, ValueError, KeyError, TypeError):
                    log.warning("跳过无法读取的归档任务历史")
                    continue
                if status == "failed":
                    view["error"] = "任务未完成，可到文件页检查来源和保存位置。"
                records.append((view, recipe))
        return records
