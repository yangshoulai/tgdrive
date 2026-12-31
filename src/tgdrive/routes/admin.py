"""系统管理接口。全部要求管理员会话；修改操作另需 CSRF。"""

from __future__ import annotations

import asyncio
import os
import re

from ..errors import NotFoundError, NotReadyError
from ..version import __version__


class AdminRoutes:
    async def _admin_route(self, call):
        """管理接口：依次交给各分组，未匹配时返回 None。"""
        call.route = call.path[len("/api/admin/v1"):]
        for handler in (self._admin_system_route, self._admin_people_route, self._admin_care_route):
            result = await handler(call)
            if result is not None:
                return result
        return None

    async def _admin_system_route(self, call):
        """系统状态、设置、资源、登录与注册。"""
        route, method, query, payload, token, csrf, ip = (
            call.route, call.method, call.query, call.payload, call.token, call.csrf, call.ip)
        if method == "GET" and route == "/status":
            return 200, self.admin.status(), {}
        if method == "POST" and route == "/setup":
            result = await self.admin.asetup(payload["passphrase"], payload["username"], payload["password"], payload.get("nickname"))
            return 201, result, {}
        if method == "POST" and route == "/login":
            return self._login(await self.admin.alogin(payload["username"], payload["password"], ip))
        # 除首次设置和登录外，修改操作统一要求管理员会话和 CSRF。
        session = self.admin.accounts.sessions.require(token, role="admin", csrf=csrf,
                                                       mutation=method != "GET")
        self.admin.accounts.account_for_session(session)
        if method == "GET" and route == "/me":
            return 200, {**self.admin.me(token), **self.settings.public_config()}, {}
        if method == "GET" and route == "/audit":
            before = query.get("cursor", [""])[0]
            return 200, await self.admin.accounts.metadata.run_in_thread(self.audit.list, before=int(before) if before else None, limit=int(query.get("limit", ["50"])[0]),
                                        action=query.get("action", [""])[0] or None,
                                        failed_only=query.get("failed", ["0"])[0] in ("1", "true")), {}
        if method == "POST" and re.fullmatch(r"/audit/\d+/delete", route):
            return 200, await self.admin.accounts.metadata.run_in_thread(self.audit.delete, int(route.split("/")[2])), {}
        if method == "POST" and route == "/audit/clear":
            if payload.get("confirm") != "清空":
                raise ValueError("请输入“清空”确认")
            return 200, await self.admin.accounts.metadata.run_in_thread(self.audit.clear), {}
        if method == "GET" and route == "/settings":
            return 200, self.settings.describe(), {}
        if method == "GET" and route == "/version":
            # 只给管理员看：公开接口不暴露版本号。
            return 200, {"version": __version__}, {}
        if method == "POST" and route == "/settings":
            return 200, self.settings.update(payload), {}
        if route == "/resources" and self.resources is not None:
            if method == "GET":
                return 200, self.resources.describe(), {}
            if method == "POST":
                return 200, self.resources.update(payload), {}
        if method == "POST" and route == "/unlock":
            return 200, await self.admin.aunlock(token, csrf, payload["passphrase"]), {}
        if method == "POST" and route == "/lock":
            try:
                self.admin.lock(token, csrf)
            finally:
                if not self.admin.accounts.keystore.unlocked:
                    self.file_drops.pause()
            return 204, None, {"Set-Cookie": self._cookie("", expires=True)}
        if method == "POST" and route == "/logout":
            self.admin.logout(token)
            return 204, None, {"Set-Cookie": self._cookie("", expires=True)}
        if not self.admin.accounts.keystore.unlocked:
            raise NotReadyError("系统尚未解锁")
        if route == "/media/providers":
            if method == "GET":
                return 200, self.media.describe(), {}
            if method == "POST":
                return 200, self.media.configure(payload), {}
        provider_test = re.fullmatch(r"/media/providers/([a-z0-9_-]{1,32})/test", route)
        if provider_test and method == "POST":
            return 200, await self.media.test(provider_test[1]), {}
        if route == "/registration":
            if method == "GET":
                return 200, self.registration.describe(), {}
            if method == "POST":
                return 200, self.registration.configure(payload), {}
        if route == "/registration/test-email" and method == "POST":
            def authorize_mail():
                current = self.admin.accounts.sessions.require(token, role="admin", csrf=csrf, mutation=True)
                self.admin.accounts.account_for_session(current)
                self.admin.accounts.keystore.require_kek()
            return 200, await self.registration.test_email(payload.get("email", session.username), authorize_mail), {}
        if route == "/registration/invites":
            if method == "GET":
                return 200, self.registration.list_invitations(int(query.get("cursor", ["0"])[0]), query.get("status", ["all"])[0], int(query.get("limit", ["50"])[0])), {}
            if method == "POST":
                return 201, self.registration.create_invitations(payload, session.user_id), {}
        invite_route = re.fullmatch(r"/registration/invites/(\d+)/revoke", route)
        if invite_route and method == "POST":
            self.registration.revoke_invitation(int(invite_route[1]))
            return 204, None, {}
        if route.startswith("/assistant/") and self.assistant is not None:
            return await self._assistant_admin(method, route[len("/assistant"):], query, payload, session)

    async def _admin_people_route(self, call):
        """用户、客户端密钥与存储通道。"""
        route, method, query, payload, token, csrf, user = (
            call.route, call.method, call.query, call.payload, call.token, call.csrf, call.user)
        if method == "GET" and route == "/users":
            return 200, await self.admin.alist_users(token, limit=int(query["limit"][0]) if "limit" in query else None,
                cursor=int(query.get("cursor", ["0"])[0]), query=query.get("q", [""])[0], status=query.get("status", [""])[0]), {}
        if method == "GET" and route == "/users/summary":
            return 200, await self.admin.auser_summary(token), {}
        if method == "GET" and route == "/clients":
            return 200, await self.admin.alist_clients(token, limit=int(query["limit"][0]) if "limit" in query else None,
                cursor=int(query.get("cursor", ["0"])[0])), {}
        if method == "GET" and route == "/bots":
            return 200, await self.admin.list_bots(token), {}
        if route in ("/telegram-bot", "/telegram-bot/delete") and self.telegram_bot is not None:
            self.admin.accounts.sessions.require(token, role="admin", csrf=csrf, mutation=method != "GET")
            if method == "GET" and route == "/telegram-bot":
                return 200, self.telegram_bot.admin_status(), {"Cache-Control": "no-store"}
            if method == "POST" and route == "/telegram-bot":
                options = {name: payload[name] for name in ("api_url", "files_dir") if name in payload}
                return 200, await self.telegram_bot.configure(payload.get("token"), payload.get("enabled"), **options), {}
            if method == "POST":
                return 200, self.telegram_bot.remove(), {}
        if route == "/replicas" and method == "GET":
            return 200, await self.admin.replica_status(token), {"Cache-Control": "no-store"}
        if route == "/replicas/accounts" and method == "GET":
            return 200, {"accounts": await self.admin.replica_accounts(token)}, {"Cache-Control": "no-store"}
        if route == "/replicas" and method == "POST":
            return 200, await self.admin.configure_replicas(token, csrf, payload.get("enabled"), payload.get("mode")), {}
        if method == "POST" and route == "/users":
            quota = payload.get("quota_bytes")
            return 201, await self.admin.acreate_user(token, csrf, payload["username"], payload["password"],
                                                int(quota) if quota is not None and quota != "" else None, payload.get("nickname")), {}
        if method == "POST" and route == "/clients":
            return 201, self.admin.create_client(token, csrf, payload["name"], payload.get("grants", [])), {}
        if method == "POST" and route == "/bots":
            return 201, self.admin.create_bot(token, csrf, payload["name"], payload["token"], payload["channel_id"]), {}
        if re.fullmatch(r"/bots/\d+/reclaim", route) and method == "GET":
            return 200, await self.admin.reclaim_status(token, int(route.split("/")[2])), {}
        if re.fullmatch(r"/bots/\d+/reclaim", route) and method == "POST":
            return 200, await self.admin.reclaim_bot(token, csrf, int(route.split("/")[2]), payload.get("limit", 200)), {}
        if route.startswith("/bots/") and route.endswith("/check") and method == "POST":
            return 200, await self.admin.check_bot(token, csrf, int(route.split("/")[2])), {}
        if route.startswith("/bots/") and route.endswith("/status") and method == "POST":
            bot_id = int(route.split("/")[2])
            self.admin.set_bot_status(token, csrf, bot_id, payload["status"])
            return 204, None, {}
        if method == "GET" and route == "/objects/summary":
            return 200, await self.admin.object_summary(token), {}
        if route.startswith("/users/") and method == "POST" and route.endswith("/delete"):
            return 200, await self.admin.delete_user(token, csrf, int(route.split("/")[2]), str(payload.get("confirm", ""))), {}
        if route.startswith("/users/") and method == "POST" and route.endswith("/password"):
            await self.admin.areset_user_password(token, csrf, int(route.split("/")[2]), payload["password"])
            return 204, None, {}
        if method == "POST" and route == "/password":
            await user.achange_password(token, csrf, payload["old_password"], payload["new_password"])
            return 204, None, {}
        if method == "POST" and route == "/passphrase":
            return 200, await self.admin.achange_passphrase(token, csrf, payload["old_passphrase"], payload["new_passphrase"]), {}

    async def _admin_care_route(self, call):
        """健康状态、维护、备份与账号状态。"""
        route, method, payload, token, csrf = call.route, call.method, call.payload, call.token, call.csrf
        if method == "GET" and route == "/health":
            result = await self.admin.health_status(token,
                backup_interval=self.scheduler.backup_every if self.scheduler else None,
                scrub_interval=self.scheduler.scrub_every if self.scheduler else None)
            result["resources"] = {"pressure": self.resources.pressure()} if self.resources is not None else None
            return 200, result, {"Cache-Control": "no-store"}
        if method == "GET" and route == "/maintenance/status":
            return 200, self.admin.maintenance_status(token), {}
        if method == "POST" and route == "/maintenance/cleanup":
            return 200, await self.admin.run_cleanup(token, csrf), {}
        if method == "POST" and route == "/maintenance/gc/retry":
            return 200, self.admin.retry_gc(token, csrf), {}
        if method == "GET" and route == "/backups":
            return 200, await self.admin.list_backups(token), {}
        if method == "GET" and route == "/backups/settings":
            return 200, self.admin.backup_settings(token), {}
        if method == "POST" and route == "/backups/settings":
            return 200, await self.admin.configure_backups(token, csrf, payload.get("keep")), {}
        if method == "GET" and route == "/backups/remote":
            return 200, self.admin.remote_backup_settings(token), {}
        if method == "POST" and route == "/backups/remote":
            return 200, await self.admin.configure_remote_backup(token, csrf, payload), {}
        if method == "POST" and route == "/backups/delete":
            name = payload.get("name")
            if not isinstance(name, str):
                raise ValueError("请选择要删除的备份")
            return 200, await self.admin.delete_backup(token, csrf, name), {}
        if method == "POST" and route == "/backups":
            return 201, await self.admin.create_backup(token, csrf), {}
        if route.startswith("/users/") and method == "POST" and route.endswith("/quota"):
            user_id = int(route.split("/")[2])
            quota = payload.get("quota_bytes")
            self.admin.set_user_quota(token, csrf, user_id, int(quota) if quota is not None else None)
            return 204, None, {}
        if route.startswith("/users/") and method == "POST" and route.endswith("/status"):
            user_id = int(route.split("/")[2])
            self.admin.set_user_status(token, csrf, user_id, payload["status"])
            return 204, None, {}
        if route.startswith("/clients/") and route.endswith("/status") and method == "POST":
            client_id = int(route.split("/")[2])
            self.admin.set_client_status(token, csrf, client_id, payload["status"])
            return 204, None, {}
        if route == "/client-keys/disable" and method == "POST":
            self.admin.disable_client_key(token, csrf, payload["access_key_id"])
            return 204, None, {}
        if route == "/client-keys/delete" and method == "POST":
            self.admin.delete_client_key(token, csrf, payload["access_key_id"])
            return 204, None, {}
        if route.startswith("/clients/") and route.endswith("/delete") and method == "POST":
            self.admin.delete_client(token, csrf, int(route.split("/")[2]))
            return 204, None, {}
        if route.startswith("/clients/") and route.endswith("/grants") and method == "POST":
            client_id = int(route.split("/")[2])
            self.admin.grant_client(token, csrf, client_id, int(payload["bucket_id"]),
                                    str(payload.get("prefix", "")), str(payload.get("perms", "ro")))
            return 204, None, {}
        if method == "POST" and route == "/maintenance/gc":
            return 200, await self.admin.run_gc(token, csrf, int(payload.get("limit", 100))), {}
        if method == "POST" and route == "/maintenance/scrub":
            return 200, await self.admin.run_scrub(token, csrf, int(payload.get("limit", 100)),
                                                   bool(payload.get("deep", False))), {}

    async def _assistant_admin(self, method, route, query, payload, session):
        service = self.assistant
        q = lambda name, default="": query.get(name, [default])[0]
        number = lambda name: int(q(name)) if q(name).lstrip("-").isdigit() else None
        moment = lambda name: float(q(name)) if q(name).replace(".", "", 1).isdigit() else None
        if route == "/overview" and method == "GET":
            return 200, service.admin_overview(), {}
        if route == "/usage" and method == "GET":
            days = q("days", "30")
            return 200, service.trace.usage_report(days=int(days) if days.isdigit() else 30), {}
        if route == "/settings":
            if method == "GET":
                return 200, service.admin_settings(), {}
            if method == "POST":
                return 200, service.admin_update_settings(payload), {}
        if route == "/search":
            # 网络搜索服务（assistant/search.py）：API Key 加密保存，只返回掩码。
            if method == "GET":
                return 200, service.search.describe(), {}
            if method == "POST":
                return 200, service.search.configure(payload), {}
        if route == "/limits":
            if method == "GET":
                return 200, service.admin_limits(), {}
            if method == "POST":
                return 200, service.admin_update_limits(payload), {}
        if route == "/tools":
            if method == "GET":
                return 200, service.admin_tools(), {}
            if method == "POST":
                return 200, service.admin_update_tools(payload), {}
        if route == "/channels":
            if method == "GET":
                return 200, service.admin_channels(), {}
            if method == "POST":
                # 新渠道不自动加入模型：界面随后打开「选择模型」，由管理员勾选需要的模型。
                return 201, service.channels.create(payload), {}
        if route == "/catalog" and method == "GET":
            return 200, {"status": service.catalog.status(), "providers": service.catalog.providers(),
                         **service.catalog.entries(query=q("q"), provider=q("provider"), output=q("output"), cursor=q("cursor"), limit=number("limit") or 100)}, {}
        if route == "/catalog" and method == "POST":
            return 201, service.catalog.create(payload), {}
        if route == "/catalog/update" and method == "POST":
            entry_id = payload.get("id")
            if not isinstance(entry_id, str):
                raise ValueError("请指定目录条目")
            return 200, service.catalog.update(entry_id, {k: v for k, v in payload.items() if k != "id"}), {}
        if route == "/catalog/delete" and method == "POST":
            if not isinstance(payload.get("id"), str):
                raise ValueError("请指定目录条目")
            service.catalog.delete(payload["id"])
            return 204, None, {}
        if route == "/catalog/sync" and method == "POST":
            return 200, await service.catalog.sync(actor=session.username), {}
        if route == "/catalog/settings" and method == "POST":
            return 200, service.catalog.update_settings(payload), {}
        match = re.fullmatch(r"/channels/(\d+)/(discover|models/batch)", route)
        if match:
            channel_id = int(match[1])
            if match[2] == "discover" and method == "GET":
                return 200, await service.channels.discover(channel_id, actor=session.username), {}
            if match[2] == "models/batch" and method == "POST":
                result = await service.channels.add_models(channel_id, payload.get("models"), actor=session.username)
                service.guard.invalidate()
                return 201, result, {}
        match = re.fullmatch(r"/channels/(\d+)(?:/(update|delete|sync|models))?", route)
        if match:
            channel_id = int(match[1])
            if match[2] is None and method == "GET":
                return 200, service.channels.get(channel_id), {}
            if match[2] == "update" and method == "POST":
                if payload.get("enabled") is False:
                    service.guard_default(channel_id=channel_id)
                service.guard.invalidate()
                return 200, service.channels.update(channel_id, payload), {}
            if match[2] == "delete" and method == "POST":
                service.admin_delete_channel(channel_id)
                return 204, None, {}
            if match[2] == "sync" and method == "POST":
                return 200, await service.channels.sync(channel_id, actor=session.username), {}
            if match[2] == "models" and method == "GET":
                return 200, service.channels.models(channel_id), {}
            if match[2] == "models" and method == "POST":
                return 201, service.channels.add_model(channel_id, payload), {}
        match = re.fullmatch(r"/models/(\d+)/(update|delete|test)", route)
        if match and method == "POST":
            model_id = int(match[1])
            if match[2] == "update":
                if payload.get("enabled") is False or payload.get("tools") == "no":
                    service.guard_default(model_id=model_id)
                return 200, service.channels.update_model(model_id, payload), {}
            if match[2] == "delete":
                service.guard_default(model_id=model_id)
                service.channels.delete_model(model_id)
                return 204, None, {}
            return 200, await service.admin_test_model(model_id, session.username), {}
        match = re.fullmatch(r"/users/(\d+)/policy", route)
        if match:
            if method == "GET":
                return 200, service.admin_policy(int(match[1])), {}
            if method == "POST":
                return 200, service.admin_update_policy(int(match[1]), payload), {}
        if route == "/conversations" and method == "GET":
            return 200, service.trace.admin_conversations(cursor=q("cursor"), user_id=number("user_id"), model_id=number("model_id"),
                                                          since=moment("since"), until=moment("until"), action=q("action")), {}
        match = re.fullmatch(r"/conversations/([A-Za-z0-9_-]{4,40})", route)
        if match and method == "GET":
            return 200, service.trace.admin_conversation(match[1]), {}
        if route == "/conversations/delete" and method == "POST":
            user_id, before = payload.get("user_id"), payload.get("before")
            if user_id is not None and (isinstance(user_id, bool) or not isinstance(user_id, int)):
                raise ValueError("user_id 必须是整数")
            if before is not None and (isinstance(before, bool) or not isinstance(before, (int, float))):
                raise ValueError("before 必须是时间戳")
            if payload.get("dry_run"):
                return 200, {"count": service.trace.admin_count(user_id=user_id, before=before)}, {}
            return 200, {"deleted": service.trace.admin_delete(user_id=user_id, before=before)}, {}
        if route in ("/calls", "/calls/stats") and method == "GET":
            filters = {"kind": q("kind"), "status": q("status"), "channel_id": number("channel_id"), "model_id": number("model_id"),
                       "tool_name": q("tool"), "user_id": number("user_id"), "since": moment("since"), "until": moment("until"),
                       "conversation_id": q("conversation_id")}
            if route == "/calls/stats":
                return 200, service.trace.call_stats(**filters), {}
            return 200, service.trace.list_calls(cursor=number("cursor") or 0, limit=number("limit") or 50, **filters), {}
        if route == "/purge" and method == "POST":
            if payload.get("confirm") != "清除":
                raise ValueError("请输入“清除”确认")
            service.admin_purge()
            return 204, None, {}
        raise NotFoundError("资源不存在")

    async def _backup_download(self, send, token, name):
        self.admin.accounts.sessions.require(token, role="admin")
        path = self.admin.backup_path(token, name)
        try:
            handle = path.open("rb")
        except FileNotFoundError as exc:
            raise NotFoundError("备份不存在") from exc
        # 先打开文件再发送响应头，删除或轮换备份不会中断已经开始的下载。
        with handle:
            size = os.fstat(handle.fileno()).st_size
            await send({"type": "http.response.start", "status": 200, "headers": self._headers({
                "Content-Type": "application/octet-stream", "Content-Length": str(size), "Cache-Control": "no-store",
                "Content-Disposition": f"attachment; filename={name}", "X-Content-Type-Options": "nosniff"})})
            while chunk := await asyncio.to_thread(handle.read, 1 << 20):
                await send({"type": "http.response.body", "body": chunk, "more_body": True})
        await send({"type": "http.response.body", "body": b""})
        self.audit.record("backup.download", actor_type="admin", actor=self.admin.accounts.sessions.peek(token).username,
                          ok=True, target=name)
