import asyncio
import base64
import json
import smtplib
import ssl
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from tests.support import Client
from tgdrive.app import create_app
from tgdrive.authn import SessionManager, hash_password
from tgdrive.errors import NotReadyError
from tgdrive.mailer import send_mail, verification_message

# ---- 账号资料：邮箱登录名、昵称、头像，以及旧用户名账号改为邮箱 ----

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")


class AccountProfileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "Admin@Example.com", "admin password", nickname="  站长  ")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def call(self, method, path, payload=None, headers=None):
        body = json.dumps(payload).encode() if payload is not None else b""
        status, response_headers, data = asyncio.run(self.client.request(method, path, body, headers or {}))
        try:
            return status, json.loads(data) if data else None, response_headers
        except ValueError:
            return status, data, response_headers

    def login(self, username, password):
        return asyncio.run(self.client.login("user", username, password))

    def test_new_accounts_require_unique_lowercase_email(self):
        admin = self.login("admin@example.com", "admin password")
        status, me, _ = self.call("GET", "/api/auth/v1/me", headers=admin)
        self.assertEqual((me["username"], me["nickname"], me["display_name"], me["needs_email"]), ("admin@example.com", "站长", "站长", False))
        for name in ("bob", "bob@", "bob@example", "a b@example.com"):
            self.assertEqual(self.call("POST", "/api/admin/v1/users", {"username": name, "password": "bob password"}, admin)[0], 400, name)
        self.assertEqual(self.call("POST", "/api/admin/v1/users", {"username": "ALICE@example.com", "password": "x password"}, admin)[0], 400)
        status, body, _ = self.call("POST", "/api/admin/v1/users", {"username": " Bob@Example.COM ", "password": "bob password", "nickname": "Bob"}, admin)
        self.assertEqual((status, body["username"], body["nickname"]), (201, "bob@example.com", "Bob"))
        users = {user["username"]: user for user in self.call("GET", "/api/admin/v1/users", headers=admin)[1]}
        # 未设置昵称时显示邮箱 @ 前面的部分。
        self.assertEqual((users["alice@example.com"]["display_name"], users["bob@example.com"]["display_name"]), ("alice", "Bob"))
        self.assertEqual(self.login("BOB@example.com", "bob password")["x-csrf-token"] != "", True)

    def test_legacy_username_logs_in_and_changes_to_email(self):
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE users SET username='admin' WHERE role='admin'")
        admin = self.login("admin", "admin password")
        status, me, _ = self.call("GET", "/api/auth/v1/me", headers=admin)
        self.assertEqual((me["username"], me["needs_email"], me["display_name"]), ("admin", True, "站长"))
        self.assertEqual(self.call("POST", "/api/auth/v1/email", {"email": "owner@example.com", "password": "wrong"}, admin)[0], 400)
        self.assertEqual(self.call("POST", "/api/auth/v1/email", {"email": "alice@example.com", "password": "admin password"}, admin)[0], 400)
        self.assertEqual(self.call("POST", "/api/auth/v1/email", {"email": "not-an-email", "password": "admin password"}, admin)[0], 400)
        status, body, _ = self.call("POST", "/api/auth/v1/email", {"email": "Owner@Example.com", "password": "admin password"}, admin)
        self.assertEqual((status, body["username"], body["needs_email"]), (200, "owner@example.com", False))
        # 当前会话继续有效并使用新登录名；旧用户名不能再登录，新邮箱可以。
        self.assertEqual(self.call("GET", "/api/auth/v1/me", headers=admin)[1]["username"], "owner@example.com")
        self.assertEqual(self.call("POST", "/api/auth/v1/login", {"username": "admin", "password": "admin password"})[0], 401)
        self.login("owner@example.com", "admin password")
        audit = self.app.metadata.db.execute("SELECT actor, target FROM audit_log WHERE action='account.email' AND ok=1").fetchone()
        self.assertEqual(tuple(audit), ("admin", "owner@example.com"))

    def test_nickname_and_avatar(self):
        alice = self.login("alice@example.com", "alice password")
        status, body, _ = self.call("POST", "/api/auth/v1/profile", {"nickname": "  爱丽丝  "}, alice)
        self.assertEqual((status, body["nickname"], body["display_name"]), (200, "爱丽丝", "爱丽丝"))
        self.assertEqual(self.call("POST", "/api/auth/v1/profile", {"nickname": "x" * 33}, alice)[0], 400)
        self.assertEqual(self.call("POST", "/api/auth/v1/profile", {"nickname": ""}, alice)[1]["display_name"], "alice")
        # 头像：只接受 JPEG / PNG / WebP 且不超过 256 KB。
        self.assertEqual(self.call("GET", "/api/auth/v1/avatar", headers=alice)[0], 404)
        self.assertEqual(self.call("POST", "/api/auth/v1/avatar", {"data": base64.b64encode(b"GIF89a....").decode()}, alice)[0], 400)
        self.assertEqual(self.call("POST", "/api/auth/v1/avatar", {"data": base64.b64encode(PNG + b"\0" * 300_000).decode()}, alice)[0], 400)
        status, body, _ = self.call("POST", "/api/auth/v1/avatar", {"data": "data:image/png;base64," + base64.b64encode(PNG).decode()}, alice)
        self.assertEqual(status, 200)
        version = body["avatar_version"]
        self.assertTrue(version)
        status, data, headers = self.call("GET", f"/api/auth/v1/avatar?v={version}", headers=alice)
        self.assertEqual((status, data, headers["content-type"]), (200, PNG, "image/png"))
        self.assertIn("immutable", headers["cache-control"])
        # 管理员可以读取用户头像；普通用户不能读取管理员接口。
        admin = self.login("admin@example.com", "admin password")
        self.assertEqual(self.call("GET", f"/api/admin/v1/users/{self.alice.id}/avatar", headers=admin)[0], 200)
        self.assertEqual(self.call("GET", f"/api/admin/v1/users/{self.alice.id}/avatar", headers=alice)[0], 403)
        users = {user["username"]: user for user in self.call("GET", "/api/admin/v1/users", headers=admin)[1]}
        self.assertEqual(users["alice@example.com"]["avatar_version"], version)
        status, body, _ = self.call("POST", "/api/auth/v1/avatar/delete", {}, alice)
        self.assertEqual((status, body["avatar_version"]), (200, None))
        self.assertEqual(self.call("GET", "/api/auth/v1/avatar", headers=alice)[0], 404)

    def test_public_share_shows_sharer_nickname_and_avatar_only(self):
        from tgdrive.objects import Scope
        scope = Scope(self.alice.bucket_id)
        asyncio.run(self.app.objects.put_directory_marker(scope, "docs/"))
        token = self.app.objects.set_public(scope, "docs/", True).public_token
        # 没有昵称时不显示分享者，不能退回邮箱或邮箱前缀。
        status, body, _ = self.call("GET", f"/api/public/v1/objects/{token}")
        self.assertEqual((status, body["sharer"]), (200, None))
        self.assertNotIn("alice", json.dumps(body))
        self.assertEqual(self.call("GET", f"/api/public/v1/objects/{token}/avatar")[0], 404)
        alice = self.login("alice@example.com", "alice password")
        self.call("POST", "/api/auth/v1/profile", {"nickname": "爱丽丝"}, alice)
        version = self.call("POST", "/api/auth/v1/avatar", {"data": base64.b64encode(PNG).decode()}, alice)[1]["avatar_version"]
        body = self.call("GET", f"/api/public/v1/objects/{token}")[1]
        self.assertEqual(body["sharer"], {"nickname": "爱丽丝", "avatar_version": version})
        status, data, _ = self.call("GET", f"/api/public/v1/objects/{token}/avatar?v={version}")
        self.assertEqual((status, data), (200, PNG))
        # 带密码的分享：验证前既不返回分享者，也读不到头像。
        self.app.objects.update_share(scope, "docs/", password="share password")
        body = self.call("GET", f"/api/public/v1/objects/{token}")[1]
        self.assertEqual((body["password_required"], "sharer" in body), (True, False))
        self.assertEqual(self.call("GET", f"/api/public/v1/objects/{token}/avatar")[0], 403)

    def test_avatar_is_removed_with_the_account(self):
        alice = self.login("alice@example.com", "alice password")
        self.call("POST", "/api/auth/v1/avatar", {"data": base64.b64encode(PNG).decode()}, alice)
        admin = self.login("admin@example.com", "admin password")
        status, _, _ = self.call("POST", f"/api/admin/v1/users/{self.alice.id}/delete", {"confirm": "alice@example.com"}, admin)
        self.assertEqual(status, 200)
        self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM user_avatars").fetchone()[0], 0)


# ---- 注册的认证边界、原子核销、验证码生命周期与邮件秘密保护 ----

SMTP = {"host": "smtp.example.com", "port": 465, "security": "ssl", "username": "mailer@example.com",
        "sender": "noreply@example.com", "sender_name": "Tessera 文件空间"}


class RegistrationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="tgdrive-registration-test-")
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.admin = self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.service = self.app.registration
        self.client = Client(self.app)
        self.messages = []
        self.service.sender = lambda config, password, message: self.messages.append(message)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    async def request(self, method, route, body=None, headers=None):
        status, response_headers, data = await self.client.request(method, route,
            json.dumps(body).encode() if body is not None else b"",
            {"content-type": "application/json", **(headers or {})})
        return status, json.loads(data) if data else None, response_headers

    def enable(self, *, email=False, invite=True, quota=10 * 1024 ** 3):
        return self.service.configure({"enabled": True, "email_enabled": email, "invite_enabled": invite,
            "default_quota_bytes": quota, "smtp": SMTP, "smtp_password": "smtp-secret-password"})

    def invites(self, count=1, **options):
        return self.service.create_invitations({"count": count, "expires_at": time.time() + 3600, **options}, self.admin.id)["invites"]

    async def register(self, email="new@example.com", **options):
        return await self.request("POST", "/api/auth/v1/register", {"email": email, "password": "new user password", **options})

    async def send_code(self, email="new@example.com", code=804321):
        with patch("tgdrive.registration.secrets.randbelow", return_value=code):
            return await self.request("POST", "/api/auth/v1/registration/code", {"email": email})

    async def test_registration_starts_closed_and_lock_pauses_both_methods(self):
        status, config, headers = await self.request("GET", "/api/auth/v1/registration")
        self.assertEqual(status, 200)
        self.assertFalse(config["enabled"])
        self.assertNotIn("smtp", config)
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual((await self.register(method="invite", invite_code="x" * 24))[0], 400)
        self.assertEqual((await self.send_code())[0], 400)
        self.enable(email=True)
        invite = self.invites()[0]
        self.app.keystore.lock()
        self.assertFalse((await self.request("GET", "/api/auth/v1/registration"))[1]["available"])
        self.assertEqual((await self.register(method="invite", invite_code=invite["code"]))[0], 503)
        self.assertEqual((await self.send_code())[0], 503)

    async def test_admin_endpoints_require_role_csrf_and_hide_password(self):
        self.enable(email=True)
        self.app.accounts.create_user("alice@example.com", "alice password")
        ordinary = await self.client.login("user", "alice@example.com", "alice password")
        admin = await self.client.login("user", "admin@example.com", "admin password")
        for method, route, payload in (("GET", "/registration", None), ("POST", "/registration", {"enabled": False}),
                ("GET", "/registration/invites", None), ("POST", "/registration/invites", {"count": 1}),
                ("POST", "/registration/test-email", {"email": "recipient@example.com"}),
                ("POST", "/registration/invites/1/revoke", {})):
            route = "/api/admin/v1" + route
            self.assertEqual((await self.request(method, route, payload))[0], 401)
            self.assertEqual((await self.request(method, route, payload, ordinary))[0], 403)
            if method == "POST":
                self.assertEqual((await self.request(method, route, payload, {"cookie": admin["cookie"]}))[0], 403)
        status, config, _ = await self.request("GET", "/api/admin/v1/registration", headers=admin)
        self.assertEqual(status, 200)
        self.assertTrue(config["smtp"]["has_password"])
        self.assertNotIn("smtp-secret-password", json.dumps(config))
        status, _, _ = await self.request("POST", "/api/admin/v1/registration/test-email", {"email": "recipient@example.com"}, admin)
        self.assertEqual(status, 200)
        self.assertIn("邮件服务已就绪", self.messages[-1].get_body(preferencelist=("plain",)).get_content())

    async def test_invite_creates_only_normal_user_with_snapshot_quota_and_no_session(self):
        self.enable(quota=12345)
        invite = self.invites()[0]
        self.service.configure({"default_quota_bytes": 67890})
        status, account, headers = await self.register(email="New@Example.COM", method="invite", invite_code=invite["code"], role="admin", quota_bytes=None)
        self.assertEqual(status, 201)
        self.assertEqual(account, {"username": "new@example.com", "quota_bytes": 12345})
        self.assertNotIn("set-cookie", headers)
        row = self.app.metadata.db.execute("SELECT u.role,b.quota_bytes FROM users u JOIN buckets b ON u.bucket_id=b.id WHERE u.username='new@example.com'").fetchone()
        self.assertEqual(tuple(row), ("user", 12345))
        self.assertEqual((await self.register("other@example.com", method="invite", invite_code=invite["code"]))[0], 400)
        login = await self.client.login("user", "new@example.com", "new user password")
        self.assertEqual((await self.request("GET", "/api/auth/v1/me", headers=login))[1]["quota_bytes"], 12345)
        logs = json.dumps([dict(row) for row in self.app.metadata.db.execute("SELECT * FROM audit_log")])
        self.assertNotIn(invite["code"], logs)
        self.assertNotIn("new user password", logs)
        self.assertIn("user.register", logs)

    async def test_failed_registration_does_not_consume_invite(self):
        self.enable()
        invite = self.invites()[0]
        self.assertEqual((await self.register("admin@example.com", method="invite", invite_code=invite["code"]))[0], 400)
        row = self.app.metadata.db.execute("SELECT used_at FROM registration_invites WHERE id=?", (invite["id"],)).fetchone()
        self.assertIsNone(row["used_at"])
        self.assertEqual((await self.register(method="invite", invite_code=invite["code"]))[0], 201)

    async def test_invite_expiry_revocation_pagination_and_validation(self):
        self.enable()
        invitations = self.invites(3, quota_bytes=0)
        with patch("tgdrive.registration.time.time", return_value=invitations[0]["expires_at"] + 1):
            self.assertEqual((await self.register(method="invite", invite_code=invitations[0]["code"]))[0], 400)
        self.service.revoke_invitation(invitations[1]["id"])
        self.assertEqual((await self.register(method="invite", invite_code=invitations[1]["code"]))[0], 400)
        first = self.service.list_invitations(limit=2)
        second = self.service.list_invitations(first["next_cursor"], limit=2)
        self.assertEqual([item["id"] for item in first["invites"] + second["invites"]], [3, 2, 1])
        self.assertEqual(self.service.list_invitations(status="active")["total"], 2)
        for options in ({"count": 101}, {"count": True}, {"expires_at": time.time() - 1}, {"quota_bytes": -1}, {"quota_bytes": True}):
            with self.assertRaises(ValueError):
                self.invites(**options)

    async def test_email_code_is_hashed_single_use_and_mail_has_html_and_text(self):
        self.enable(email=True, invite=False, quota=56789)
        status, _, _ = await self.send_code()
        self.assertEqual(status, 200)
        message = self.messages[-1]
        self.assertIn("804321", message.get_body(preferencelist=("plain",)).get_content())
        html = message.get_body(preferencelist=("html",)).get_content()
        self.assertIn("804321", html)
        self.assertIn("10 分钟", html)
        self.assertIn("Tessera", html)
        self.assertNotIn(b"804321", self.service._codes["new@example.com"].digest)
        self.assertEqual((await self.register(method="email", email_code="804321"))[0], 201)
        self.assertNotIn("new@example.com", self.service._codes)
        self.assertEqual((await self.register(method="email", email_code="804321"))[0], 400)
        self.assertEqual((await self.register("other@example.com", method="email", email_code="804321"))[0], 400)

    async def test_code_resend_expiration_and_five_wrong_guesses(self):
        self.enable(email=True)
        self.assertEqual((await self.send_code())[0], 200)
        self.assertEqual((await self.send_code())[0], 429)
        self.service._codes["new@example.com"].sent -= 61
        self.assertEqual((await self.send_code(code=227799))[0], 200)
        self.assertEqual((await self.register(method="email", email_code="804321"))[0], 400)
        for _ in range(4):
            self.assertEqual((await self.register(method="email", email_code="000000"))[0], 400)
        self.assertNotIn("new@example.com", self.service._codes)
        self.assertEqual((await self.send_code("expired@example.com"))[0], 200)
        self.service._codes["expired@example.com"].expires -= 601
        self.assertEqual((await self.register("expired@example.com", method="email", email_code="804321"))[0], 400)

    async def test_same_invite_cannot_register_twice_concurrently(self):
        self.enable()
        invite = self.invites()[0]
        results = await asyncio.gather(self.register("first@example.com", method="invite", invite_code=invite["code"]),
                                       self.register("second@example.com", method="invite", invite_code=invite["code"]))
        self.assertEqual(sorted(result[0] for result in results), [201, 400])

    async def test_disable_during_password_calculation_is_rechecked(self):
        self.enable()
        invite = self.invites()[0]
        encoded = hash_password("new user password")
        async def interrupted(*args, **kwargs):
            self.service.configure({"enabled": False})
            return encoded
        with patch.object(self.app.accounts.password_work, "run", side_effect=interrupted):
            self.assertEqual((await self.register(method="invite", invite_code=invite["code"]))[0], 400)
        self.assertIsNone(self.app.metadata.db.execute("SELECT used_at FROM registration_invites WHERE id=?", (invite["id"],)).fetchone()["used_at"])
        self.assertIsNone(self.app.metadata.db.execute("SELECT 1 FROM users WHERE username='new@example.com'").fetchone())

    async def test_configuration_clears_codes_and_rotation_keeps_secrets_usable(self):
        self.enable(email=True)
        invite = self.invites()[0]
        await self.send_code()
        self.service.configure({"default_quota_bytes": None})
        self.assertEqual(self.service._codes, {})
        raw = self.app.metadata.db.execute("SELECT value FROM settings WHERE key='registration.smtp_password'").fetchone()["value"]
        self.assertNotIn("smtp-secret-password", raw)
        self.app.keystore.rotate("encryption passphrase", "new encryption passphrase")
        self.assertEqual(self.service._smtp_password(), "smtp-secret-password")
        self.assertEqual(self.service.list_invitations()["invites"][0]["code"], invite["code"])
        self.assertEqual((await self.register(method="invite", invite_code=invite["code"]))[0], 201)

    async def test_json_origin_and_smtp_configuration_validation(self):
        self.enable(email=True)
        status, _, _ = await self.client.request("POST", "/api/auth/v1/register", b'{"email":"new@example.com"}', {"content-type": "text/plain"})
        self.assertEqual(status, 400)
        self.app.settings.update({"public_base_url": "https://drive.example.com"})
        status, _, _ = await self.request("POST", "/api/auth/v1/registration/code", {"email": "new@example.com"}, {"origin": "https://other.example.com"})
        self.assertEqual(status, 403)
        for patch_values in ({"enabled": True, "email_enabled": False, "invite_enabled": False},
                             {"smtp": {"security": "none"}}, {"smtp": {"sender_name": "bad\r\nBcc:bad@example.com"}}):
            with self.assertRaises(ValueError):
                self.service.configure(patch_values)


class RegistrationMailTests(unittest.TestCase):
    def test_smtp_uses_tls_certificate_validation_and_plaintext_fallback(self):
        message = verification_message(SMTP["sender"], SMTP["sender_name"], "new@example.com", "804321")
        for security, constructor in (("ssl", "SMTP_SSL"), ("starttls", "SMTP")):
            with self.subTest(security=security), patch("tgdrive.mailer.smtplib." + constructor) as factory:
                smtp = MagicMock()
                factory.return_value.__enter__.return_value = smtp
                send_mail({**SMTP, "security": security}, "test-password", message)
                context = factory.call_args.kwargs["context"] if security == "ssl" else smtp.starttls.call_args.kwargs["context"]
                self.assertTrue(context.check_hostname)
                self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
                smtp.login.assert_called_once_with(SMTP["username"], "test-password")
                smtp.send_message.assert_called_once()
        self.assertIsNotNone(message.get_body(preferencelist=("plain",)))
        self.assertIsNotNone(message.get_body(preferencelist=("html",)))

    def test_smtp_error_does_not_expose_upstream_credentials(self):
        message = verification_message(SMTP["sender"], SMTP["sender_name"], "new@example.com", "804321")
        with patch("tgdrive.mailer.smtplib.SMTP_SSL", side_effect=smtplib.SMTPAuthenticationError(535, b"leaked-secret")):
            with self.assertRaises(ValueError) as caught:
                send_mail(SMTP, "test-password", message)
            self.assertNotIn("leaked-secret", str(caught.exception))
            self.assertIn("认证失败", str(caught.exception))


# ---- M16：审计日志、原子创建访问密钥与内存中会话状态的上限 ----

class OperationsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def request(self, method, path, payload=None, headers=None):
        status, _, data = asyncio.run(self.client.request(method, path, json.dumps(payload).encode() if payload is not None else b"", headers or {}))
        return status, json.loads(data) if data else None

    def events(self, admin):
        return self.request("GET", "/api/admin/v1/audit", headers=admin)[1]["events"]

    def test_security_events_are_recorded_without_secrets(self):
        self.request("POST", "/api/user/v1/login", {"username": "alice@example.com", "password": "WRONG-password"})
        user = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        _, created = self.request("POST", "/api/user/v1/clients", {"name": "nas"}, user)
        self.request("POST", "/api/user/v1/password", {"old_password": "alice password", "new_password": "brand new password"}, user)
        self.request("POST", f"/api/admin/v1/users/{self.alice.id}/quota", {"quota_bytes": 1024}, admin)
        self.request("POST", "/api/admin/v1/settings", {"s3_endpoint": "https://s3.example.com"}, admin)
        self.request("POST", "/api/admin/v1/bots", {"name": "main", "token": "123456:" + "x" * 30, "channel_id": "-1001234567"}, admin)
        status, bots = self.request("GET", "/api/admin/v1/bots", headers=admin)
        self.assertEqual((status, bots[0]["chunk_count"], bots[0]["stored_bytes"]), (200, 0, 0))
        self.assertNotIn("token", bots[0])
        self.assertEqual(self.request("GET", "/api/admin/v1/bots", headers=user)[0], 403)
        events = self.events(admin)
        summary = [(event["action"], event["actor"], event["ok"]) for event in reversed(events)]
        self.assertEqual(summary, [
            ("user.login", "alice@example.com", False), ("user.login", "alice@example.com", True), ("admin.login", "admin@example.com", True),
            ("key.create", "alice@example.com", True), ("user.password", "alice@example.com", True), ("user.quota", "admin@example.com", True),
            ("settings.update", "admin@example.com", True), ("bot.create", "admin@example.com", True),
        ])
        key_event = next(event for event in events if event["action"] == "key.create")
        self.assertEqual(key_event["target"], created["access_key_id"])
        dump = json.dumps(events, ensure_ascii=False)
        for secret in ("WRONG-password", "alice password", "brand new password", "admin password", created["secret"], "x" * 30):
            self.assertNotIn(secret, dump)
        # 失败记录带错误码，并可按动作或失败筛选。
        failed = self.request("GET", "/api/admin/v1/audit?failed=1", headers=admin)[1]["events"]
        self.assertEqual([(event["action"], event["detail"]["error"]) for event in failed], [("user.login", "unauthorized")])
        self.assertEqual({event["action"] for event in self.request("GET", "/api/admin/v1/audit?action=user.", headers=admin)[1]["events"]},
                         {"user.login", "user.password", "user.quota"})
        # 普通用户不能读取审计日志。
        self.assertEqual(self.request("GET", "/api/admin/v1/audit", headers=user)[0], 403)

    def test_lock_and_logout_record_the_actor(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        self.request("POST", "/api/admin/v1/lock", headers=admin)
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        events = self.events(admin)
        lock = next(event for event in events if event["action"] == "system.lock")
        self.assertEqual((lock["actor"], lock["ok"]), ("admin@example.com", True))

    def test_file_privacy_is_enforced_on_write_and_legacy_reads(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        from tgdrive.audit import AuditLog
        audit = AuditLog(self.app.metadata)
        audit.record("object.public", actor_type="user", actor="alice@example.com", ok=True,
                     target="私人报告.pdf", detail={"public": True, "count": 1, "path": "私人报告.pdf"})
        audit.record("client.grant", actor_type="user", actor="alice@example.com", ok=True,
                     detail={"prefix": "私人目录/", "perms": "ro", "bucket_id": self.alice.bucket_id})
        audit.record("key.create", actor_type="user", actor="alice@example.com", ok=True,
                     detail={"name": "私人目录备份"})
        raw = self.app.metadata.db.execute("SELECT target,detail FROM audit_log WHERE action='object.public'").fetchone()
        self.assertIsNone(raw["target"])
        self.assertNotIn("私人", raw["detail"])
        # 模拟升级前已经写入的记录；读取时脱敏，不修改历史数据库行。
        with self.app.metadata.transaction() as db:
            db.execute("INSERT INTO audit_log(ts,actor_type,actor,action,target,ok,detail) VALUES(1,'user','alice@example.com','share.save',?,1,?)",
                       ("私人旧目录/", json.dumps({"saved": 2, "destination": "私人旧目录/"})))
        events = self.events(admin)
        dump = json.dumps(events, ensure_ascii=False)
        self.assertNotIn("私人", dump)
        legacy = next(event for event in events if event["action"] == "share.save")
        self.assertEqual((legacy["target"], legacy["detail"]), (None, {"saved": 2}))

    def test_audit_pagination(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        for _ in range(7):
            self.request("POST", f"/api/admin/v1/users/{self.alice.id}/status", {"status": "active"}, admin)
        first = self.request("GET", "/api/admin/v1/audit?limit=5", headers=admin)[1]
        second = self.request("GET", f"/api/admin/v1/audit?limit=5&cursor={first['next_cursor']}", headers=admin)[1]
        ids = [event["id"] for event in first["events"] + second["events"]]
        self.assertEqual(ids, sorted(ids, reverse=True))
        self.assertEqual(len(set(ids)), 8)
        self.assertIsNone(second["next_cursor"])

    def test_admin_can_delete_one_event_and_clear_all_pages(self):
        from tgdrive.audit import AuditLog
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        audit = AuditLog(self.app.metadata)
        for index in range(40):
            audit.record("user.status", actor_type="admin", actor="admin@example.com", ok=index % 2 == 0)
        original = self.events(admin)
        event_id = original[0]["id"]
        status, body = self.request("POST", f"/api/admin/v1/audit/{event_id}/delete", headers=admin)
        self.assertEqual((status, body), (200, {"deleted": 1}))
        self.assertNotIn(event_id, [event["id"] for event in self.events(admin)])
        deleted = self.events(admin)[0]
        self.assertGreater(deleted["id"], event_id)
        self.assertEqual((deleted["action"], deleted["target"], deleted["detail"], deleted["actor"]),
                         ("audit.delete", str(event_id), {"deleted": 1}, "admin@example.com"))
        self.assertEqual(self.request("POST", f"/api/admin/v1/audit/{event_id}/delete", headers=admin)[0], 404)
        self.assertEqual(self.request("POST", "/api/admin/v1/audit/clear", headers=admin)[0], 400)
        self.assertTrue(set(event["id"] for event in original[1:]) <= set(event["id"] for event in self.events(admin)))
        total = len(self.events(admin))
        last_id = self.events(admin)[0]["id"]
        status, body = self.request("POST", "/api/admin/v1/audit/clear", {"confirm": "清空"}, admin)
        self.assertEqual((status, body), (200, {"deleted": total}))
        remaining = self.events(admin)
        self.assertEqual(len(remaining), 1)
        self.assertGreater(remaining[0]["id"], last_id)
        self.assertEqual((remaining[0]["action"], remaining[0]["actor"], remaining[0]["detail"]),
                         ("audit.clear", "admin@example.com", {"deleted": total}))

    def test_audit_mutations_require_admin_and_csrf(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        user = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        event_id = self.events(admin)[-1]["id"]
        for route, payload in ((f"/audit/{event_id}/delete", None), ("/audit/clear", {"confirm": "清空"})):
            with self.subTest(route=route):
                path = "/api/admin/v1" + route
                self.assertEqual(self.request("POST", path, payload, user)[0], 403)
                self.assertEqual(self.request("POST", path, payload, {"cookie": admin["cookie"]})[0], 403)
                self.assertEqual(self.request("POST", path, payload)[0], 401)
                self.assertIsNotNone(self.app.metadata.db.execute("SELECT id FROM audit_log WHERE id=?", (event_id,)).fetchone())

    def test_key_creation_is_atomic(self):
        clients = self.app.s3.auth
        self.app.keystore.lock()
        with self.assertRaises(NotReadyError):
            clients.create_client_with_key("half", owner_user_id=self.alice.id, grants=[(self.alice.bucket_id, "", "rw")])
        self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM clients").fetchone()[0], 0)

    def test_session_state_is_bounded(self):
        manager = SessionManager(ttl=60)
        manager.MAX_TRACKED_FAILURES = 50
        for index in range(500):
            manager.record_failure(f"random-{index}")
        self.assertLessEqual(len(manager._failures), 50)
        manager.record_failure("alice@example.com")
        self.assertIn("alice@example.com", manager._failures)
        expired = SessionManager(ttl=-1)
        for index in range(20):
            expired.create(index, f"u{index}", "user")
        self.assertLessEqual(len(expired._sessions), 1)


class AuditLabelTests(unittest.TestCase):
    def test_every_audited_action_has_a_label(self):
        # 控制台直接展示 label；漏掉的动作会显示成 assistant.action.confirm 这样的英文代码并撑乱表格。
        from tgdrive.asgi import TgDriveASGI
        from tgdrive.audit import ACTIONS
        actions = {action for routes in TgDriveASGI._AUDITED.values() for action in routes.values()}
        actions |= {"assistant.action.auto"}  # 完全访问模式自动执行，由助手服务直接写入
        actions |= {"telegram.link"}  # 在 Telegram 私聊里完成绑定，由交互机器人直接写入
        self.assertEqual(sorted(actions - ACTIONS.keys()), [])
