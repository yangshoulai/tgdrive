"""收件箱使用账号存储桶下的普通目录，配置保存在 settings。"""

from __future__ import annotations

from sqlite3 import Connection
from typing import TypedDict

from .metadata import Metadata
from .objects import ObjectService


class InboxState(TypedDict):
    path: str | None
    available: bool


def _setting_key(bucket_id: int) -> str:
    return f"inbox.{bucket_id}"


def _folder_path(path: str) -> bool:
    # 为完整文件键至少预留一个字节的文件名。
    return (path.endswith("/") and not path.startswith(("/", ".tgdrive/"))
            and "//" not in path and len(path.encode("utf-8")) < 1024)


def is_unshared_folder(db: Connection, bucket_id: int, path: str) -> bool:
    # 公开文件夹的分享包含其后代，因此检查目标目录和各级上级的分享标记。
    # 路径非空分段至多 511 个，参数总数低于 SQLite 的默认上限。
    ancestors = [path[:index + 1] for index, char in enumerate(path) if char == "/"]
    marks = ",".join("?" for _ in ancestors)
    row = db.execute(
        "SELECT EXISTS(SELECT 1 FROM objects WHERE bucket_id=? AND key>=? AND key<?) "
        "AND NOT EXISTS(SELECT 1 FROM objects WHERE bucket_id=? AND public_token IS NOT NULL "
        f"AND key IN ({marks}))",
        (bucket_id, path, path + ObjectService._PREFIX_END, bucket_id, *ancestors),
    ).fetchone()
    return bool(row[0])


def inbox_state(metadata: Metadata, bucket_id: int) -> InboxState:
    db = metadata.db
    row = db.execute("SELECT value FROM settings WHERE key=?", (_setting_key(bucket_id),)).fetchone()
    path = row["value"] if row else None
    if not isinstance(path, str) or not _folder_path(path):
        return {"path": None, "available": False}
    return {"path": path, "available": is_unshared_folder(db, bucket_id, path)}


def inbox_destination(metadata: Metadata, bucket_id: int) -> str | None:
    """每次使用前复核，失效时由调用方沿用原来的默认保存位置。"""
    state = inbox_state(metadata, bucket_id)
    return state["path"] if state["available"] else None


def clear_inbox(db: Connection, bucket_id: int) -> None:
    db.execute("DELETE FROM settings WHERE key=?", (_setting_key(bucket_id),))


def set_inbox(db: Connection, bucket_id: int, path: str | None) -> InboxState:
    """在调用方的事务中检查路径并保存，目录可由目录标记或子项建立。"""
    if path is None:
        clear_inbox(db, bucket_id)
        return {"path": None, "available": False}
    if not _folder_path(path) or not is_unshared_folder(db, bucket_id, path):
        raise ValueError("请选择已存在且未公开分享的普通文件夹作为收件箱")
    db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
               (_setting_key(bucket_id), path))
    return {"path": path, "available": True}
