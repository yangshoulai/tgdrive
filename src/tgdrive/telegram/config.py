"""Telegram Bot 与私有频道的加密配置存储。"""

from __future__ import annotations

import logging
import re
import time

from ..blobstore import BlobStore
from ..crypto import derive_subkey, open_sealed, seal
from ..errors import NotFoundError, NotReadyError
from ..keystore import KeyStore
from ..metadata import Metadata
from .client import TelegramAuthError, TelegramClient, TelegramError, TelegramNotFoundError
from .places import bot_of, places
from .pool import BotPool, BotState, PoolBot
from .store import TelegramBlobStore


log = logging.getLogger(__name__)


class TelegramBotConfigStore:
    """保存 Bot token 的密文，列表接口永远不返回 token。"""

    def __init__(self, metadata: Metadata, keystore: KeyStore) -> None:
        self.metadata, self.keystore = metadata, keystore

    def _key(self) -> bytes:
        return derive_subkey(self.keystore.require_kek(), "telegram-bot-token")

    @staticmethod
    def _validate(name: str, token: str, channel_id: str) -> None:
        if not re.fullmatch(r"[^\s]{1,80}", name):
            raise ValueError("Bot 名称不合法")
        if not re.fullmatch(r"\d{6,20}:[A-Za-z0-9_-]{20,}", token):
            raise ValueError("Bot token 格式不合法")
        if not re.fullmatch(r"-100\d{5,20}|@[A-Za-z0-9_]{5,32}", channel_id):
            raise ValueError("私有频道 ID 应为 -100 开头的数字或 @频道用户名")

    def create(self, name: str, token: str, channel_id: str) -> dict[str, object]:
        self._validate(name, token, channel_id)
        now = time.time()
        with self.metadata.transaction() as db:
            cursor = db.execute(
                "INSERT INTO telegram_bots(name,token_enc,channel_id,status,created_at) VALUES(?,?,?,'active',?)",
                (name, b"", channel_id, now),
            )
            bot_id = int(cursor.lastrowid)
            encrypted = seal(self._key(), token.encode(), f"telegram-bot:{bot_id}")
            db.execute("UPDATE telegram_bots SET token_enc=? WHERE id=?", (encrypted, bot_id))
        return {"id": bot_id, "name": name, "channel_id": channel_id, "status": "active", "created_at": now}

    def list(self) -> list[dict[str, object]]:
        rows = self.metadata.db.execute(
            "SELECT id,name,channel_id,status,created_at,last_check_at,last_check_status "
            "FROM telegram_bots ORDER BY id"
        ).fetchall()
        return [dict(row) for row in rows]

    def record_chat(self, bot_id: int, chat: object) -> str | None:
        """记下 getChat 返回的数字频道 ID，用来判断两个通道是不是同一个频道（places.py）。"""
        value = chat.get("id") if hasattr(chat, "get") else None
        if type(value) is not int:
            return None
        with self.metadata.transaction() as db:
            db.execute("UPDATE telegram_bots SET chat_id=? WHERE id=?", (str(value), bot_id))
        return str(value)

    def storage_usage(self) -> dict[str, dict[str, int]]:
        """按通道对应的 Bot 汇总已记录的加密分片，复用短期缓存，不访问 Telegram。"""
        def read():
            rows = self.metadata.db.execute(
                "WITH refs AS (SELECT cipher_size, "
                "CASE WHEN json_valid(blob_ref) THEN CAST(json_extract(blob_ref,'$.bot') AS TEXT) END AS bot_id, "
                "CASE WHEN json_valid(blob_ref) THEN json_extract(blob_ref,'$.v') END AS version FROM "
                "(SELECT blob_ref,cipher_size FROM chunks UNION ALL SELECT r.blob_ref,c.cipher_size FROM chunk_replicas r "
                "JOIN chunks c ON c.blob_uuid=r.blob_uuid AND c.part_no=r.part_no AND c.sub_idx=r.sub_idx)) "
                "SELECT bot_id,COUNT(*) AS chunk_count,COALESCE(SUM(cipher_size),0) AS stored_bytes "
                "FROM refs WHERE version=1 AND bot_id IS NOT NULL GROUP BY bot_id")
            return {row["bot_id"]: {"chunk_count": int(row["chunk_count"]), "stored_bytes": int(row["stored_bytes"])}
                    for row in rows}
        return self.metadata.cached_read(("telegram-storage-usage",), read)

    def record_check(self, bot_id: int, status: str) -> None:
        with self.metadata.transaction() as db:
            db.execute("UPDATE telegram_bots SET last_check_at=?, last_check_status=? WHERE id=?", (time.time(), status, bot_id))

    async def check(self, bot_id: int, client: TelegramClient | None = None) -> dict[str, object]:
        """依次检查 token、频道访问权限与发消息权限，并把结果写入 last_check_*。"""
        row = self.metadata.db.execute("SELECT channel_id FROM telegram_bots WHERE id=?", (bot_id,)).fetchone()
        if row is None:
            raise NotFoundError("Bot 不存在")
        client = client or TelegramClient(self.token(bot_id))
        try:
            me = await client.get_me()
            self.record_chat(bot_id, await client.get_chat(row["channel_id"]))
            member = await client.get_chat_member(row["channel_id"], int(me["id"]))
            if member.get("status") not in ("administrator", "creator"):
                status = "Bot 不是该频道的管理员"
            elif member.get("status") == "administrator" and member.get("can_post_messages") is False:
                status = "Bot 没有在频道中发布消息的权限"
            else:
                status = "ok"
        except TelegramAuthError:
            status = "token 无效，或 Bot 已被移出频道"
        except TelegramNotFoundError:
            status = "找不到该频道，请确认频道 ID 且 Bot 已加入频道"
        except TelegramError as exc:
            status = f"Telegram 返回错误：{exc}"
        except OSError as exc:
            status = f"无法连接 Telegram：{exc}"
        self.record_check(bot_id, status)
        return {"id": bot_id, "ok": status == "ok", "status": status}

    def token(self, bot_id: int) -> str:
        row = self.metadata.db.execute("SELECT token_enc FROM telegram_bots WHERE id=?", (bot_id,)).fetchone()
        if row is None:
            raise NotFoundError("Bot 不存在")
        return open_sealed(self._key(), row["token_enc"], f"telegram-bot:{bot_id}").decode()

    def set_status(self, bot_id: int, status: str) -> None:
        if status not in ("active", "disabled"):
            raise ValueError("Bot 状态不合法")
        with self.metadata.transaction() as db:
            cursor = db.execute("UPDATE telegram_bots SET status=? WHERE id=?", (status, bot_id))
            if cursor.rowcount != 1:
                raise NotFoundError("Bot 不存在")


class ConfiguredBlobStore(BlobStore):
    """根据配置把新写入切换到 Telegram，同时兼容已有本地 Blob。"""

    def __init__(self, metadata: Metadata, keystore: KeyStore, local: BlobStore,
                 config: TelegramBotConfigStore) -> None:
        self.metadata, self.keystore, self.local, self.config = metadata, keystore, local, config
        self._telegram: TelegramBlobStore | None = None
        self._signature: tuple[tuple[int, str, str], ...] | None = None
        # 同一个 Bot 两次发送之间的最短间隔（秒），由「下载与资源」配置；重建 Bot 池时沿用。
        self.bot_interval = 1.0

    def set_bot_interval(self, seconds: float) -> None:
        self.bot_interval = max(0.0, seconds)
        if self._telegram is not None:
            self._telegram.pool.min_interval = self.bot_interval

    def _build(self) -> TelegramBlobStore | None:
        """读写共用一个缓存的 Bot 池：停用的 Bot 仍用于读取和删除，但不参与上传。

        只有 Bot 配置（ID、状态、频道）变化时才重新解密 token 并重建客户端，
        因此 file_path 缓存与失败退避状态能跨请求保留。
        """
        if not self.keystore.unlocked:
            # 系统锁定后不再在内存中保留 Bot token。
            self._telegram, self._signature = None, None
            return None
        bots = self.config.list()
        if not bots:
            return None
        signature = tuple((int(row["id"]), str(row["status"]), str(row["channel_id"])) for row in bots)
        if self._telegram is not None and self._signature == signature:
            return self._telegram
        pool_bots: list[PoolBot] = []
        for row in bots:
            token = self.config.token(int(row["id"]))
            state = BotState.ENABLED if row["status"] == "active" else BotState.DISABLED
            pool_bots.append(PoolBot(str(row["id"]), TelegramClient(token), row["channel_id"], state))
        self._telegram, self._signature = TelegramBlobStore(BotPool(pool_bots, min_interval=self.bot_interval)), signature
        return self._telegram

    _telegram_bot_id = staticmethod(bot_of)

    # Telegram 每次下载请求都有固定开销：按 8 MiB 读取，一个 16 MiB 分片只需 2 次请求。
    TELEGRAM_READ_WINDOW = 8 * 1024 * 1024

    def read_window(self, ref: str) -> int:
        return self.TELEGRAM_READ_WINDOW if self._telegram_bot_id(ref) is not None else 1024 * 1024

    def pool(self) -> BotPool | None:
        """当前的 Bot 池；未配置通道或系统锁定时为 None。"""
        store = self._build()
        return None if store is None else store.pool

    def location(self, ref: str) -> str:
        """分片所在的存储通道，用来判断一次失败是不是影响整个通道。"""
        bot_id = self._telegram_bot_id(ref)
        return "local" if bot_id is None else f"bot:{bot_id}"

    def places(self) -> dict[str, str | None]:
        return places(self.metadata.db)

    async def resolve_places(self) -> bool:
        """向 Telegram 查询还没有核实的频道 ID；全部查到时返回 True。Bot 自己查不到（已停用或失效）时换别的 Bot 查，公开用户名都能查到。"""
        pool = self.pool()
        if pool is None:
            return False
        for bot_id, place in self.places().items():
            if place is not None or bot_id not in pool.bots:
                continue
            channel = pool.get(bot_id).channel_id
            for asker in [bot_id, *(other for other in pool.enabled_ids() if other != bot_id)]:
                try:
                    if self.config.record_chat(int(bot_id), await pool.get(asker).client.get_chat(channel)):
                        break
                except (TelegramError, OSError) as exc:
                    log.info("暂时没能核实存储通道的频道：%s", type(exc).__name__)
        return all(self.places().values())

    def copy_targets(self, ref: str) -> frozenset[str]:
        """可以保存第二份的 Bot：已启用、频道已核实，并且不是主副本所在的频道。主副本的频道没有核实时不复制。"""
        return self.targets_from(self._telegram_bot_id(ref))

    def targets_from(self, bot_id: str | None) -> frozenset[str]:
        """同 copy_targets，按主副本所在的 Bot 查；None 是本机存储。"""
        pool = self.pool()
        if pool is None:
            return frozenset()
        known = self.places()
        place = "local" if bot_id is None else known.get(bot_id)
        return frozenset() if place is None else frozenset(item for item in pool.enabled_ids() if known.get(item) not in (None, place))

    async def put_copy(self, key: str, data: bytes, ref: str, *, avoid: frozenset[str] = frozenset(), failures: dict[str, Exception] | None = None) -> str:
        """把 ref 的同一份密文写到另一个频道，返回副本引用。avoid 是现在不能写的 Bot；failures 收集各 Bot 写入失败的原因。"""
        store, targets = self._build(), self.copy_targets(ref) - avoid
        if store is None or not targets:
            raise NotReadyError("没有另一个可用的频道来保存副本")
        return await store.put(key, data, exclude=frozenset(store.pool.bots) - targets, failures=failures)

    def bot_runtime(self) -> dict[str, dict[str, object]]:
        """返回当前进程中各 Bot 的退避状态，不包含 token 或频道内容。"""
        store = self._build()
        return {} if store is None else store.pool.snapshot()

    def _write_store(self) -> BlobStore:
        store = self._build()
        return store if store is not None and store.pool.enabled_ids() else self.local

    def writes_to_telegram(self) -> bool:
        return self._write_store() is not self.local

    async def put(self, key: str, data: bytes) -> str:
        return await self._write_store().put(key, data)

    async def get(self, ref: str, start: int | None = None, end: int | None = None) -> bytes:
        bot_id = self._telegram_bot_id(ref)
        if bot_id is not None:
            store = self._build()
            if store is None:
                raise NotReadyError("读取 Telegram Blob 需要解锁并保留对应 Bot 配置")
            return await store.get(ref, start, end)
        return await self.local.get(ref, start, end)

    async def delete(self, ref: str) -> None:
        bot_id = self._telegram_bot_id(ref)
        if bot_id is not None:
            store = self._build()
            if store is None:
                raise NotReadyError("删除 Telegram Blob 需要解锁并保留对应 Bot 配置")
            await store.delete(ref)
            return
        await self.local.delete(ref)
