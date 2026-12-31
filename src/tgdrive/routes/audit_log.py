"""审计：哪些请求需要记录，以及逐项挑选的字段。"""

from __future__ import annotations

import re


class AuditRoutes:
    # (前缀, 路由模式) → 审计动作。路由中的 {} 匹配一个路径段。
    _AUDITED = {
        "/api/admin/v1": {"/setup": "system.setup", "/login": "admin.login", "/logout": "admin.logout",
                          "/unlock": "system.unlock", "/lock": "system.lock", "/users": "user.create",
                          "/users/{}/status": "user.status", "/users/{}/quota": "user.quota", "/clients": "key.create",
                          "/clients/{}/status": "client.status", "/clients/{}/grants": "client.grant",
                          "/client-keys/disable": "key.disable", "/client-keys/delete": "key.delete", "/clients/{}/delete": "client.delete",
                          "/bots": "bot.create", "/bots/{}/status": "bot.status",
                          "/bots/{}/check": "bot.check", "/bots/{}/reclaim": "bot.reclaim", "/replicas": "replicas.update", "/telegram-bot": "telegram_bot.update", "/telegram-bot/delete": "telegram_bot.delete",
                          "/settings": "settings.update", "/resources": "resources.update",
                          "/registration": "registration.update", "/media/providers": "media.providers.update", "/registration/test-email": "registration.test_email",
                          "/registration/invites": "invite.create", "/registration/invites/{}/revoke": "invite.revoke",
                          "/maintenance/gc": "maintenance.gc", "/maintenance/scrub": "maintenance.scrub",
                          "/maintenance/cleanup": "maintenance.cleanup", "/maintenance/gc/retry": "maintenance.gc_retry",
                          "/audit/{}/delete": "audit.delete", "/audit/clear": "audit.clear",
                          "/backups/settings": "backup.settings", "/backups/remote": "backup.remote", "/backups/delete": "backup.delete",
                          "/backups": "backup.create", "/password": "admin.password", "/passphrase": "system.passphrase",
                          "/users/{}/password": "user.password_reset", "/users/{}/delete": "user.delete",
                          "/assistant/settings": "assistant.settings", "/assistant/limits": "assistant.settings",
                          "/assistant/tools": "assistant.tools.update", "/assistant/search": "assistant.search", "/assistant/channels": "assistant.channel.create",
                          "/assistant/channels/{}/update": "assistant.channel.update",
                          "/assistant/channels/{}/delete": "assistant.channel.delete",
                          "/assistant/channels/{}/sync": "assistant.channel.sync",
                          "/assistant/channels/{}/models": "assistant.model.create",
                          "/assistant/channels/{}/models/batch": "assistant.model.create",
                          "/assistant/catalog": "assistant.catalog.create", "/assistant/catalog/update": "assistant.catalog.update",
                          "/assistant/catalog/delete": "assistant.catalog.delete", "/assistant/catalog/sync": "assistant.catalog.sync",
                          "/assistant/catalog/settings": "assistant.catalog.settings",
                          "/assistant/models/{}/update": "assistant.model.update",
                          "/assistant/models/{}/delete": "assistant.model.delete",
                          "/assistant/models/{}/test": "assistant.model.test",
                          "/assistant/users/{}/policy": "assistant.user_policy",
                          "/assistant/conversations/delete": "assistant.trace.delete", "/assistant/purge": "assistant.data.purge"},
        "/api/user/v1": {"/login": "user.login", "/logout": "user.logout", "/password": "user.password", "/register": "user.register",
                         "/profile": "account.profile", "/email": "account.email", "/avatar": "account.avatar",
                         "/library/policy": "library.policy",
                         "/file-drops": "file_drop.create", "/file-drops/{}/revoke": "file_drop.revoke",
                         "/sessions/{}/revoke": "session.revoke", "/sessions/revoke-others": "session.revoke_others",
                         "/avatar/delete": "account.avatar_delete",
                         "/clients": "key.create", "/client-keys/disable": "key.disable", "/client-keys/delete": "key.delete", "/public": "object.public",
                         "/trash/purge": "trash.purge", "/downloads": "download.create", "/downloads/{}/stop": "download.stop",
                         "/downloads/{}/resume": "download.resume", "/downloads/{}/restart": "download.restart",
                         "/downloads/{}/delete": "download.delete", "/downloads/{}/update": "download.update",
                         "/downloads/{}/now": "download.now", "/downloads/move": "download.move",
                         "/downloads/clear": "download.clear", "/downloads/batch": "download.batch", "/downloads/stop-all": "download.stop_all", "/shares/{}/save": "share.save", "/archive/extract": "archive.extract", "/archive/compress": "archive.compress",
                         "/media/save": "media.save", "/private/media/save": "media.save", "/media/edit": "media.edit", "/private/media/edit": "media.edit", "/subtitles/translate": "subtitle.translate", "/cache/reset": "client_cache.reset",
                         "/private/passkeys/unlock/verify": "private.passkey.unlock",
                         "/passkeys/register/verify": "passkey.create", "/passkeys/rename": "passkey.rename",
                         "/passkeys/delete": "passkey.delete", "/passkeys/enable-login": "passkey.enable",
                         "/passkeys/login/verify": "user.login",
                         "/assistant/scope-requests/{}/confirm": "assistant.scope.confirm",
                         "/assistant/scope-requests/{}/reject": "assistant.scope.reject",
                         "/assistant/actions/{}/confirm": "assistant.action.confirm",
                         "/assistant/actions/{}/reject": "assistant.action.reject",
                         "/assistant/actions/{}/cancel": "assistant.action.cancel",
                         "/assistant/actions/{}/undo": "assistant.action.undo",
                         "/assistant/attachments/{}/save": "assistant.attachment.save", "/telegram/unlink": "telegram.unlink",
                         "/playlists/{}/share": "playlist.share", "/playlist-shares/{}/save": "playlist_share.save"},
    }

    def _audit_entry(self, method, path, payload, token, scope):
        """在执行操作前确定审计动作与操作者（退出、锁定会清除会话，执行后就查不到了）。"""
        if method != "POST":
            return None
        for prefix, routes in self._AUDITED.items():
            if not path.startswith(prefix + "/"):
                continue
            route = path[len(prefix):]
            pattern = re.sub(r"^/(users|clients|bots|downloads|audit|playlists)/\d+/", r"/\1/{}/", route)
            pattern = re.sub(r"^/playlist-shares/[A-Za-z0-9_-]+/", "/playlist-shares/{}/", pattern)
            pattern = re.sub(r"^/registration/invites/\d+/", "/registration/invites/{}/", pattern)
            pattern = re.sub(r"^/shares/[A-Za-z0-9_-]+/", "/shares/{}/", pattern)
            pattern = re.sub(r"^/file-drops/[0-9a-f]{16}/", "/file-drops/{}/", pattern)
            pattern = re.sub(r"^/sessions/[0-9a-f]{16}/", "/sessions/{}/", pattern)
            pattern = re.sub(r"^/assistant/(channels|models|users)/\d+/", r"/assistant/\1/{}/", pattern)
            pattern = re.sub(r"^/assistant/(scope-requests|actions|attachments)/[A-Za-z0-9_-]+/", r"/assistant/\1/{}/", pattern)
            action = routes.get(pattern)
            if action is None:
                return None
            session = self.admin.accounts.sessions.peek(token)
            # 文件空间接口现在也会收到管理员的会话：操作者类型取会话里的真实角色。
            role = "admin" if prefix.endswith("admin/v1") else (session.role if session else "user")
            actor = str(payload.get("username") or "") if action.endswith(".login") or action == "system.setup" else (session.username if session else None)
            # 分享令牌本身就是访问凭据，不写入审计。
            target_id = route.split("/")[pattern.split("/").index("{}")] if pattern.count("{}") and not pattern.startswith(("/shares/", "/playlist-shares/")) else None
            return {"action": action, "actor_type": role, "actor": actor or None, "payload": payload, "target_id": target_id,
                    "ip": (scope.get("client") or [None])[0]}
        return None

    def _write_audit(self, entry, *, ok, result=None, error=None):
        payload, action = entry["payload"], entry["action"]
        if action == "user.login" and ok and (result or {}).get("username"):
            entry = {**entry, "actor": result["username"]}
        if action == "user.register" and ok:
            entry = {**entry, "actor": (result or {}).get("username"), "actor_type": "user"}
        if action == "user.login" and ok and (result or {}).get("role") == "admin":
            # 统一登录入口：管理员登录在审计里仍记为 admin.login。
            action, entry = "admin.login", {**entry, "actor_type": "admin"}
        # 只挑选非敏感字段：从不记录 password / passphrase / token / secret。
        target, detail = entry["target_id"], {}
        if action in ("user.create",):
            target, detail = payload.get("username"), {"quota_bytes": payload.get("quota_bytes")}
        elif action == "user.register":
            target = (result or {}).get("username") if ok else None
            detail = {"method": payload.get("method") if payload.get("method") in ("email", "invite") else None}
            if ok:
                detail["quota_bytes"] = (result or {}).get("quota_bytes")
        elif action == "registration.update":
            detail = {key: payload[key] for key in ("enabled", "email_enabled", "invite_enabled", "default_quota_bytes") if key in payload}
            if "smtp" in payload or "smtp_password" in payload or "clear_smtp_password" in payload:
                detail["smtp_changed"] = True
        elif action == "invite.create":
            detail = {key: payload[key] for key in ("count", "quota_bytes", "expires_at") if key in payload}
        elif action in ("user.status", "client.status", "bot.status"):
            detail = {"status": payload.get("status")}
        elif action == "user.quota":
            detail = {"quota_bytes": payload.get("quota_bytes")}
        elif action == "key.create":
            target = (result or {}).get("access_key_id") if ok else None
            detail = {"perms": payload["perms"]} if payload.get("perms") in ("ro", "rw") else {}  # 文件夹范围属于用户信息，不记录
        elif action in ("key.disable", "key.delete"):
            target = payload.get("access_key_id")
        elif action == "client.grant":
            detail = {key: payload.get(key) for key in ("bucket_id", "perms")}
        elif action == "bot.create":
            target, detail = payload.get("name"), {"channel_id": payload.get("channel_id")}
        elif action == "playlist.share":
            # 访问密码与令牌不写入审计。
            detail = {"enabled": payload.get("enabled", True) is not False, **{name: bool(payload[name]) for name in ("download", "save") if name in payload},
                      **({"password": bool(payload["password"])} if "password" in payload else {})}
        elif action == "subtitle.translate" and ok:
            detail = {"target": (result or {}).get("target"), "cues": (result or {}).get("total")}
        elif action == "playlist_share.save" and ok:
            detail = {"saved": (result or {}).get("saved")}
        elif action == "file_drop.create" and ok:
            target = (result or {}).get("id")
        elif action == "telegram_bot.update":
            # token 不写入审计，只记是否更换以及启用状态。
            detail = {"token_changed": bool(payload.get("token")), **({"enabled": bool(payload["enabled"])} if "enabled" in payload else {}),
                      **({"self_hosted": bool(payload["api_url"])} if "api_url" in payload else {})}
            if ok:
                target = (result or {}).get("username")
        elif action == "bot.reclaim" and ok:
            detail = {key: (result or {}).get(key) for key in ("reclaimed", "failed", "rebound_gc", "remaining")}
        elif action == "replicas.update":
            detail = {"enabled": payload.get("enabled"), "mode": payload.get("mode")}
        elif action == "bot.check" and ok:
            detail = {"status": (result or {}).get("status")}
        elif action in ("audit.delete", "audit.clear") and ok:
            detail = {"deleted": (result or {}).get("deleted")}
        elif action == "backup.settings" and ok:
            detail = {"keep": (result or {}).get("keep")}
        elif action == "assistant.search" and ok:
            detail = {"provider": (result or {}).get("provider"), "configured": (result or {}).get("configured")}
        elif action == "backup.remote" and ok:
            # 只记是否启用、保留份数与备份 Bot 的用户名，不记 token 或频道 ID。
            detail = {"enabled": (result or {}).get("enabled"), "keep": (result or {}).get("keep"), "bot": (result or {}).get("bot")}
        elif action == "backup.delete" and ok:
            target = (result or {}).get("name")
        elif action == "resources.update":
            detail = {key: payload.get(key) for key in ("mode", "concurrency", "bandwidth_kib", "reserve_mib", "x_enabled", "transfer_concurrency", "bucket_concurrency", "upload_concurrency", "upload_kib", "bot_interval_ms", "web_part_concurrency", "web_file_concurrency", "thumbnail_concurrency", "download_memory_percent", "download_connections", "scrub_daily_mib", "telegram_send_mib") if key in payload}
            if ok and "sevenzip_memory_mib" in payload:
                detail["sevenzip_memory_mib"] = (result or {}).get("config", {}).get("sevenzip_memory_mib")
            if "proxy" in payload:
                # 代理地址可能包含认证信息，审计只记录是否启用。
                detail["proxy_enabled"] = bool(payload.get("proxy"))
        elif action == "download.create":
            detail = {"count": len(payload.get("items", [])) if isinstance(payload.get("items"), list) else 0}
        elif action == "archive.extract":
            # 不记录压缩包与保存位置的路径，更不记录密码。
            keep = payload.get("keep_archive") is not False or payload.get("entries") is not None or payload.get("volumes") is not None
            detail = {"conflict": payload.get("conflict") if payload.get("conflict") in ("skip", "overwrite", "rename") else None,
                      "keep": (result or {}).get("keep_archive", keep) if ok else keep,
                      "format": (result or {}).get("format") if ok else None,
                      "partial": payload.get("entries") is not None}
        elif action == "archive.compress":
            # 只记数量与压缩方式，不记路径。
            detail = {"count": len(payload.get("paths", [])) if isinstance(payload.get("paths"), list) else 0,
                      "compression": "store" if payload.get("compression") == "store" else "deflate"}
        elif action == "media.providers.update":
            # 只记启用状态与是否改了配置；配置值（含令牌、账号）一律不记。
            providers = payload.get("providers") if isinstance(payload.get("providers"), dict) else {}
            detail = {"enabled": {key: value["enabled"] for key, value in providers.items() if isinstance(value, dict) and isinstance(value.get("enabled"), bool)},
                      "configured": sorted(key for key, value in providers.items() if isinstance(value, dict) and (value.get("config") or value.get("clear")))}
        elif action == "media.save":
            # 不记录文件路径、查询词或歌词字幕内容。
            detail = {key: (result or {}).get(key) for key in ("provider", "format", "replaced")} if ok else {}
        elif action == "share.save":
            detail = {"saved": (result or {}).get("saved"), "bytes": (result or {}).get("bytes")} if ok else {}
        elif action == "assistant.attachment.save":
            detail = {"bytes": (result or {}).get("size")} if ok else {}
        elif action == "download.batch":
            ids = payload.get("ids")
            detail = {"action": payload.get("action") if payload.get("action") in ("stop", "resume", "delete") else None,
                      "count": len(ids) if isinstance(ids, list) else 0, "done": (result or {}).get("done") if ok else None}
        elif action == "download.stop_all":
            detail = {"stopped": (result or {}).get("stopped") if ok else None}
        elif action == "download.move":
            # 不记录保存位置的路径。
            ids = payload.get("ids")
            detail = {"count": len(ids) if isinstance(ids, list) else 0, "moved": (result or {}).get("moved") if ok else None}
        elif action == "download.now":
            detail = {"yielded": bool((result or {}).get("victim")) if ok else None}
        elif action == "download.clear":
            detail = {"status": payload.get("status") if payload.get("status") in ("completed", "failed") else None,
                      "removed": (result or {}).get("removed") if ok else None}
        elif action.startswith(("private.passkey.", "passkey.")):
            # 不记录凭据原文、公钥、挑战或用户填写的凭据名称。
            identifier = (result or {}).get("id") if action.endswith(".create") and ok else payload.get("id")
            target = str(identifier) if isinstance(identifier, int) and not isinstance(identifier, bool) else None
            detail = {"method": "passkey"}
        elif action in ("user.login", "admin.login") and "credential" in payload:
            detail = {"method": "passkey"}
        elif action == "object.public":
            paths = payload["paths"] if isinstance(payload.get("paths"), list) else [payload.get("path")]
            detail = {"count": len(paths), "public": bool(payload.get("public")), **({"bucket_id": payload["bucket_id"]} if "bucket_id" in payload else {})}
            if "expires_at" in payload:
                detail["expires_at"] = payload["expires_at"]
            if "password" in payload:
                detail["password"] = "set" if payload["password"] else "cleared"
        elif action == "account.email":
            # 新登录邮箱记为目标，便于追溯账号改名；不记录确认用的密码。
            target = (result or {}).get("username") if ok else None
        elif action == "library.policy":
            detail = {"count": len(payload["paths"]) if isinstance(payload.get("paths"), list) else 0,
                      "policy": payload.get("policy") if payload.get("policy") in ("auto", "include", "exclude") else None}
        elif action == "user.delete":
            detail = {"deleted_objects": (result or {}).get("deleted_objects")} if ok else {}
            target = (result or {}).get("username") if ok else target
        elif action == "trash.purge":
            detail = {"purged": (result or {}).get("purged")} if ok else {}
        elif action == "settings.update":
            detail = {key: value for key, value in payload.items() if key in ("public_base_url", "s3_endpoint")}
        elif action in ("maintenance.gc", "maintenance.scrub") and ok:
            detail = {key: value for key, value in (result or {}).items() if key in ("processed", "deleted", "failed", "checked")}
            if action == "maintenance.scrub":
                detail["bad"] = len((result or {}).get("bad", []))
        elif action == "assistant.settings":
            detail = {"keys": sorted(str(key) for key in payload)[:20],
                      **{key: payload[key] for key in ("enabled", "default_model", "full_access") if key in payload}}
        elif action == "assistant.tools.update":
            detail = {"tools": {str(name): value.get("enabled") for name, value in payload.items()
                                if isinstance(value, dict) and "enabled" in value}}
        elif action in ("assistant.channel.create", "assistant.channel.update"):
            # 不记录 API Key 与请求头的值，只记录是否修改。
            detail = {key: payload.get(key) for key in ("name", "kind", "protocol", "enabled", "concurrency", "timeout") if key in payload}
            if isinstance(payload.get("copy_from"), int):
                detail["copy_from"] = payload["copy_from"]
            if "api_key" in payload:
                detail["api_key"] = "changed"
            if "headers" in payload:
                detail["headers"] = "changed"
            if action.endswith(".create"):
                target = (result or {}).get("id") if ok else None
        elif action == "assistant.channel.sync" and ok:
            detail = {key: (result or {}).get(key) for key in ("total", "added", "removed")}
        elif action == "assistant.model.create":
            if isinstance(payload.get("models"), list):
                detail = {"models": [str(name)[:200] for name in payload["models"][:50]], "added": (result or {}).get("added") if ok else None}
            else:
                detail = {"model": str(payload.get("model", ""))[:200]}
        elif action in ("assistant.catalog.create", "assistant.catalog.update", "assistant.catalog.delete"):
            detail = {"id": str(payload.get("id") or f"{payload.get('provider')}/{payload.get('model')}")[:260]}
        elif action == "assistant.catalog.sync" and ok:
            detail = {key: (result or {}).get(key) for key in ("total", "added", "updated")}
        elif action == "assistant.catalog.settings":
            detail = {key: payload.get(key) for key in ("url", "auto_sync") if key in payload}
        elif action == "assistant.model.update":
            detail = {key: payload.get(key) for key in ("enabled", "tools", "context_window", "max_output") if key in payload}
        elif action == "assistant.model.test" and ok:
            detail = {"ok": (result or {}).get("ok"), "tools": (result or {}).get("tools")}
        elif action == "assistant.user_policy":
            detail = {key: payload.get(key) for key in ("enabled", "max_level", "daily_tokens", "full_access", "private") if key in payload}
        elif action.startswith(("assistant.action.", "private.assistant.action.")) and ok:
            # 只记录操作类型、状态与条目数，不记录路径、链接等条目内容。
            detail = {key: (result or {}).get(key) for key in ("kind", "status", "count")}
        elif action == "assistant.trace.delete":
            detail = {"user_id": payload.get("user_id"), "before": payload.get("before"),
                      "deleted": (result or {}).get("deleted") if ok else None}
        if error is not None:
            detail["error"] = self._error(error)[1]["error"]["code"]
        try:
            self.audit.record(action, actor_type=entry["actor_type"], actor=entry["actor"], ok=ok, target=target,
                              detail=detail or None, ip=entry["ip"])
        except Exception:
            # 审计写入失败不能影响业务请求本身（例如系统已锁定或数据库短暂繁忙）。
            pass
