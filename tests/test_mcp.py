"""MCP 端点（docs/mcp-design.md）：两代协议、只读工具、密钥的范围、私密空间与回收站不可见、限速与错误。"""

import asyncio
import base64
import json
import tempfile
import unittest
from pathlib import Path

from tests.test_public_links import Client
from tgdrive import mcp
from tgdrive.app import create_app
from tgdrive.assistant.tools import TOOLS
from tgdrive.objects import Scope

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
VERSION = "io.modelcontextprotocol/protocolVersion"
META = {VERSION: mcp.MODERN, "io.modelcontextprotocol/clientCapabilities": {}}


class McpTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def go(self, work):
        async def run():
            scope = Scope(self.alice.bucket_id)
            for key, data, kind in (("工作/合同.txt", "租期三年，押一付三。".encode(), "text/plain"), ("工作/图.png", PNG, "image/png"),
                                    ("个人/日记.txt", "今天下雨".encode(), "text/plain")):
                await self.app.objects.put_object(scope, key, data, len(data), kind)
            self.session = await self.client.login("user", "alice@example.com", "alice password")
            return await work()
        return asyncio.run(run())

    async def key(self, **extra):
        status, _, data = await self.client.request("POST", "/api/user/v1/clients", json.dumps({"name": "ai", **extra}).encode(), self.session)
        body = json.loads(data)
        self.assertEqual(status, 201, body)
        return {"authorization": f"Bearer {body['access_key_id']}:{body['secret']}", "host": "files.example.com"}

    async def rpc(self, auth, method, params=None, headers=None, ident=1, http="POST"):
        message = {"jsonrpc": "2.0", "method": method, **({"id": ident} if ident is not None else {}), **({"params": params} if params is not None else {})}
        status, _, data = await self.client.request(http, "/api/v1/mcp", json.dumps(message).encode(), {**auth, **(headers or {})})
        return status, (json.loads(data) if data else None)

    async def tool(self, auth, name, args):
        _, body = await self.rpc(auth, "tools/call", {"name": name, "arguments": args})
        return body["result"]

    def test_catalog_is_read_only_and_matches_the_handlers(self):
        tools = mcp.tool_list()
        self.assertEqual([tool["name"] for tool in tools], list(mcp.CATALOG))
        for tool in tools:
            self.assertEqual(TOOLS[tool["name"]].level, "read")
            self.assertTrue(tool["annotations"]["readOnlyHint"])
            self.assertFalse(tool["inputSchema"]["additionalProperties"])
            text = json.dumps(tool, ensure_ascii=False)
            for word in ("作用域", "propose", "request_scope", "管理员", "助手", "online"):
                self.assertNotIn(word, text, tool["name"])

    def test_legacy_clients_shake_hands_then_read(self):
        async def work():
            auth = await self.key(perms="ro")
            for wanted, given in (("2025-06-18", "2025-06-18"), ("2099-01-01", mcp.LEGACY[0])):
                status, body = await self.rpc(auth, "initialize", {"protocolVersion": wanted, "capabilities": {}, "clientInfo": {"name": "x", "version": "1"}})
                self.assertEqual((status, body["result"]["protocolVersion"], "tools" in body["result"]["capabilities"]), (200, given, True))
            self.assertEqual(await self.rpc(auth, "notifications/initialized", ident=None), (202, None))
            self.assertEqual((await self.rpc(auth, "ping"))[1]["result"], {})
            legacy = {"mcp-protocol-version": "2025-06-18"}
            status, body = await self.rpc(auth, "tools/list", {}, legacy)
            self.assertEqual((status, len(body["result"]["tools"]), "resultType" in body["result"]), (200, len(mcp.CATALOG), False))
            found = await self.tool(auth, "read_text_file", {"path": "/工作/合同.txt"})
            self.assertEqual((found["isError"], json.loads(found["content"][0]["text"])["content"]), (False, "租期三年，押一付三。"))
            listed = json.loads((await self.tool(auth, "list_folder", {}))["content"][0]["text"])
            self.assertEqual([item["path"] for item in listed["folders"]], ["/个人/", "/工作/"])
            image = (await self.tool(auth, "view_image", {"path": "/工作/图.png"}))["content"][0]
            self.assertEqual((image["type"], image["mimeType"], base64.b64decode(image["data"])), ("image", "image/png", PNG))
            self.assertEqual((await self.rpc(auth, "resources/list"))[1]["error"]["code"], mcp.METHOD_NOT_FOUND)
        self.go(work)

    def test_modern_clients_declare_the_version_on_every_request(self):
        async def work():
            auth = await self.key(perms="ro")
            head = lambda method, **extra: {"mcp-protocol-version": mcp.MODERN, "mcp-method": method, **extra}
            status, body = await self.rpc(auth, "server/discover", {"_meta": META}, head("server/discover"))
            self.assertEqual((status, body["result"]["resultType"], body["result"]["supportedVersions"][0], body["result"]["cacheScope"]), (200, "complete", mcp.MODERN, "private"))
            status, body = await self.rpc(auth, "tools/list", {"_meta": META}, head("tools/list"))
            self.assertEqual((status, body["result"]["resultType"], body["result"]["ttlMs"] >= 0), (200, "complete", True))
            params = {"_meta": META, "name": "search_files", "arguments": {"query": "合同"}}
            encoded = "=?base64?" + base64.b64encode(b"search_files").decode() + "?="
            for name in ("search_files", encoded):
                status, body = await self.rpc(auth, "tools/call", params, head("tools/call", **{"mcp-name": name}))
                self.assertEqual((status, "/工作/合同.txt" in body["result"]["content"][0]["text"], body["result"]["resultType"]), (200, True, "complete"))
            bad = [("tools/call", params, head("tools/call"), 400, mcp.HEADER_MISMATCH),
                   ("tools/call", params, head("tools/call", **{"mcp-name": "list_folder"}), 400, mcp.HEADER_MISMATCH),
                   ("tools/list", {"_meta": META}, head("tools/call"), 400, mcp.HEADER_MISMATCH),
                   ("tools/list", {"_meta": META}, {"mcp-method": "tools/list"}, 400, mcp.HEADER_MISMATCH),
                   ("tools/list", {"_meta": {VERSION: mcp.MODERN}}, head("tools/list"), 400, mcp.INVALID_PARAMS),
                   ("tools/list", {}, head("tools/list"), 400, mcp.INVALID_PARAMS),
                   ("tools/list", {"_meta": {**META, VERSION: "1900-01-01"}}, {"mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list"}, 400, mcp.UNSUPPORTED_VERSION),
                   ("prompts/list", {"_meta": META}, head("prompts/list"), 404, mcp.METHOD_NOT_FOUND)]
            for method, params, headers, code, error in bad:
                status, body = await self.rpc(auth, method, params, headers)
                self.assertEqual((status, body["error"]["code"], body["id"]), (code, error, 1), (method, headers))
                if error == mcp.UNSUPPORTED_VERSION:
                    self.assertIn(mcp.MODERN, body["error"]["data"]["supported"])
        self.go(work)

    def test_key_scope_private_space_and_trash_stay_closed(self):
        async def work():
            auth = await self.key(perms="ro", prefix="工作")
            self.assertIn("只能访问 /工作/", (await self.rpc(auth, "initialize", {}))[1]["result"]["instructions"])
            found = json.loads((await self.tool(auth, "search_files", {"query": "txt"}))["content"][0]["text"])
            self.assertEqual([item["path"] for item in found["files"]], ["/工作/合同.txt"])
            for path in ("/个人/日记.txt", "/", "/.tgdrive/private/x.txt", "../个人/日记.txt", "/工作/../个人/日记.txt", "私密:/x.txt", "附件:x"):
                for name in ("read_text_file", "get_file_info", "view_image"):
                    result = await self.tool(auth, name, {"path": path})
                    self.assertTrue(result["isError"], (name, path))
                    self.assertNotIn("request_scope", result["content"][0]["text"])
                    self.assertNotIn("下雨", str(result))
            status, _, _ = await self.client.request("PUT", "/api/v1/files?path=" + "a.txt", b"x", auth)
            self.assertEqual(status, 403, "只读密钥也不能写入")
            row = self.app.metadata.db.execute("SELECT detail FROM audit_log WHERE action='key.create'").fetchone()
            self.assertEqual(json.loads(row["detail"]), {"perms": "ro"}, "不记录文件夹范围")
        self.go(work)

    def test_rejects_bad_requests_without_leaking(self):
        async def work():
            auth = await self.key()
            self.assertEqual((await self.rpc({"host": "files.example.com"}, "ping"))[0], 401)
            self.assertEqual((await self.rpc(auth, "ping", headers={"origin": "https://evil.example.com"}))[0], 403)
            self.assertEqual((await self.rpc(auth, "ping", headers={"origin": "https://files.example.com"}))[0], 200)
            self.assertEqual((await self.rpc(auth, "ping", http="GET"))[0], 405)
            for body, code in ((b"{", mcp.PARSE_ERROR), (b"[]", mcp.INVALID_REQUEST), (b'{"jsonrpc":"2.0","id":null,"method":"ping"}', mcp.INVALID_REQUEST)):
                status, _, data = await self.client.request("POST", "/api/v1/mcp", body, auth)
                self.assertEqual((status, json.loads(data)["error"]["code"]), (400, code))
            self.assertEqual((await self.rpc(auth, "tools/call", {"name": "propose_delete", "arguments": {}}))[1]["error"]["code"], mcp.INVALID_PARAMS)
            result = await self.tool(auth, "read_media_text", {"path": "/工作/合同.txt", "online": True})
            self.assertIn("不支持的参数", result["content"][0]["text"])
            self.assertTrue((await self.tool(auth, "read_text_file", {"path": "/没有.txt"}))["isError"])
            for payload in ({"name": "ai", "perms": "admin"}, {"name": "ai", "prefix": "../x"}):
                status, _, _ = await self.client.request("POST", "/api/user/v1/clients", json.dumps(payload).encode(), self.session)
                self.assertEqual(status, 400)
            limiter = self.app.mcp.limiter
            for _ in range(mcp.CONCURRENT):
                limiter.enter("key:9")
            with self.assertRaises(ValueError):
                limiter.enter("key:9")
            limiter.leave("key:9")
            limiter.enter("key:9")
        self.go(work)

    def test_desktop_app_uses_the_same_tools_with_the_login_session(self):
        async def work():
            status, _, data = await self.client.request("GET", "/api/user/v1/mcp/tools", b"", self.session)
            self.assertEqual((status, len(json.loads(data)["tools"])), (200, len(mcp.CATALOG)))
            send = lambda payload, auth=self.session: self.client.request("POST", "/api/user/v1/mcp/call", json.dumps(payload).encode(), auth)
            status, _, data = await send({"name": "read_text_file", "arguments": {"path": "/个人/日记.txt"}, "timezone": "Asia/Shanghai"})
            self.assertEqual((status, "今天下雨" in json.loads(data)["content"][0]["text"]), (200, True))
            self.assertEqual((await send({"name": "propose_delete"}))[0], 400)
            self.assertIn((await send({"name": "list_folder"}, {"cookie": self.session["cookie"]}))[0], (401, 403), "需要 CSRF")
        self.go(work)

    def test_long_listings_are_cut_with_a_note(self):
        text = mcp.McpService._fit({"files": [{"path": f"/{'长' * 40}{index}"} for index in range(2000)], "next_cursor": "/x"})
        data = json.loads(text)
        self.assertLessEqual(len(text.encode()), mcp.RESULT_BYTES)
        self.assertNotIn("next_cursor", data)
        self.assertIn("更小的 limit", data["note"])


if __name__ == "__main__":
    unittest.main()
