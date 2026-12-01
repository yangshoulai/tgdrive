"""KEK 初始化、解锁和数据库内 DEK 重新包裹。"""

from __future__ import annotations

import os
from dataclasses import dataclass

from .crypto import (
    KdfParams,
    derive_kek,
    derive_subkey,
    make_check_blob,
    open_sealed,
    seal,
    unwrap_dek,
    verify_check_blob,
    wrap_dek,
)
from .errors import NotReadyError
from .metadata import Metadata


@dataclass(frozen=True)
class RotationReport:
    old_version: int
    new_version: int
    blob_count: int


class KeyStore:
    def __init__(self, metadata: Metadata) -> None:
        self.metadata = metadata
        self._kek: bytes | None = None
        # 密钥状态与数据库版本共用一把锁，备份捕获快照时也使用它。
        self.consistency_lock = metadata._lock

    def is_initialized(self) -> bool:
        return self.metadata.get_key_row() is not None

    @property
    def unlocked(self) -> bool:
        return self._kek is not None

    def initialize(self, passphrase: str, *, kdf: KdfParams | None = None, material=None) -> None:
        with self.consistency_lock:
            if self.is_initialized():
                raise ValueError("keystore already initialized")
            salt, params, kek = material or self.initial_material(passphrase, kdf)
            self.metadata.put_key_row(1, salt, params.as_dict(), make_check_blob(kek))
            self._kek = kek

    def unlock(self, passphrase: str, *, material=None, expected=None) -> bytes:
        with self.consistency_lock:
            row = self.metadata.get_key_row()
            if row is None:
                raise NotReadyError("keystore is not initialized")
            if expected is not None and (row["version"], row["kdf_salt"]) != expected:
                raise ValueError("加密口令已更改，请重试")
            kek = material if material is not None else self.unlock_material(row, passphrase)
            self._kek = kek
            return kek

    @staticmethod
    def initial_material(passphrase: str, kdf: KdfParams | None = None):
        params = kdf or KdfParams()
        salt = os.urandom(16)
        return salt, params, derive_kek(passphrase, salt, params)

    @staticmethod
    def unlock_material(row, passphrase: str):
        import json
        kek = derive_kek(passphrase, row["kdf_salt"], KdfParams(**json.loads(row["kdf_params"])))
        verify_check_blob(kek, row["check_blob"])
        return kek

    @classmethod
    def rotation_material(cls, row, old: str, new: str, kdf: KdfParams | None = None):
        import json
        old_kek = cls.unlock_material(row, old)
        salt, params, new_kek = cls.initial_material(new, kdf or KdfParams(**json.loads(row["kdf_params"])))
        return old_kek, salt, params, new_kek

    def lock(self) -> None:
        with self.consistency_lock:
            self._kek = None

    def require_kek(self) -> bytes:
        if self._kek is None:
            raise NotReadyError("keystore is locked")
        return self._kek

    def rotate(self, old: str, new: str, *, kdf: KdfParams | None = None, material=None, expected=None) -> RotationReport:
        with self.consistency_lock:
            row = self.metadata.get_key_row()
            if row is None:
                raise NotReadyError("keystore is not initialized")
            import json
            if expected is not None and (row["version"], row["kdf_salt"]) != expected:
                raise ValueError("加密口令已更改，请重试")
            old_kek, salt, params, new_kek = material or self.rotation_material(row, old, new, kdf)
            blobs = self.metadata.db.execute("SELECT uuid, wrapped_dek FROM blobs").fetchall()
            wrapped = [(r["uuid"], wrap_dek(new_kek, unwrap_dek(old_kek, r["wrapped_dek"], r["uuid"]), r["uuid"])) for r in blobs]
            old_client_key = derive_subkey(old_kek, "client-secret")
            new_client_key = derive_subkey(new_kek, "client-secret")
            client_secrets = []
            for client in self.metadata.db.execute("SELECT access_key_id, secret_enc FROM client_keys"):
                plaintext = open_sealed(old_client_key, client["secret_enc"], client["access_key_id"])
                client_secrets.append((client["access_key_id"], seal(new_client_key, plaintext, client["access_key_id"])))
            old_bot_key = derive_subkey(old_kek, "telegram-bot-token")
            new_bot_key = derive_subkey(new_kek, "telegram-bot-token")
            bot_secrets = []
            for bot in self.metadata.db.execute("SELECT id, token_enc FROM telegram_bots"):
                aad = f"telegram-bot:{bot['id']}"
                plaintext = open_sealed(old_bot_key, bot["token_enc"], aad)
                bot_secrets.append((bot["id"], seal(new_bot_key, plaintext, aad)))
            old_offline_key = derive_subkey(old_kek, "offline-request")
            new_offline_key = derive_subkey(new_kek, "offline-request")
            # 文件助手：渠道 API Key／请求头逐行重新加密；对话留痕用随机数据密钥加密，只需重新包裹这一把密钥。
            old_ai_key, new_ai_key = derive_subkey(old_kek, "ai-channel-key"), derive_subkey(new_kek, "ai-channel-key")
            ai_secrets = []
            for channel in self.metadata.db.execute("SELECT id, secret, headers FROM ai_channels"):
                values = []
                for column in ("secret", "headers"):
                    aad = f"ai-channel:{channel['id']}:{column}"
                    sealed = channel[column]
                    values.append(None if sealed is None else seal(new_ai_key, open_sealed(old_ai_key, sealed, aad), aad))
                ai_secrets.append((*values, channel["id"]))
            trace_row = self.metadata.db.execute("SELECT value FROM settings WHERE key='assistant.trace_key'").fetchone()
            trace_key = None
            if trace_row is not None:
                import base64
                plain = open_sealed(derive_subkey(old_kek, "assistant-trace"), base64.b64decode(trace_row["value"]), "assistant-trace-key")
                trace_key = base64.b64encode(seal(derive_subkey(new_kek, "assistant-trace"), plain, "assistant-trace-key")).decode()
            # 浏览器缓存主密钥同样只重新包裹，已缓存在各设备上的数据仍可解开。
            cache_row = self.metadata.db.execute("SELECT value FROM settings WHERE key='client_cache.key'").fetchone()
            cache_key = None
            if cache_row is not None:
                import base64
                plain = open_sealed(derive_subkey(old_kek, "client-cache"), base64.b64decode(cache_row["value"]), "client-cache-key")
                cache_key = base64.b64encode(seal(derive_subkey(new_kek, "client-cache"), plain, "client-cache-key")).decode()
            # 注册 SMTP 密码和邀请码与系统口令一起轮换，避免更改口令后无法发送邮件或复制邀请链接。
            old_registration_key = derive_subkey(old_kek, "registration-secret")
            new_registration_key = derive_subkey(new_kek, "registration-secret")
            old_drop_key = derive_subkey(old_kek, "file-drop-token")
            new_drop_key = derive_subkey(new_kek, "file-drop-token")
            smtp_row = self.metadata.db.execute("SELECT value FROM settings WHERE key='registration.smtp_password'").fetchone()
            smtp_password = None
            if smtp_row is not None:
                import base64
                aad = "registration.smtp_password"
                plain = open_sealed(old_registration_key, base64.b64decode(smtp_row["value"]), aad)
                smtp_password = base64.b64encode(seal(new_registration_key, plain, aad)).decode()
            # 媒体信息提供者的密钥（TMDB 令牌、字幕站账号等）逐项重新加密，aad 是各自的 settings 键名。
            old_media_key, new_media_key = derive_subkey(old_kek, "media-provider-secret"), derive_subkey(new_kek, "media-provider-secret")
            media_secrets = []
            import base64
            for media_row in self.metadata.db.execute("SELECT key, value FROM settings WHERE key LIKE 'media.secret.%'"):
                plain = open_sealed(old_media_key, base64.b64decode(media_row["value"]), media_row["key"])
                media_secrets.append((base64.b64encode(seal(new_media_key, plain, media_row["key"])).decode(), media_row["key"]))
            # Telegram 交互机器人的 token（telegram/bot.py）与存储通道的 Bot 用同一个子密钥，aad 不同。
            interaction_token = None
            interaction_row = self.metadata.db.execute("SELECT value FROM settings WHERE key='telegram.bot.token'").fetchone()
            if interaction_row is not None:
                plain = open_sealed(old_bot_key, base64.b64decode(interaction_row["value"]), "telegram-interaction-bot")
                interaction_token = base64.b64encode(seal(new_bot_key, plain, "telegram-interaction-bot")).decode()
            # 设置项里 JSON 字段中的密文：文件助手网络搜索的 API Key、元数据备份的独立 Bot token。
            json_secrets = []
            for settings_key, field, subkey, aad in (("assistant.search", "key", "assistant-search", "assistant-search-key"),
                                                     ("backup.remote", "token", "backup-remote", "backup-remote-token")):
                json_row = self.metadata.db.execute("SELECT value FROM settings WHERE key=?", (settings_key,)).fetchone()
                try:
                    document = json.loads(json_row["value"]) if json_row is not None else None
                except ValueError:
                    document = None
                if isinstance(document, dict) and document.get(field):
                    plain = open_sealed(derive_subkey(old_kek, subkey), base64.b64decode(document[field]), aad)
                    document[field] = base64.b64encode(seal(derive_subkey(new_kek, subkey), plain, aad)).decode()
                    json_secrets.append((json.dumps(document, ensure_ascii=False, separators=(",", ":")), settings_key))
            # 所有重新包裹和 keys 更新在同一个事务里。
            with self.metadata.transaction() as db:
                db.executemany("UPDATE blobs SET wrapped_dek = ? WHERE uuid = ?", ((w, u) for u, w in wrapped))
                db.executemany("UPDATE client_keys SET secret_enc = ? WHERE access_key_id = ?",
                               ((secret, access_key) for access_key, secret in client_secrets))
                db.executemany("UPDATE telegram_bots SET token_enc = ? WHERE id = ?",
                               ((secret, bot_id) for bot_id, secret in bot_secrets))
                db.executemany("UPDATE ai_channels SET secret = ?, headers = ? WHERE id = ?", ai_secrets)
                if trace_key is not None:
                    db.execute("UPDATE settings SET value = ? WHERE key = 'assistant.trace_key'", (trace_key,))
                if cache_key is not None:
                    db.execute("UPDATE settings SET value = ? WHERE key = 'client_cache.key'", (cache_key,))
                if smtp_password is not None:
                    db.execute("UPDATE settings SET value=? WHERE key='registration.smtp_password'", (smtp_password,))
                db.executemany("UPDATE settings SET value=? WHERE key=?", media_secrets)
                db.executemany("UPDATE settings SET value=? WHERE key=?", json_secrets)
                if interaction_token is not None:
                    db.execute("UPDATE settings SET value=? WHERE key='telegram.bot.token'", (interaction_token,))
                for invite in db.execute("SELECT id,code_hash,code_enc FROM registration_invites"):
                    aad = f"invite:{invite['code_hash']}"
                    plain = open_sealed(old_registration_key, invite["code_enc"], aad)
                    db.execute("UPDATE registration_invites SET code_enc=? WHERE id=?", (seal(new_registration_key, plain, aad), invite["id"]))
                for drop in db.execute("SELECT id,token_enc FROM file_drops"):
                    aad = f"file-drop:{drop['id']}"
                    plain = open_sealed(old_drop_key, drop["token_enc"], aad)
                    db.execute("UPDATE file_drops SET token_enc=? WHERE id=?", (seal(new_drop_key, plain, aad), drop["id"]))
                # 历史任务可能很多，逐条重加密，不把所有请求体再攒到内存里。
                for task in db.execute("SELECT id,request_enc FROM offline_tasks"):
                    aad = f"offline:{task['id']}"
                    plaintext = open_sealed(old_offline_key, task["request_enc"], aad)
                    db.execute("UPDATE offline_tasks SET request_enc=? WHERE id=?", (seal(new_offline_key, plaintext, aad), task["id"]))
                from .archive_history import reseal_private_history
                reseal_private_history(db, old_kek, new_kek)
                db.execute("UPDATE keys SET version = ?, kdf_salt = ?, kdf_params = ?, check_blob = ? WHERE id = 1",
                           (row["version"] + 1, salt, json.dumps(params.as_dict(), separators=(",", ":")), make_check_blob(new_kek)))
            self._kek = new_kek
            return RotationReport(row["version"], row["version"] + 1, len(wrapped))
