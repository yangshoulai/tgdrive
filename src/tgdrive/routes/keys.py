"""程序接口 /api/v1：只接受访问密钥。"""

from __future__ import annotations

import json
import re
from urllib.parse import urlsplit

from ..authn import hash_password
from ..errors import NotFoundError, NotReadyError
from ..mcp import valid_zone
from ..objects import PRIVATE_PREFIX
from ..private_keys import PrivateKeyPrincipal


class KeyRoutes:
    async def _key_mcp(self, send, method, query, headers, body, principal):
        """MCP 的 Streamable HTTP 端点（mcp.py）：没有会话，也不主动推送，所以只接受 POST。"""
        origin = headers.get("origin")
        if origin and urlsplit(origin).netloc.lower() != headers.get("host", "").lower():
            raise PermissionError("不接受其他网站发起的请求")
        if method != "POST":
            await self._send(send, 405, {"error": {"code": "method_not_allowed", "message": "MCP 端点只接受 POST"}}, {"Allow": "POST"})
            return
        status, result = await self.mcp.handle(self.keys.mcp_access(principal), headers, body, valid_zone(query.get("timezone", [""])[0]))
        await self._send(send, status, result, {"Cache-Control": "no-store"})

    async def _key_api(self, send, method, route, query, headers, body_stream, ip=None):
        """访问密钥 API：不读取 Cookie、不校验 CSRF，权限完全由密钥授权决定。"""
        if self.keys is None:
            raise NotFoundError("接口不存在")
        if not self.user.accounts.keystore.unlocked:
            raise NotReadyError("system is locked")
        principal = self.keys.authenticate(headers.get("authorization"))
        arg = lambda name, default="": query.get(name, [default])[0]
        bucket = arg("bucket") or None
        if route.startswith("/private/"):
            await self._key_private_api(send, method, route[len("/private"):], query, headers, body_stream, principal, bucket, ip)
            return
        if route == "/inbox" and method == "GET":
            await self._send(send, 200, self.keys.inbox(principal, bucket), {"Cache-Control": "no-store"})
            return
        if route == "/files" and method == "PUT":
            size = int(headers["content-length"]) if "content-length" in headers else None
            public = query.get("public", [None])[0]
            result = await self.keys.put(principal, bucket, arg("path"), body_stream(), headers.get("content-type"), size,
                                         None if public is None else public in ("1", "true"))
            await self._send(send, 200, result)
            return
        if route == "/content" and method in ("GET", "HEAD"):
            info, opener = await self.keys.content(principal, bucket, arg("path"))
            await self._stream_object(send, method, info, opener, query, headers, "private")
            return
        data = bytearray()
        async for chunk in body_stream():
            if len(data) + len(chunk) > self.json_limit:
                await self._send(send, 413, {"error": {"code": "body_too_large", "message": "JSON 请求体过大"}})
                return
            data.extend(chunk)
        if route == "/mcp":
            await self._key_mcp(send, method, query, headers, bytes(data), principal)
            return
        payload = json.loads(data) if data else {}
        if not isinstance(payload, dict):
            raise ValueError("JSON 请求体必须为对象")
        bucket = payload.get("bucket") or bucket
        if method == "GET" and route == "/me":
            result = self.keys.whoami(principal)
        elif method == "GET" and route == "/list":
            result = await self.keys.list(principal, bucket, arg("prefix"), arg("cursor") or None, int(arg("limit", "1000")))
        elif method == "GET" and route == "/search":
            result = await self.keys.search(principal, bucket, arg("q"), arg("cursor"), int(arg("limit", "100")))
        elif method == "POST" and route == "/files/instant":
            public = payload.get("public")
            result = await self.keys.instant(principal, bucket, payload["path"], payload["size"], payload["fingerprint"],
                                             payload.get("content_type"), None if public is None else bool(public))
        elif method == "GET" and route == "/folders":
            result = await self.keys.folders(principal, bucket, arg("prefix"), arg("cursor"), int(arg("limit", "100")))
        elif method == "POST" and route == "/folders":
            await self._send(send, 201, await self.keys.folder(principal, bucket, payload["path"]))
            return
        elif method == "POST" and route == "/delete":
            result = {"results": await self.keys.delete(principal, bucket, list(payload["paths"]), bool(payload.get("recursive", False)))}
        elif method == "POST" and route == "/move":
            result = await self.keys.move_many(principal, bucket, payload["items"], payload.get("conflict", "skip")) if "items" in payload \
                else self.keys.move(principal, bucket, payload["from"], payload["to"], payload.get("conflict", "skip"))
        elif method == "POST" and route == "/copy":
            await self._send(send, 201, await self.keys.copy(principal, bucket, payload["from"], payload["to"]))
            return
        elif method == "GET" and route == "/public":
            result = self.keys.list_public(principal, bucket)
        elif method == "POST" and route == "/public":
            paths = payload["paths"] if "paths" in payload else [payload["path"]]
            if not isinstance(paths, list):
                raise ValueError("paths 必须为数组")
            entry = {"action": "object.public", "actor_type": "key", "actor": principal.access_key_id, "payload": payload,
                     "target_id": None, "ip": None}
            try:
                options = self._share_options(payload)
                encoded = self.user.objects._UNSET
                if payload["public"] and options.get("password"):
                    encoded = await self.user.accounts.password_work.run(hash_password, str(options["password"]), min_length=4)
                    principal = self.keys.authenticate(headers.get("authorization"))
                result = {"objects": self.keys.set_public(principal, bucket, paths, bool(payload["public"]), options, password_hash=encoded)}
            except Exception as exc:
                self._write_audit(entry, ok=False, error=exc)
                raise
            self._write_audit(entry, ok=True)
        elif method == "GET" and route == "/downloads" and self.offline is not None:
            user_id, permits = self.keys.download_reader(principal, bucket)
            try:
                ids = [int(value) for value in arg("ids").split(",") if value.strip()]
            except ValueError as exc:
                raise ValueError("ids 应为逗号分隔的任务编号") from exc
            result = {"tasks": self.offline.status_of(user_id, ids, permits)}
        elif method == "POST" and route == "/downloads/parse" and self.offline is not None:
            user_id = self.keys.download_owner(principal, bucket)[0]
            result = await self.offline.parse(user_id, payload.get("input"), download_type=payload.get("download_type", "auto"),
                                              cookies=payload.get("cookies", ""))
        elif method == "POST" and route == "/downloads/parse-batch" and self.offline is not None:
            user_id = self.keys.download_owner(principal, bucket)[0]
            result = await self.offline.parse_batch(user_id, payload.get("items"))
        elif method == "POST" and route == "/downloads" and self.offline is not None:
            entry = {"action": "download.create", "actor_type": "key", "actor": principal.access_key_id, "payload": payload,
                     "target_id": None, "ip": None}
            try:
                user_id, destination, scope = self.keys.download_scope(principal, bucket, payload.get("destination"))
                result = {"tasks": self.offline.create(user_id, payload.get("items"), destination, key_scope=scope)}
            except Exception as exc:
                self._write_audit(entry, ok=False, error=exc)
                raise
            self._write_audit(entry, ok=True)
            await self._send(send, 201, result)
            return
        else:
            raise NotFoundError("接口不存在")
        await self._send(send, 200, result)

    async def _key_private_api(self, send, method, route, query, headers, body_stream, principal, bucket, ip=None):
        """仅对经过账号再次验证的密钥开放临时私密写入，不接受网页 Cookie。"""
        service = self.key_private
        client = headers.get("x-tessera-private-client", "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", client):
            raise ValueError("缺少当前脚本安装的私密授权标识，请更新资源抓取脚本")
        principal = PrivateKeyPrincipal(principal.access_key_id, principal.client_id, client)
        arg = lambda name, default="": query.get(name, [default])[0]
        access = headers.get("x-private-access", "")
        if method == "PUT" and route == "/files":
            size = int(headers["content-length"]) if "content-length" in headers else None
            result = await service.put(principal, bucket, access, arg("path"), body_stream(), headers.get("content-type"), size)
            await self._send(send, 200, result, {"Cache-Control": "no-store"})
            return
        data = bytearray()
        async for chunk in body_stream():
            if len(data) + len(chunk) > self.json_limit:
                raise ValueError("JSON 请求体过大")
            data.extend(chunk)
        payload = json.loads(data) if data else {}
        if not isinstance(payload, dict):
            raise ValueError("JSON 请求体必须为对象")
        bucket = payload.get("bucket") or bucket
        origin = headers.get("origin")
        status = 200
        audit = None
        if method == "POST" and route in ("/unlock", "/passkeys/unlock/verify", "/lock", "/downloads"):
            audit = {"action": "download.create" if route == "/downloads" else "private.lock" if route == "/lock" else "private.unlock",
                     "actor_type": "key", "actor": principal.access_key_id, "payload": {}, "target_id": None, "ip": ip}
        try:
            if method == "GET" and route == "/status":
                result = service.status(principal, bucket, origin)
            elif method == "POST" and route == "/unlock":
                result = await service.unlock(principal, bucket, payload.get("password"), ip)
            elif method == "POST" and route == "/passkeys/unlock/options":
                result = service.passkey_options(principal, bucket, origin, ip)
            elif method == "POST" and route == "/passkeys/unlock/verify":
                result = await service.passkey_unlock(principal, bucket, payload, origin, ip)
            elif method == "POST" and route == "/activity":
                result = service.activity(principal, bucket, access, payload.get("active") is True)
            elif method == "POST" and route == "/lock":
                service.lock(principal, bucket, access)
                result = {"unlocked": False}
            elif route == "/folders" and method == "GET":
                result = await service.folders(principal, bucket, access, arg("prefix"), arg("cursor"), int(arg("limit", "100")))
            elif route == "/folders" and method == "POST":
                result = await service.folder(principal, bucket, access, payload["path"])
                status = 201
            elif route == "/move" and method == "POST":
                result = await service.metadata.run_in_thread(service.move, principal, bucket, access, payload)
            elif route == "/delete" and method == "POST":
                result = await service.delete(principal, bucket, access, payload.get("paths"))
            elif route == "/downloads" and method == "POST" and self.offline is not None:
                scope = service.scope(principal, bucket, access, active=True)
                owner = service.owner(principal, bucket)
                result = {"tasks": self.offline.create(owner["id"], payload.get("items"),
                    service.path(payload.get("destination") or "", directory=True), private_scope=scope)}
                status = 201
            elif route == "/downloads" and method == "GET" and self.offline is not None:
                scope = service.scope(principal, bucket, access)
                ids = [int(value) for value in arg("ids").split(",") if value.strip()]
                result = {"tasks": self.offline.status_of(service.owner(principal, bucket)["id"], ids,
                    lambda key: key.startswith(PRIVATE_PREFIX), private_scope=scope)}
            else:
                raise NotFoundError("接口不存在")
            if route == "/downloads":
                for task in result["tasks"]:
                    if task["key"].startswith(PRIVATE_PREFIX):
                        task["key"] = task["key"][len(PRIVATE_PREFIX):]
        except Exception as exc:
            if audit:
                self._write_audit(audit, ok=False, error=exc)
            raise
        if audit:
            self._write_audit(audit, ok=True)
        await self._send(send, status, result, {"Cache-Control": "no-store"})
