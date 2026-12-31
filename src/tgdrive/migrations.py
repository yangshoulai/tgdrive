"""数据库迁移：每个版本一个函数，只增不改。

已发布版本的语句不能修改；新字段追加一个 `_to_<版本>` 函数，`SCHEMA_VERSION` 随之提升。
"""

from __future__ import annotations

import base64
import json
import secrets
import time


def _schema(db, script: str) -> None:
    # executescript 会隐式提交，必须逐条执行以保持迁移原子性。
    for statement in script.split(";"):
        if statement.strip():
            db.execute(statement)


def _to_1(db) -> None:
    _schema(db, """
        CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS keys(
            id INTEGER PRIMARY KEY CHECK(id = 1), version INTEGER NOT NULL,
            kdf_salt BLOB NOT NULL, kdf_params TEXT NOT NULL, check_blob BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS blobs(
            uuid TEXT PRIMARY KEY, size INTEGER, chunk_size INTEGER NOT NULL,
            frame_size INTEGER NOT NULL, wrapped_dek BLOB NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('uploading','complete')),
            refcount INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chunks(
            blob_uuid TEXT NOT NULL REFERENCES blobs(uuid) ON DELETE CASCADE,
            part_no INTEGER NOT NULL, sub_idx INTEGER NOT NULL, offset INTEGER,
            plain_size INTEGER NOT NULL, cipher_size INTEGER NOT NULL,
            salt BLOB NOT NULL, cipher_sha256 TEXT NOT NULL, blob_ref TEXT NOT NULL,
            PRIMARY KEY(blob_uuid, part_no, sub_idx)
        );
        CREATE INDEX IF NOT EXISTS chunks_by_offset ON chunks(blob_uuid, offset);
        CREATE TABLE IF NOT EXISTS gc_queue(
            id INTEGER PRIMARY KEY, blob_ref TEXT NOT NULL, enqueued_at REAL NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT
        );
        """
    )
    db.execute("PRAGMA user_version = 2")


def _to_3(db) -> None:
    _schema(db, """
        CREATE TABLE IF NOT EXISTS buckets(
            id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
            owner_user_id INTEGER, quota_bytes INTEGER,
            used_bytes INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS objects(
            bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
            key TEXT NOT NULL, blob_uuid TEXT REFERENCES blobs(uuid),
            size INTEGER NOT NULL, etag TEXT NOT NULL, content_type TEXT,
            user_meta TEXT, modified_at REAL NOT NULL,
            PRIMARY KEY(bucket_id, key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS objects_by_bucket_key ON objects(bucket_id, key);
        CREATE TABLE IF NOT EXISTS uploads(
            upload_id TEXT PRIMARY KEY, bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
            key TEXT NOT NULL, blob_uuid TEXT NOT NULL REFERENCES blobs(uuid), content_type TEXT,
            user_meta TEXT, created_at REAL NOT NULL, last_activity REAL NOT NULL,
            completed_at REAL, result_etag TEXT
        );
        CREATE TABLE IF NOT EXISTS upload_parts(
            upload_id TEXT NOT NULL REFERENCES uploads(upload_id) ON DELETE CASCADE,
            part_no INTEGER NOT NULL CHECK(part_no BETWEEN 1 AND 10000),
            size INTEGER NOT NULL, md5 TEXT NOT NULL, uploaded_at REAL NOT NULL,
            PRIMARY KEY(upload_id, part_no)
        );
        """
    )
    db.execute("PRAGMA user_version = 3")


def _to_4(db) -> None:
    _schema(db, """
        CREATE TABLE IF NOT EXISTS clients(
            id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT,
            owner_user_id INTEGER, status TEXT NOT NULL CHECK(status IN ('active','disabled')),
            created_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS client_keys(
            access_key_id TEXT PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
            secret_enc BLOB NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','disabled')),
            created_at REAL NOT NULL, last_used_at REAL
        );
        CREATE TABLE IF NOT EXISTS client_grants(
            client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
            bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
            prefix TEXT NOT NULL DEFAULT '', perms TEXT NOT NULL CHECK(perms IN ('ro','rw')),
            PRIMARY KEY(client_id,bucket_id,prefix)
        );
        """
    )
    db.execute("PRAGMA user_version = 4")


def _to_5(db) -> None:
    _schema(db, """
        CREATE TABLE IF NOT EXISTS users(
            id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
            password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','user')),
            status TEXT NOT NULL CHECK(status IN ('active','disabled')),
            bucket_id INTEGER REFERENCES buckets(id), created_at REAL NOT NULL, last_login_at REAL
        );
        CREATE INDEX IF NOT EXISTS users_by_bucket ON users(bucket_id);
        CREATE TABLE IF NOT EXISTS audit_log(
            id INTEGER PRIMARY KEY, ts REAL NOT NULL, actor_type TEXT NOT NULL,
            actor TEXT, action TEXT NOT NULL, target TEXT, ip TEXT, ok INTEGER NOT NULL, detail TEXT
        );
        """
    )
    db.execute("PRAGMA user_version = 5")


def _to_6(db) -> None:
    _schema(db, """
        CREATE TABLE IF NOT EXISTS telegram_bots(
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            token_enc BLOB NOT NULL,
            channel_id TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active','disabled')),
            created_at REAL NOT NULL,
            last_check_at REAL,
            last_check_status TEXT
        );
        CREATE INDEX IF NOT EXISTS telegram_bots_by_status ON telegram_bots(status);
        """
    )
    db.execute("PRAGMA user_version = 6")


def _to_7(db) -> None:
    # 公开链接令牌跟随对象行：移动时保留，删除时随行消失，覆盖写入由对象服务继承。
    _schema(db, """
        ALTER TABLE objects ADD COLUMN public_token TEXT;
        ALTER TABLE objects ADD COLUMN public_at REAL;
        CREATE UNIQUE INDEX IF NOT EXISTS objects_by_public_token
            ON objects(public_token) WHERE public_token IS NOT NULL
        """
    )
    db.execute("PRAGMA user_version = 7")


def _to_8(db) -> None:
    # 分享有效期、访问密码（Argon2id 哈希）与下载次数；回收站条目。
    _schema(db, """
        ALTER TABLE objects ADD COLUMN public_expires_at REAL;
        ALTER TABLE objects ADD COLUMN public_password TEXT;
        ALTER TABLE objects ADD COLUMN public_downloads INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE IF NOT EXISTS trash(
            id TEXT PRIMARY KEY,
            bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
            original_path TEXT NOT NULL,
            is_folder INTEGER NOT NULL,
            size INTEGER NOT NULL,
            item_count INTEGER NOT NULL,
            deleted_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS trash_by_bucket ON trash(bucket_id, deleted_at)
        """
    )
    db.execute("PRAGMA user_version = 8")


def _to_9(db) -> None:
    # 秒传：Blob 的内容指纹（见 fingerprint.py），以及分段上传时各分段的块哈希。
    # 旧版本写入的 Blob 没有指纹，不参与秒传命中。
    _schema(db, """
        ALTER TABLE blobs ADD COLUMN fingerprint TEXT;
        ALTER TABLE upload_parts ADD COLUMN leaves BLOB;
        CREATE INDEX IF NOT EXISTS blobs_by_fingerprint ON blobs(fingerprint) WHERE fingerprint IS NOT NULL
        """
    )
    db.execute("PRAGMA user_version = 9")


def _to_10(db) -> None:
    # “保持登录”会话：只保存令牌的哈希，到期后自动清理。
    _schema(db, """
        CREATE TABLE IF NOT EXISTS sessions(
            token_hash TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            csrf_token TEXT NOT NULL,
            expires_at REAL NOT NULL,
            created_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions(user_id)
        """
    )
    db.execute("PRAGMA user_version = 10")


def _to_11(db) -> None:
    _schema(db, """
        CREATE INDEX IF NOT EXISTS objects_admin_page ON objects(modified_at DESC,bucket_id DESC,key DESC)
            WHERE substr(key,-1)!='/' AND substr(key,1,9)!='.tgdrive/';
        CREATE INDEX IF NOT EXISTS objects_public_bucket ON objects(bucket_id,key) WHERE public_token IS NOT NULL;
        CREATE INDEX IF NOT EXISTS client_keys_by_client ON client_keys(client_id,access_key_id);
        CREATE INDEX IF NOT EXISTS trash_page ON trash(bucket_id,deleted_at DESC,id DESC);
        CREATE INDEX IF NOT EXISTS audit_failed_page ON audit_log(id DESC) WHERE ok=0;
        CREATE INDEX IF NOT EXISTS audit_archive_age ON audit_log(ts,id);
        CREATE INDEX IF NOT EXISTS uploads_activity ON uploads(last_activity) WHERE completed_at IS NULL;
        CREATE INDEX IF NOT EXISTS uploads_completed ON uploads(completed_at) WHERE completed_at IS NOT NULL
        """
    )
    db.execute("PRAGMA user_version = 11")


def _to_12(db) -> None:
    # 缩略图按 Blob 保存并加密（密钥由该 Blob 的 DEK 派生）；variant='none' 表示已尝试但无法生成。
    # 迁移时系统尚未解锁，旧版存在 user_meta 里的明文缩略图先移到 thumbnail_legacy，
    # 解锁后由维护任务或首次读取加密转入 thumbnails 并删除明文。
    _schema(db, """
        CREATE TABLE IF NOT EXISTS thumbnails(
            blob_uuid TEXT NOT NULL REFERENCES blobs(uuid) ON DELETE CASCADE,
            variant TEXT NOT NULL CHECK(variant IN ('thumb','poster','none')),
            mime TEXT NOT NULL, data BLOB NOT NULL, created_at REAL NOT NULL,
            PRIMARY KEY(blob_uuid, variant)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS thumbnail_legacy(
            blob_uuid TEXT PRIMARY KEY REFERENCES blobs(uuid) ON DELETE CASCADE,
            data BLOB NOT NULL
        ) WITHOUT ROWID
        """
    )
    rows = db.execute("SELECT bucket_id, key, blob_uuid, user_meta FROM objects "
                      "WHERE user_meta LIKE '%tgdrive-thumbnail%'").fetchall()
    for row in rows:
        meta = json.loads(row["user_meta"] or "{}")
        encoded = meta.pop("tgdrive-thumbnail", None)
        if encoded and row["blob_uuid"]:
            try:
                db.execute("INSERT OR IGNORE INTO thumbnail_legacy(blob_uuid, data) VALUES(?, ?)",
                           (row["blob_uuid"], base64.b64decode(encoded)))
            except (ValueError, TypeError):
                pass
        db.execute("UPDATE objects SET user_meta=? WHERE bucket_id=? AND key=?",
                   (json.dumps(meta, separators=(",", ":")), row["bucket_id"], row["key"]))
    db.execute("PRAGMA user_version = 12")


def _to_13(db) -> None:
    _schema(db, """
        CREATE TABLE IF NOT EXISTS private_spaces(
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            password_hash TEXT NOT NULL,
            idle_seconds INTEGER NOT NULL DEFAULT 300 CHECK(idle_seconds IN (60,300,900,1800)),
            created_at REAL NOT NULL
        )
    """)
    db.execute("PRAGMA user_version = 13")


def _to_14(db) -> None:
    _schema(db, """
        CREATE TABLE IF NOT EXISTS offline_tasks(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
            key TEXT NOT NULL, source_host TEXT NOT NULL, method TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('http','hls')), request_enc BLOB NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('queued','running','stopped','interrupted','completed','failed')),
            upload_id TEXT, size INTEGER, received INTEGER NOT NULL DEFAULT 0,
            stored_bytes INTEGER NOT NULL DEFAULT 0, segments_done INTEGER NOT NULL DEFAULT 0,
            segments_total INTEGER NOT NULL DEFAULT 0, duration REAL,
            processed_seconds REAL NOT NULL DEFAULT 0, error TEXT,
            created_at REAL NOT NULL, updated_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS offline_owner_page ON offline_tasks(user_id,id DESC);
        CREATE INDEX IF NOT EXISTS offline_queue ON offline_tasks(status,id);
        CREATE INDEX IF NOT EXISTS offline_upload ON offline_tasks(upload_id) WHERE upload_id IS NOT NULL
    """)
    db.execute("PRAGMA user_version = 14")


def _to_15(db) -> None:
    columns = {row[1] for row in db.execute("PRAGMA table_info(offline_tasks)")}
    if "platform" not in columns:
        db.execute("ALTER TABLE offline_tasks ADD COLUMN platform TEXT CHECK(platform IN ('x','youtube'))")
    if "phase" not in columns:
        db.execute("ALTER TABLE offline_tasks ADD COLUMN phase TEXT")
    db.execute("PRAGMA user_version = 15")


def _to_16(db) -> None:
    # 离线任务累计的实际运行时间（不含排队与等待恢复），用于完成后展示用时和平均速度。
    columns = {row[1] for row in db.execute("PRAGMA table_info(offline_tasks)")}
    if "elapsed_seconds" not in columns:
        db.execute("ALTER TABLE offline_tasks ADD COLUMN elapsed_seconds REAL NOT NULL DEFAULT 0")
    db.execute("PRAGMA user_version = 16")


def _to_17(db) -> None:
    # 凭据仅保存公钥，用户句柄是随机值；私密密码和文件加密方式保持原有约定。
    columns = {row[1] for row in db.execute("PRAGMA table_info(private_spaces)")}
    if "webauthn_user_handle" not in columns:
        db.execute("ALTER TABLE private_spaces ADD COLUMN webauthn_user_handle BLOB")
    _schema(db, """
        CREATE TABLE IF NOT EXISTS private_passkeys(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES private_spaces(user_id) ON DELETE CASCADE,
            credential_id BLOB NOT NULL UNIQUE,
            public_key BLOB NOT NULL,
            sign_count INTEGER NOT NULL CHECK(sign_count>=0),
            rp_id TEXT NOT NULL,
            name TEXT NOT NULL,
            transports TEXT NOT NULL DEFAULT '[]',
            backup_eligible INTEGER NOT NULL DEFAULT 0,
            backed_up INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL,
            last_used_at REAL
        );
        CREATE INDEX IF NOT EXISTS private_passkeys_user ON private_passkeys(user_id,id)
    """)
    db.execute("PRAGMA user_version = 17")


def _to_18(db) -> None:
    # 统一账号凭据，保留私密文件和闲置设置；旧凭据确认登录密码后才启用登录。
    columns = {row[1] for row in db.execute("PRAGMA table_info(users)")}
    if "webauthn_user_handle" not in columns:
        db.execute("ALTER TABLE users ADD COLUMN webauthn_user_handle BLOB")
    db.execute("UPDATE users SET webauthn_user_handle=(SELECT p.webauthn_user_handle FROM private_spaces p "
               "WHERE p.user_id=users.id) WHERE webauthn_user_handle IS NULL")
    _schema(db, """
        CREATE TABLE IF NOT EXISTS account_passkeys(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            credential_id BLOB NOT NULL UNIQUE,
            public_key BLOB NOT NULL,
            sign_count INTEGER NOT NULL CHECK(sign_count>=0),
            rp_id TEXT NOT NULL,
            name TEXT NOT NULL,
            transports TEXT NOT NULL DEFAULT '[]',
            backup_eligible INTEGER NOT NULL DEFAULT 0,
            backed_up INTEGER NOT NULL DEFAULT 0,
            login_enabled INTEGER NOT NULL DEFAULT 1 CHECK(login_enabled IN (0,1)),
            created_at REAL NOT NULL,
            last_used_at REAL
        );
        CREATE INDEX IF NOT EXISTS account_passkeys_user ON account_passkeys(user_id,id)
    """)
    db.execute("INSERT INTO account_passkeys(id,user_id,credential_id,public_key,sign_count,rp_id,name,"
               "transports,backup_eligible,backed_up,login_enabled,created_at,last_used_at) "
               "SELECT id,user_id,credential_id,public_key,sign_count,rp_id,name,transports,backup_eligible,"
               "backed_up,0,created_at,last_used_at FROM private_passkeys")
    db.execute("DROP TABLE private_passkeys")
    columns = {row[1] for row in db.execute("PRAGMA table_info(private_spaces)")}
    for column in ("password_hash", "webauthn_user_handle"):
        if column in columns:
            db.execute(f"ALTER TABLE private_spaces DROP COLUMN {column}")
    db.execute("PRAGMA user_version = 18")


def _to_19(db) -> None:
    # 账号资料：昵称与头像。登录名仍是 users.username，新账号要求邮箱；旧的非邮箱用户名保留，登录后引导改为邮箱。
    columns = {row[1] for row in db.execute("PRAGMA table_info(users)")}
    if "nickname" not in columns:
        db.execute("ALTER TABLE users ADD COLUMN nickname TEXT")
    _schema(db, """
        CREATE TABLE IF NOT EXISTS user_avatars(
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            mime TEXT NOT NULL,
            data BLOB NOT NULL,
            updated_at REAL NOT NULL
        )
    """)
    db.execute("PRAGMA user_version = 19")


def _to_20(db) -> None:
    # 文件助手（docs/assistant-design.md §14）：模型渠道、对话留痕、调用日志。正文类字段一律为加密 BLOB。
    _schema(db, """
        CREATE TABLE IF NOT EXISTS ai_channels(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('openai','anthropic')),
            base_url TEXT NOT NULL,
            secret BLOB,
            headers BLOB,
            enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
            concurrency INTEGER NOT NULL DEFAULT 4,
            timeout INTEGER NOT NULL DEFAULT 120,
            synced_at REAL,
            sync_note TEXT,
            last_error TEXT,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ai_models(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            channel_id INTEGER NOT NULL REFERENCES ai_channels(id) ON DELETE CASCADE,
            model TEXT NOT NULL,
            display_name TEXT,
            source TEXT NOT NULL CHECK(source IN ('auto','manual')),
            enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
            tools TEXT NOT NULL DEFAULT 'unknown' CHECK(tools IN ('unknown','yes','no')),
            context_window INTEGER,
            max_output INTEGER,
            removed_upstream INTEGER NOT NULL DEFAULT 0,
            sort INTEGER NOT NULL DEFAULT 0,
            tested_at REAL,
            test_note TEXT,
            created_at REAL NOT NULL,
            UNIQUE(channel_id, model)
        );
        CREATE TABLE IF NOT EXISTS ai_user_policy(
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            enabled INTEGER,
            max_level TEXT CHECK(max_level IN ('read','write','danger')),
            daily_tokens INTEGER,
            notice_ack_at REAL
        );
        CREATE TABLE IF NOT EXISTS assistant_conversations(
            id TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            title BLOB,
            scope_root TEXT NOT NULL,
            model_id INTEGER,
            archived INTEGER NOT NULL DEFAULT 0,
            messages INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            hidden_at REAL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS assistant_conversations_by_user ON assistant_conversations(user_id, updated_at DESC, id);
        CREATE INDEX IF NOT EXISTS assistant_conversations_by_age ON assistant_conversations(updated_at);
        CREATE TABLE IF NOT EXISTS assistant_runs(
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
            model_id INTEGER,
            prompt_version TEXT,
            status TEXT NOT NULL,
            stop_reason TEXT,
            steps INTEGER NOT NULL DEFAULT 0,
            tool_calls INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            started_at REAL NOT NULL,
            ended_at REAL
        );
        CREATE INDEX IF NOT EXISTS assistant_runs_by_conversation ON assistant_runs(conversation_id, started_at);
        CREATE INDEX IF NOT EXISTS assistant_runs_by_status ON assistant_runs(status);
        CREATE TABLE IF NOT EXISTS assistant_messages(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
            run_id TEXT,
            seq INTEGER NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('user','assistant','tool','event')),
            tool_name TEXT,
            body BLOB NOT NULL,
            created_at REAL NOT NULL,
            UNIQUE(conversation_id, seq)
        );
        CREATE TABLE IF NOT EXISTS assistant_actions(
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
            run_id TEXT,
            user_id INTEGER NOT NULL,
            session_hash TEXT NOT NULL,
            kind TEXT NOT NULL,
            tool_name TEXT,
            status TEXT NOT NULL,
            count INTEGER NOT NULL DEFAULT 0,
            payload BLOB NOT NULL,
            result BLOB,
            undo BLOB,
            compacted INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL,
            expires_at REAL NOT NULL,
            decided_at REAL,
            finished_at REAL
        );
        CREATE INDEX IF NOT EXISTS assistant_actions_by_status ON assistant_actions(status, expires_at);
        CREATE INDEX IF NOT EXISTS assistant_actions_by_conversation ON assistant_actions(conversation_id, created_at);
        CREATE TABLE IF NOT EXISTS assistant_collections(
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('collection','snapshot')),
            source TEXT,
            rule BLOB,
            urls BLOB NOT NULL,
            count INTEGER NOT NULL,
            created_at REAL NOT NULL,
            expires_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS assistant_collections_by_expiry ON assistant_collections(expires_at);
        CREATE TABLE IF NOT EXISTS assistant_usage(
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            day TEXT NOT NULL,
            model_id INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            runs INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(user_id, day, model_id)
        );
        CREATE TABLE IF NOT EXISTS assistant_calls(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL CHECK(kind IN ('model','tool','fetch','sync','test')),
            run_id TEXT,
            conversation_id TEXT,
            user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
            actor TEXT,
            channel_id INTEGER,
            model_id INTEGER,
            tool_name TEXT,
            action_id TEXT,
            host TEXT,
            started_at REAL NOT NULL,
            duration_ms INTEGER,
            ttfb_ms INTEGER,
            status TEXT NOT NULL,
            http_status INTEGER,
            error_code TEXT,
            error TEXT,
            input_tokens INTEGER,
            output_tokens INTEGER,
            cached_tokens INTEGER,
            upstream_id TEXT,
            items INTEGER
        );
        CREATE INDEX IF NOT EXISTS assistant_calls_by_time ON assistant_calls(started_at DESC, id);
        CREATE INDEX IF NOT EXISTS assistant_calls_by_channel ON assistant_calls(channel_id, started_at DESC);
        CREATE INDEX IF NOT EXISTS assistant_calls_by_user ON assistant_calls(user_id, started_at DESC)
    """)
    db.execute("PRAGMA user_version = 20")


def _to_21(db) -> None:
    # 文件助手 P5（docs/assistant-design.md §19）：模型目录、渠道模型的目录信息与价格、对话访问模式。
    _schema(db, """
        CREATE TABLE IF NOT EXISTS ai_catalog(
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            name TEXT,
            family TEXT,
            context_window INTEGER,
            max_output INTEGER,
            input_price REAL,
            output_price REAL,
            cache_price REAL,
            capabilities TEXT NOT NULL DEFAULT '{}',
            knowledge TEXT,
            released TEXT,
            source TEXT NOT NULL,
            updated_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ai_catalog_by_model ON ai_catalog(model)
    """)
    for table, column, definition in (
            ("ai_models", "catalog_id", "TEXT"), ("ai_models", "input_price", "REAL"), ("ai_models", "output_price", "REAL"),
            ("ai_models", "capabilities", "TEXT NOT NULL DEFAULT '{}'"),
            ("ai_models", "manual_fields", "TEXT NOT NULL DEFAULT '[]'"),
            ("ai_user_policy", "full_access", "INTEGER"),
            ("assistant_conversations", "access_mode", "TEXT NOT NULL DEFAULT 'approval'")):
        if column not in {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
            db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
    db.execute("PRAGMA user_version = 21")


def _to_22(db) -> None:
    # 文件助手对话附件（docs/assistant-design.md §22.5）：对象存于 .tgdrive/assistant/<id>/，这里登记归属与对话。
    _schema(db, """
        CREATE TABLE IF NOT EXISTS assistant_attachments(
            id TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            bucket_id INTEGER NOT NULL,
            key TEXT NOT NULL,
            name TEXT NOT NULL,
            size INTEGER NOT NULL,
            content_type TEXT,
            conversation_id TEXT,
            message_seq INTEGER,
            created_at REAL NOT NULL,
            bound_at REAL
        );
        CREATE INDEX IF NOT EXISTS assistant_attachments_by_user ON assistant_attachments(user_id, conversation_id);
        CREATE INDEX IF NOT EXISTS assistant_attachments_by_conversation ON assistant_attachments(conversation_id, message_seq)
    """)
    db.execute("PRAGMA user_version = 22")


def _to_23(db) -> None:
    # 缩略图分规格存放：thumb（列表小图）仍加密存在这里；grid（网格）与 poster（预览封面）存为
    # 系统区对象 .tgdrive/thumbnails/<blob>/<规格>，这里只记录所在存储桶与键（data 为空）。
    # CHECK 约束要加入 grid，只能重建表；旧的 poster 由维护任务分批转存到对象。
    _schema(db, """
        CREATE TABLE thumbnails_v23(
            blob_uuid TEXT NOT NULL REFERENCES blobs(uuid) ON DELETE CASCADE,
            variant TEXT NOT NULL CHECK(variant IN ('thumb','grid','poster','none')),
            mime TEXT NOT NULL, data BLOB NOT NULL, created_at REAL NOT NULL,
            bucket_id INTEGER, object_key TEXT,
            PRIMARY KEY(blob_uuid, variant)
        ) WITHOUT ROWID;
        INSERT INTO thumbnails_v23(blob_uuid,variant,mime,data,created_at)
            SELECT blob_uuid,variant,mime,data,created_at FROM thumbnails;
        DROP TABLE thumbnails;
        ALTER TABLE thumbnails_v23 RENAME TO thumbnails;
        CREATE INDEX IF NOT EXISTS thumbnails_by_object ON thumbnails(bucket_id, object_key) WHERE object_key IS NOT NULL
    """)
    db.execute("PRAGMA user_version = 23")


def _to_24(db) -> None:
    # 缩略图地址按内容版本（ETag）而不是路径标识，移动或改名后浏览器缓存仍然有效；读取时按桶与 ETag 找到可访问的文件。
    _schema(db, "CREATE INDEX IF NOT EXISTS objects_by_etag ON objects(bucket_id, etag)")
    db.execute("PRAGMA user_version = 24")


def _to_25(db) -> None:
    # 私密对话（docs/assistant-design.md §24）：模型是否允许私密对话、用户策略与单独的说明确认；
    # 私密对话本身只在内存中，调用日志只记 private 标记，不关联对话。
    for table, column, definition in (
            ("ai_models", "private_ok", "INTEGER NOT NULL DEFAULT 0"),
            ("ai_user_policy", "private", "INTEGER"),
            ("ai_user_policy", "private_notice_ack_at", "REAL"),
            ("assistant_calls", "private", "INTEGER NOT NULL DEFAULT 0")):
        if column not in {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
            db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
    db.execute("PRAGMA user_version = 25")


def _to_26(db) -> None:
    # 浏览器本地缓存（docs/client-cache-design.md）：纪元参与缓存密钥派生，「重置所有设备的缓存」只需加一。
    if "cache_epoch" not in {row[1] for row in db.execute("PRAGMA table_info(users)")}:
        db.execute("ALTER TABLE users ADD COLUMN cache_epoch INTEGER NOT NULL DEFAULT 0")
    db.execute("PRAGMA user_version = 26")


def _to_27(db) -> None:
    # 邀请码单次使用；账号删除后仍保留 used_at，不能再次核销。
    _schema(db, """
        CREATE TABLE IF NOT EXISTS registration_invites(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            code_hash TEXT NOT NULL UNIQUE,
            code_enc BLOB NOT NULL,
            quota_bytes INTEGER,
            expires_at REAL NOT NULL,
            created_at REAL NOT NULL,
            created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
            used_at REAL,
            used_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
            revoked_at REAL
        )
    """)
    db.execute("PRAGMA user_version = 27")


def _to_28(db) -> None:
    # 统一对话（文件助手设计 §37）：涉及私密空间的对话持久化，标记后锁定时需解锁才能查看。
    columns = {row[1] for row in db.execute("PRAGMA table_info(assistant_conversations)")}
    if "private" not in columns:
        db.execute("ALTER TABLE assistant_conversations ADD COLUMN private INTEGER NOT NULL DEFAULT 0")
    if "private_at" not in columns:
        db.execute("ALTER TABLE assistant_conversations ADD COLUMN private_at REAL")
    db.execute("PRAGMA user_version = 28")


def _to_29(db) -> None:
    # 私密空间闲置锁定改为 5–120 分钟，不再提供 1 分钟：旧的 1 分钟设置改为最短的 5 分钟。
    db.execute("UPDATE private_spaces SET idle_seconds=300 WHERE idle_seconds<300")
    db.execute("PRAGMA user_version = 29")


def _to_30(db) -> None:
    # 删除与移动的索引：释放 Blob 时按 blob_uuid 查引用（含删除 blobs 行时的外键检查）、
    # 移动时查同一路径的下载任务。缺少它们时每删一个文件都要扫描整个桶或整张表。
    _schema(db, """
        CREATE INDEX IF NOT EXISTS objects_by_blob ON objects(blob_uuid);
        CREATE INDEX IF NOT EXISTS uploads_by_blob ON uploads(blob_uuid);
        CREATE INDEX IF NOT EXISTS offline_by_key ON offline_tasks(bucket_id, key)
    """)
    db.execute("PRAGMA user_version = 30")


def _to_31(db) -> None:
    # v29 扩展了可选闲置时间，但旧表的 CHECK 仍只允许 30 分钟以内；重建表并保留已有设置。
    _schema(db, """
        CREATE TABLE private_spaces_v31(
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            idle_seconds INTEGER NOT NULL DEFAULT 1800 CHECK(idle_seconds IN (300,900,1800,3600,5400,7200)),
            created_at REAL NOT NULL
        );
        INSERT INTO private_spaces_v31(user_id,idle_seconds,created_at)
            SELECT user_id,idle_seconds,created_at FROM private_spaces;
        DROP TABLE private_spaces;
        ALTER TABLE private_spaces_v31 RENAME TO private_spaces
    """)
    db.execute("PRAGMA user_version = 31")


def _to_32(db) -> None:
    # 图片／视频的显示尺寸按内容（Blob）记录：上传时由浏览器读取、离线下载转封装时从 moov 取得、首次预览或播放时补记。
    # 播放器据此一开始就按视频比例打开窗口（不再先按 16:9、再按缩略图、最后按视频比例变换几次大小），预览头部显示分辨率。
    columns = {row[1] for row in db.execute("PRAGMA table_info(blobs)")}
    for column in ("media_width", "media_height"):
        if column not in columns:
            db.execute(f"ALTER TABLE blobs ADD COLUMN {column} INTEGER")
    db.execute("PRAGMA user_version = 32")


def _to_33(db) -> None:
    # 离线下载「立即下载」：插队的任务按 priority 从大到小最先调度（0 为普通排队）。部分索引只覆盖插队过的少量任务，
    # 调度器不必对全部排队任务排序。
    columns = {row[1] for row in db.execute("PRAGMA table_info(offline_tasks)")}
    if "priority" not in columns:
        db.execute("ALTER TABLE offline_tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0")
    db.execute("CREATE INDEX IF NOT EXISTS offline_priority ON offline_tasks(priority) WHERE priority>0")
    db.execute("PRAGMA user_version = 33")


def _to_34(db) -> None:
    # 按内容判断的类型（sniff.py 的「把握程度:类型」）：写入第 1 段时看文件开头记录，提交对象时与上传方给出的类型合并。
    # 旧数据为 NULL，沿用原来保存的类型。
    columns = {row[1] for row in db.execute("PRAGMA table_info(blobs)")}
    if "sniffed" not in columns:
        db.execute("ALTER TABLE blobs ADD COLUMN sniffed TEXT")
    db.execute("PRAGMA user_version = 34")


def _to_35(db) -> None:
    # 文件助手的思考程度：模型目录记录模型可选的 effort 档位（JSON 数组，来自 models.dev 的 reasoning_options），
    # 渠道模型复制一份并保存管理员选择的档位（NULL 表示请求里不带思考程度字段）。
    for table, column in (("ai_catalog", "reasoning_efforts"), ("ai_models", "reasoning_efforts"), ("ai_models", "reasoning_effort")):
        if column not in {row[1] for row in db.execute(f"PRAGMA table_info({table})")}:
            db.execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT")
    db.execute("PRAGMA user_version = 35")


def _to_36(db) -> None:
    # 音视频自带的元数据（media/tags.py 解析的标签、时长、内嵌歌词／封面／字幕轨）按内容记录，副本共用。
    # 首次查看时按需读取文件头提取；parser 是解析器版本，升级后重新提取。歌词正文与封面字节不入库，需要时按位置重读。
    # external 记录用户在线查找时确认过的外部条目编号（TMDB、MusicBrainz 等），下次查询直接使用。
    db.executescript("""
        CREATE TABLE IF NOT EXISTS media_info(
            blob_uuid TEXT PRIMARY KEY REFERENCES blobs(uuid) ON DELETE CASCADE,
            parser INTEGER NOT NULL, container TEXT, duration REAL,
            title TEXT, artist TEXT, album TEXT, album_artist TEXT, track TEXT, year TEXT, genre TEXT,
            extra TEXT, streams TEXT, lyrics INTEGER NOT NULL DEFAULT 0, cover INTEGER NOT NULL DEFAULT 0,
            external TEXT, extracted_at REAL NOT NULL
        );
    """)
    db.execute("PRAGMA user_version = 36")


def _to_37(db) -> None:
    # 离线下载列表按添加时间倒序、同一批（添加时间相同）按添加先后排列，键集分页走这个索引。
    db.execute("CREATE INDEX IF NOT EXISTS offline_owner_time ON offline_tasks(user_id, created_at DESC, id)")
    db.execute("PRAGMA user_version = 37")


def _to_38(db) -> None:
    # 文件助手待确认操作的大块冻结数据（如编辑文本的新内容，最多 16 MiB）单独存放：卡片读取与轮询只解密 payload，
    # 只有执行与查看改动时才读取；操作结束后立即清除。
    if "frozen" not in {row[1] for row in db.execute("PRAGMA table_info(assistant_actions)")}:
        db.execute("ALTER TABLE assistant_actions ADD COLUMN frozen BLOB")
    db.execute("PRAGMA user_version = 38")


def _to_39(db) -> None:
    # 文件助手用量另记缓存命中的输入 token：每日额度与每轮预算按计费等价量计算（缓存读取按十分之一计），
    # 统计页仍显示原始输入量。
    if "cached_tokens" not in {row[1] for row in db.execute("PRAGMA table_info(assistant_usage)")}:
        db.execute("ALTER TABLE assistant_usage ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0")
    db.execute("PRAGMA user_version = 39")


def _to_40(db) -> None:
    # 照片拍摄时间（EXIF，写入第 1 段时读取，exif.py）与按修改时间浏览的索引：「最近」与「相册」视图按它们键集分页。
    if "taken_at" not in {row[1] for row in db.execute("PRAGMA table_info(blobs)")}:
        db.execute("ALTER TABLE blobs ADD COLUMN taken_at REAL")
    db.execute("CREATE INDEX IF NOT EXISTS objects_by_modified ON objects(bucket_id, modified_at DESC, key)")
    db.execute("PRAGMA user_version = 40")


def _to_41(db) -> None:
    # 文件星标：记在对象行上，移动、改名、移入回收站与还原都随行保留；覆盖写入沿用，复制与转存不继承。
    # 歌单：条目按 (存储桶, 键) 引用文件，文件移动时由触发器同步键；文件删除后条目留存但不再列出。
    # Telegram 交互机器人：每个账号绑定一个私聊，一个私聊只属于一个账号。
    if "starred_at" not in {row[1] for row in db.execute("PRAGMA table_info(objects)")}:
        db.execute("ALTER TABLE objects ADD COLUMN starred_at REAL")
    db.executescript("""
        CREATE INDEX IF NOT EXISTS objects_starred ON objects(bucket_id, starred_at DESC, key) WHERE starred_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS playlists(
            id INTEGER PRIMARY KEY, bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
            name TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS playlists_by_bucket ON playlists(bucket_id, updated_at DESC);
        CREATE TABLE IF NOT EXISTS playlist_items(
            playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
            bucket_id INTEGER NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL, added_at REAL NOT NULL,
            PRIMARY KEY(playlist_id, key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS playlist_items_order ON playlist_items(playlist_id, position);
        CREATE INDEX IF NOT EXISTS playlist_items_by_key ON playlist_items(bucket_id, key);
        CREATE TRIGGER IF NOT EXISTS playlist_items_follow AFTER UPDATE OF key ON objects
        WHEN old.key != new.key BEGIN
            UPDATE playlist_items SET key=new.key WHERE bucket_id=old.bucket_id AND key=old.key;
        END;
        CREATE TABLE IF NOT EXISTS telegram_links(
            user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            chat_id INTEGER NOT NULL UNIQUE, tg_username TEXT, tg_name TEXT,
            folder TEXT NOT NULL DEFAULT '', notify INTEGER NOT NULL DEFAULT 1,
            conversation_id TEXT, created_at REAL NOT NULL
        );
    """)
    db.execute("PRAGMA user_version = 41")


def _to_42(db) -> None:
    # 歌单分享：令牌、有效期、访问密码（哈希）与两个默认关闭的选项（允许下载单首、允许登录访客保存到自己的文件）。
    columns = {row[1] for row in db.execute("PRAGMA table_info(playlists)")}
    for name, kind in (("share_token", "TEXT"), ("share_at", "REAL"), ("share_expires_at", "REAL"), ("share_password", "TEXT"),
                       ("share_download", "INTEGER NOT NULL DEFAULT 0"), ("share_save", "INTEGER NOT NULL DEFAULT 0")):
        if name not in columns:
            db.execute(f"ALTER TABLE playlists ADD COLUMN {name} {kind}")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS playlists_share_token ON playlists(share_token) WHERE share_token IS NOT NULL")
    db.execute("PRAGMA user_version = 42")


def _to_43(db) -> None:
    # 文件级元数据与媒体内容分离，正文仍走加密对象存储并计入桶配额。
    if "metadata_id" not in {row[1] for row in db.execute("PRAGMA table_info(objects)")}:
        db.execute("ALTER TABLE objects ADD COLUMN metadata_id TEXT")
    db.execute("CREATE INDEX IF NOT EXISTS objects_metadata_id ON objects(metadata_id) WHERE metadata_id IS NOT NULL")
    db.execute("""CREATE TABLE IF NOT EXISTS file_metadata(
        id TEXT PRIMARY KEY, bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
        source_blob TEXT NOT NULL, kind TEXT NOT NULL,
        auto_fields TEXT NOT NULL DEFAULT '{}', overrides TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 0, fields_ready INTEGER NOT NULL DEFAULT 0,
        manual_lyrics INTEGER NOT NULL DEFAULT 0, manual_subtitles INTEGER NOT NULL DEFAULT 0, excluded_subtitles TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT 'pending', detail TEXT NOT NULL DEFAULT '',
        retry_at REAL NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS file_metadata_pending ON file_metadata(state,retry_at)")
    db.execute("""CREATE TABLE IF NOT EXISTS file_media_assets(
        id TEXT PRIMARY KEY, metadata_id TEXT NOT NULL REFERENCES file_metadata(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, variant TEXT NOT NULL DEFAULT '', language TEXT, title TEXT NOT NULL DEFAULT '',
        object_key TEXT NOT NULL, etag TEXT NOT NULL, size INTEGER NOT NULL, format TEXT NOT NULL,
        source TEXT, is_default INTEGER NOT NULL DEFAULT 0, updated_at REAL NOT NULL,
        UNIQUE(metadata_id,kind,source))""")
    db.execute("CREATE INDEX IF NOT EXISTS file_media_assets_file ON file_media_assets(metadata_id,kind)")
    db.execute("CREATE INDEX IF NOT EXISTS file_media_assets_object ON file_media_assets(object_key)")
    db.execute("PRAGMA user_version = 43")


def _to_44(db) -> None:
    # 升级前的文件补建文件级元数据：已有解析缓存（media_info）的直接复制为首次字段，不回源读取；
    # 没有缓存的音视频标记为待解析，由媒体服务在后台按新文件优先的顺序逐个读取文件头。
    from .filekinds import kind_of
    from .media.records import parsed_fields
    rows = db.execute(
        "SELECT o.bucket_id, o.key, o.blob_uuid, o.content_type, m.title, m.artist, m.album, m.album_artist, m.track, m.year, "
        "m.genre, m.extra, m.duration, m.blob_uuid AS parsed FROM objects o LEFT JOIN media_info m ON m.blob_uuid=o.blob_uuid "
        "WHERE o.metadata_id IS NULL AND o.blob_uuid IS NOT NULL AND substr(o.key,-1)!='/' "
        "AND (substr(o.key,1,9)!='.tgdrive/' OR substr(o.key,1,17)='.tgdrive/private/')").fetchall()
    now = time.time()
    for row in rows:
        kind = kind_of(row["key"], row["content_type"])
        kind = kind if kind in ("audio", "video") else "other"
        fields = parsed_fields(row) if kind != "other" and row["parsed"] else {}
        ready = kind == "other" or bool(row["parsed"])
        ident = secrets.token_hex(16)
        db.execute("INSERT INTO file_metadata(id,bucket_id,source_blob,kind,auto_fields,state,fields_ready,created_at,updated_at) "
                   "VALUES(?,?,?,?,?,?,?,?,?)", (ident, row["bucket_id"], row["blob_uuid"], kind, json.dumps(fields, ensure_ascii=False),
                                                 "ready" if ready else "pending", int(ready), 0, now))
        db.execute("UPDATE objects SET metadata_id=? WHERE bucket_id=? AND key=?", (ident, row["bucket_id"], row["key"]))
    db.execute("PRAGMA user_version = 44")


def _to_45(db) -> None:
    # 文件助手跨对话偏好记忆（assistant/memory.py）：正文用助手留痕密钥加密；账号删除时一并删除。
    db.execute("""CREATE TABLE IF NOT EXISTS assistant_memories(
        id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        body BLOB NOT NULL, created_at REAL NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS assistant_memories_by_user ON assistant_memories(user_id, id)")
    db.execute("PRAGMA user_version = 45")


def _to_46(db) -> None:
    # 收录偏好属于文件，同内容副本可分别决定，移动与回收站不改变设置。
    if "library_policy" not in {row[1] for row in db.execute("PRAGMA table_info(file_metadata)")}:
        db.execute("ALTER TABLE file_metadata ADD COLUMN library_policy TEXT NOT NULL DEFAULT 'auto'")
    db.execute("PRAGMA user_version = 46")


def _to_47(db) -> None:
    # 在线压缩和解压历史；私密任务的详情以密文保存。
    db.execute("""CREATE TABLE IF NOT EXISTS archive_jobs(
        id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
        private INTEGER NOT NULL, process TEXT NOT NULL, status TEXT NOT NULL,
        created_at REAL NOT NULL, updated_at REAL NOT NULL, finished_at REAL,
        body BLOB NOT NULL, recipe BLOB)""")
    db.execute("CREATE INDEX IF NOT EXISTS archive_jobs_owner ON archive_jobs(user_id, updated_at DESC, id)")
    db.execute("CREATE INDEX IF NOT EXISTS archive_jobs_updated ON archive_jobs(updated_at)")
    db.execute("PRAGMA user_version = 47")


def _to_48(db) -> None:
    db.execute("""CREATE TABLE IF NOT EXISTS file_drops(
        id TEXT PRIMARY KEY, token_enc BLOB NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
        path TEXT NOT NULL, marker_at REAL NOT NULL, created_at REAL NOT NULL,
        expires_at INTEGER, kinds TEXT NOT NULL, file_count INTEGER NOT NULL DEFAULT 0)""")
    db.execute("CREATE INDEX IF NOT EXISTS file_drops_owner ON file_drops(user_id,path,created_at DESC,id)")
    db.execute("CREATE INDEX IF NOT EXISTS file_drops_folder ON file_drops(bucket_id,path)")
    db.execute("CREATE INDEX IF NOT EXISTS file_drops_expiry ON file_drops(expires_at) WHERE expires_at IS NOT NULL")
    # 这些操作撤销旧地址，避免以后同名目录重建、账号重新启用或分享关闭时恢复旧的写入授权。
    db.execute("""CREATE TRIGGER IF NOT EXISTS file_drops_user_disabled AFTER UPDATE OF status ON users
        WHEN NEW.status != 'active' AND OLD.status = 'active' BEGIN
            DELETE FROM file_drops WHERE user_id=OLD.id;
        END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS file_drops_folder_deleted AFTER DELETE ON objects
        WHEN OLD.blob_uuid IS NULL AND substr(OLD.key,-1)='/' BEGIN
            DELETE FROM file_drops WHERE bucket_id=OLD.bucket_id AND path=OLD.key;
        END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS file_drops_folder_moved AFTER UPDATE OF key,bucket_id ON objects
        WHEN OLD.blob_uuid IS NULL AND substr(OLD.key,-1)='/'
             AND (OLD.key != NEW.key OR OLD.bucket_id != NEW.bucket_id) BEGIN
            DELETE FROM file_drops WHERE bucket_id=OLD.bucket_id AND path=OLD.key;
        END""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS file_drops_folder_public AFTER UPDATE OF public_token,key,bucket_id ON objects
        WHEN NEW.public_token IS NOT NULL AND substr(NEW.key,-1)='/'
             AND (OLD.public_token IS NULL OR OLD.key != NEW.key OR OLD.bucket_id != NEW.bucket_id) BEGIN
            DELETE FROM file_drops WHERE bucket_id=NEW.bucket_id AND path>=NEW.key
                AND path<substr(NEW.key,1,length(NEW.key)-1)||'0';
        END""")
    db.execute("PRAGMA user_version = 48")


def _to_49(db) -> None:
    # 2.0 起服务端不再处理 M3U8 与 YouTube（没有 FFmpeg）：未完成的这类任务标为失败并写明原因。
    db.execute("""UPDATE offline_tasks SET status='failed', phase=NULL,
        error='M3U8／YouTube 请在桌面版的下载任务里本机下载', updated_at=?
        WHERE status NOT IN ('completed','failed') AND (kind='hls' OR platform='youtube')""", (time.time(),))
    db.execute("PRAGMA user_version = 49")


def _to_50(db) -> None:
    # 文件夹分享可以只提供直链：public_browse=0 时访客不能列目录或整体转存，/p/<令牌>/<相对路径> 照常可读。
    if "public_browse" not in {row[1] for row in db.execute("PRAGMA table_info(objects)")}:
        db.execute("ALTER TABLE objects ADD COLUMN public_browse INTEGER NOT NULL DEFAULT 1")
    db.execute("PRAGMA user_version = 50")


def _to_51(db) -> None:
    # 登录设备列表：「保持登录」的会话记下登录时的设备描述（如「Chrome · macOS」），不保存 User-Agent 原文与 IP。
    if "device" not in {row[1] for row in db.execute("PRAGMA table_info(sessions)")}:
        db.execute("ALTER TABLE sessions ADD COLUMN device TEXT NOT NULL DEFAULT ''")
    db.execute("PRAGMA user_version = 51")


def _to_52(db) -> None:
    # 绘图能力（助手设计 §44.1）：管理员手动填写的 JSON，NULL 表示按型号自动识别。
    if "image" not in {row[1] for row in db.execute("PRAGMA table_info(ai_models)")}:
        db.execute("ALTER TABLE ai_models ADD COLUMN image TEXT")
    db.execute("PRAGMA user_version = 52")


def _to_53(db) -> None:
    # 变更与对象写入同一事务。只保留普通文件的路径，既不复制正文，也不把私密路径或移动中间键交给桌面。
    db.execute("""CREATE TABLE IF NOT EXISTS index_changes(
        bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, nonce TEXT NOT NULL DEFAULT (lower(hex(randomblob(8)))),
        key TEXT NOT NULL, destination TEXT, PRIMARY KEY(bucket_id,seq)) WITHOUT ROWID""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS index_changes_trim AFTER INSERT ON index_changes
        WHEN NEW.seq % 256 = 0 AND NEW.seq > 50000 BEGIN
        DELETE FROM index_changes WHERE bucket_id=NEW.bucket_id AND seq<=NEW.seq-50000; END""")
    for name, action, side in (
            ("insert", "INSERT", "NEW"), ("delete", "DELETE", "OLD"),
            ("before_move", "UPDATE OF key,bucket_id", "OLD"),
            ("update", "UPDATE OF key,bucket_id,blob_uuid,etag,size,content_type,metadata_id", "NEW")):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS index_objects_{name} AFTER {action} ON objects
            WHEN {side}.blob_uuid IS NOT NULL AND substr({side}.key,1,9)!='.tgdrive/'
            AND substr({side}.key,1,1)!=char(1) AND substr({side}.key,-1)!='/'
            AND EXISTS(SELECT 1 FROM buckets WHERE id={side}.bucket_id) BEGIN
            INSERT INTO index_changes(bucket_id,seq,key) VALUES({side}.bucket_id,
                (SELECT coalesce(max(seq),0)+1 FROM index_changes WHERE bucket_id={side}.bucket_id),{side}.key); END""")
    # 独立编辑媒体信息、增删歌词字幕不会改变原件的修改时间。
    # 旧资料可能有多个对象引用同一条元数据，同一批内按桶逐行分配序号。
    for name, action, ident in (
            ("metadata", "UPDATE ON file_metadata", "NEW.id"),
            ("asset_add", "INSERT ON file_media_assets", "NEW.metadata_id"),
            ("asset_edit", "UPDATE ON file_media_assets", "NEW.metadata_id"),
            ("asset_remove", "DELETE ON file_media_assets", "OLD.metadata_id")):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS index_{name} AFTER {action} BEGIN
            INSERT INTO index_changes(bucket_id,seq,key)
            SELECT o.bucket_id,(SELECT coalesce(max(seq),0) FROM index_changes WHERE bucket_id=o.bucket_id)
                + row_number() OVER(PARTITION BY o.bucket_id ORDER BY o.key),o.key
            FROM objects o JOIN buckets b ON b.id=o.bucket_id WHERE o.metadata_id={ident}
            AND substr(o.key,1,9)!='.tgdrive/' AND substr(o.key,1,1)!=char(1) AND o.blob_uuid IS NOT NULL; END""")
    db.execute("PRAGMA user_version = 53")


def _to_54(db) -> None:
    # 文件夹同步要看到空文件夹的增删，所以标记也写入变更记录；智能索引读取时过滤掉。
    for name, action, side in (
            ("insert", "INSERT", "NEW"), ("delete", "DELETE", "OLD"),
            ("before_move", "UPDATE OF key,bucket_id", "OLD"), ("update", "UPDATE OF key,bucket_id", "NEW")):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS index_folders_{name} AFTER {action} ON objects
            WHEN substr({side}.key,-1)='/' AND substr({side}.key,1,9)!='.tgdrive/' AND substr({side}.key,1,1)!=char(1)
            AND EXISTS(SELECT 1 FROM buckets WHERE id={side}.bucket_id) BEGIN
            INSERT INTO index_changes(bucket_id,seq,key) VALUES({side}.bucket_id,
                (SELECT coalesce(max(seq),0)+1 FROM index_changes WHERE bucket_id={side}.bucket_id),{side}.key); END""")
    db.execute("PRAGMA user_version = 54")


def _to_55(db) -> None:
    # 模型目录的输入／输出类型：{"input": [...], "output": [...]}，NULL 表示还没有同步到（设计 §19.1）。
    if "modalities" not in {row[1] for row in db.execute("PRAGMA table_info(ai_catalog)")}:
        db.execute("ALTER TABLE ai_catalog ADD COLUMN modalities TEXT")
    db.execute("PRAGMA user_version = 55")


def _to_56(db) -> None:
    # 拍摄时间改为按照片上的墙上时间记录，并支持 HEIC（exif.py）。1 表示已按新规则读过；0 的照片在需要拍摄时间时补读（photo_time.py）。
    if "taken_checked" not in {row[1] for row in db.execute("PRAGMA table_info(blobs)")}:
        db.execute("ALTER TABLE blobs ADD COLUMN taken_checked INTEGER NOT NULL DEFAULT 0")
    db.execute("PRAGMA user_version = 56")


def _to_57(db) -> None:
    # 双频道副本（replicas.py）：每个分片最多一份，保存在与主副本不同的频道。分片行删除时（含外键级联），
    # 触发器把副本引用交给 GC，各处删除分片的代码不必分别处理。
    db.execute("""CREATE TABLE IF NOT EXISTS chunk_replicas(
        blob_uuid TEXT NOT NULL, part_no INTEGER NOT NULL, sub_idx INTEGER NOT NULL,
        blob_ref TEXT NOT NULL, created_at REAL NOT NULL,
        PRIMARY KEY(blob_uuid,part_no,sub_idx)) WITHOUT ROWID""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS chunk_replicas_follow AFTER DELETE ON chunks BEGIN
        INSERT INTO gc_queue(blob_ref,enqueued_at) SELECT blob_ref,CAST(strftime('%s','now') AS REAL) FROM chunk_replicas
            WHERE blob_uuid=OLD.blob_uuid AND part_no=OLD.part_no AND sub_idx=OLD.sub_idx;
        DELETE FROM chunk_replicas WHERE blob_uuid=OLD.blob_uuid AND part_no=OLD.part_no AND sub_idx=OLD.sub_idx;
        END""")
    db.execute("PRAGMA user_version = 57")


def _to_58(db) -> None:
    # 跨设备的观看与阅读进度（progress.py），按账号的存储桶与内容版本记录。
    db.execute("""CREATE TABLE IF NOT EXISTS view_progress(
        bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE, etag TEXT NOT NULL,
        position REAL NOT NULL, total REAL NOT NULL, updated_at REAL NOT NULL,
        PRIMARY KEY(bucket_id,etag)) WITHOUT ROWID""")
    db.execute("CREATE INDEX IF NOT EXISTS view_progress_recent ON view_progress(bucket_id,updated_at DESC)")
    db.execute("PRAGMA user_version = 58")


def _to_59(db) -> None:
    # 字幕翻译任务（assistant/subtitles.py）。state_enc 是加密的断点：术语表与已完成的译文，完成后清空。
    db.execute("""CREATE TABLE IF NOT EXISTS subtitle_jobs(
        id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, bucket_id INTEGER NOT NULL,
        metadata_id TEXT NOT NULL REFERENCES file_metadata(id) ON DELETE CASCADE, source_id TEXT NOT NULL, source_etag TEXT NOT NULL,
        target TEXT NOT NULL, model_id INTEGER NOT NULL, status TEXT NOT NULL, total INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0,
        missed INTEGER NOT NULL DEFAULT 0, state_enc BLOB, result_id TEXT, error TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL)""")
    db.execute("CREATE INDEX IF NOT EXISTS subtitle_jobs_user ON subtitle_jobs(user_id,created_at DESC)")
    db.execute("CREATE INDEX IF NOT EXISTS subtitle_jobs_status ON subtitle_jobs(status,created_at)")
    db.execute("PRAGMA user_version = 59")


def _to_60(db) -> None:
    # 存储通道实际对应的数字频道 ID（telegram/places.py）：用户名写法要向 Telegram 查询，NULL 表示还没有核实。
    if "chat_id" not in {row[1] for row in db.execute("PRAGMA table_info(telegram_bots)")}:
        db.execute("ALTER TABLE telegram_bots ADD COLUMN chat_id TEXT")
    db.execute("PRAGMA user_version = 60")


MIGRATIONS = {int(name[4:]): function for name, function in list(globals().items()) if name.startswith("_to_")}
SCHEMA_VERSION = max(MIGRATIONS)


def migrate(db, version: int) -> None:
    """在调用方的事务里依次执行尚未应用的版本。"""
    for target, function in MIGRATIONS.items():
        if version < target:
            function(db)
