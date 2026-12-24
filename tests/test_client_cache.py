"""浏览器本地缓存（docs/client-cache-design.md）：密钥派生与绑定、对账范围、私密授权、策略与 Service Worker 注册限制。"""
import asyncio
import json
import tempfile
import time
import unittest
from unittest.mock import patch
from pathlib import Path

from tests.test_public_links import Client
from tgdrive.app import create_app
from tgdrive.objects import PRIVATE_PREFIX, Scope

DEVICE = "device-aaaaaaaaaaaaaaaaaaaa"
OTHER_DEVICE = "device-bbbbbbbbbbbbbbbbbbbb"


class ClientCacheTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.temp.name) / "data"
        self.app = create_app(self.data_dir, secure_cookies=False)
        self.client = Client(self.app)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.bob = self.app.accounts.create_user("bob@example.com", "bob password")
        self.user = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        self.admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        self.scope = Scope(self.alice.bucket_id)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def call(self, method, path, payload=None, headers=None):
        body = json.dumps(payload).encode() if payload is not None else b""
        status, response_headers, data = asyncio.run(self.client.request(method, path, body, self.user if headers is None else headers))
        is_json = response_headers.get("content-type", "").startswith("application/json")
        return status, (json.loads(data) if data and is_json else data), response_headers

    def put(self, key, data=b"content", content_type=None):
        return asyncio.run(self.app.objects.put_object(Scope(self.alice.bucket_id, private_access=True), key, data,
                                                       content_type=content_type))

    def session(self, device=DEVICE, headers=None):
        status, data, response = self.call("POST", "/api/user/v1/cache/session", {"device": device}, headers)
        self.assertEqual(status, 200, data)
        self.assertEqual(response["cache-control"], "no-store")
        return data

    def unlock(self):
        status, data, _ = self.call("POST", "/api/user/v1/private/setup", {"password": "alice password"})
        self.assertIn(status, (200, 201), data)
        return {**self.user, "x-private-access": data["access"]}

    def test_tier_key_is_stable_and_bound_to_device_password_and_epoch(self):
        first = self.session()
        self.assertEqual(first, self.session(), "同一设备重复获取得到同一把密钥")
        self.assertEqual(first["bucket_id"], self.alice.bucket_id)
        self.assertTrue(first["policy"]["enabled"])
        self.assertNotEqual(first["key"], self.session(OTHER_DEVICE)["key"])
        self.assertEqual(first["namespace"], self.session(OTHER_DEVICE)["namespace"], "命名空间只区分账号")
        bob = asyncio.run(self.client.login("user", "bob@example.com", "bob password"))
        self.assertNotEqual(first["namespace"], self.session(headers=bob)["namespace"])
        self.assertEqual(self.call("POST", "/api/user/v1/cache/reset", {}, {"cookie": self.user["cookie"]})[0], 403, "重置需要 CSRF")
        self.assertEqual(self.call("POST", "/api/user/v1/cache/reset", {})[0], 200)
        reset = self.session()
        self.assertNotEqual(first["key"], reset["key"])
        self.assertEqual(first["namespace"], reset["namespace"])
        status, _, _ = self.call("POST", "/api/user/v1/password", {"old_password": "alice password", "new_password": "alice new password"})
        self.assertIn(status, (200, 204))
        self.assertNotEqual(reset["key"], self.session()["key"], "改密码后旧缓存无法解开")

    def test_master_key_survives_passphrase_rotation(self):
        key = self.session()["key"]
        self.app.keystore.rotate("encryption passphrase", "another encryption passphrase")
        self.app.client_cache._cached = None
        self.assertEqual(self.session()["key"], key)

    def test_session_requires_login_and_valid_device(self):
        self.assertEqual(self.call("POST", "/api/user/v1/cache/session", {"device": DEVICE}, {})[0], 401)
        self.assertEqual(self.call("POST", "/api/user/v1/cache/session", {"device": "short"})[0], 400)
        self.assertIn("key", self.session())

    def test_index_manifest_is_scoped_versioned_and_metadata_only(self):
        uri = "/api/user/v1/cache/index-files"
        self.session()
        for key in ["相册/1.txt", "相册/子目录/2.txt", "其他/3.txt", ".tgdrive/private/4.txt"]:
            self.put(key)
        status, page, headers = self.call("POST", uri, {"root": "相册/"})
        self.assertEqual((status, headers["cache-control"]), (200, "no-store"))
        self.assertEqual([f["key"] for f in page["files"]], ["相册/1.txt", "相册/子目录/2.txt"])
        self.assertIsNone(page["cursor"])
        first = page["files"][0]
        self.assertNotIn("blob_uuid", first)
        self.assertAlmostEqual(first["modified"], time.time(), delta=60)
        self.assertEqual(first["source"], page["files"][1]["source"])
        self.assertEqual([f["key"] for f in self.call("POST", uri, {"root": "", "paths": ["相册/1.txt"]})[1]["files"]], ["相册/1.txt"])
        self.assertEqual(len(self.call("POST", uri, {"root": ""})[1]["files"]), 3)
        self.assertEqual(self.call("POST", uri, {"root": ""}, self.admin)[1]["files"], [])
        self.assertNotEqual(self.call("POST", uri, {"root": ".tgdrive/private/"})[0], 200)
        self.assertNotEqual(self.call("POST", uri, {"root": "", "paths": [".tgdrive/private/4.txt"]})[0], 200)
        self.assertNotEqual(self.call("POST", uri, {"root": ""}, {**self.user, "x-csrf-token": "wrong"})[0], 200)
        self.assertEqual(self.call("POST", uri, {"root": "相册/", "cursor": "其他/3.txt"})[0], 400)
        self.put("相册/1.txt", b"changed")
        self.assertNotEqual(self.call("POST", uri, {"root": "相册/"})[1]["files"][0]["source"], first["source"])

    def test_index_journal_covers_moves_deletes_and_rollback_without_private_paths(self):
        uri = "/api/user/v1/cache/index-files"
        mark = self.call("POST", uri, {"root": "", "since": 1e10})[1]["journal"]
        read = lambda cursor: self.call("POST", uri, {"root": "", "journal": cursor})[1]
        self.put("合同/样本.txt")
        self.put("合同/样本.txt", b"new")
        self.put(".tgdrive/private/不公开.txt")
        asyncio.run(self.app.objects.put_object(Scope(self.bob.bucket_id), "另外的账号.txt", b"test"))
        self.app.objects.move(self.scope, "合同/", "项目/合同/")
        moved = read(mark)
        self.assertTrue(any(item.get("to") == "项目/合同/" and item["key"] == "合同/" and item["seq"] > 0
                            for item in moved["changes"]))
        self.assertEqual({item["key"] for item in moved["changes"]}, {"合同/样本.txt", "项目/合同/样本.txt", "合同/"})
        self.assertGreaterEqual(sum(item["key"] == "合同/样本.txt" for item in moved["changes"]), 3)
        before = moved["journal"]
        with self.assertRaises(RuntimeError):
            with self.app.metadata.transaction():
                self.app.objects.move(self.scope, "项目/合同/", "撤销/")
                raise RuntimeError("rollback")
        self.assertEqual(read(before)["changes"], [])
        self.assertEqual(self.call("POST", "/api/user/v1/trash", {"paths": ["项目/合同/"]})[0], 200)
        trashed = read(before)
        self.assertEqual(trashed["changes"], [{"key": "项目/合同/样本.txt"}])
        entry = self.app.metadata.db.execute("SELECT id FROM trash WHERE bucket_id=?", (self.alice.bucket_id,)).fetchone()
        self.app.objects.restore(self.scope, [entry["id"]])
        restored = read(trashed["journal"])
        self.assertEqual(restored["changes"], [{"key": "项目/合同/样本.txt"}])
        self.assertTrue(read("99999.0000000000000000")["reset"])
        self.assertEqual(self.call("POST", uri, {"root": "", "journal": "bad"})[0], 400)
        self.assertEqual(self.call("POST", uri, {"root": "", "journal": before}, self.admin)[1]["changes"], [])
        with self.app.metadata.transaction() as db:
            db.executemany("INSERT INTO index_changes(bucket_id,seq,key) VALUES(?,?,?)",
                           [(self.alice.bucket_id, i, f"资料/{i}.txt") for i in range(100, 309)])
        one = read(restored["journal"])
        self.assertTrue(one["more"])
        self.assertEqual(len(one["changes"]), 200)
        self.assertEqual(len(read(one["journal"])["changes"]), 9)

    def test_index_reports_versions_still_in_trash(self):
        uri = "/api/user/v1/cache/index-files"
        self.put("合同/样本.txt")
        self.put(".tgdrive/private/私密.txt", b"secret")
        file = self.call("POST", uri, {"root": "合同/"})[1]["files"][0]
        secret = self.app.metadata.db.execute("SELECT etag FROM objects WHERE key='.tgdrive/private/私密.txt'").fetchone()[0]
        ask = lambda who=None: self.call("POST", uri, {"root": "", "trashed": [file["etag"], secret, "没有的"]}, *([who] if who else []))[1]["trashed"]
        self.assertEqual(ask(), [])
        self.call("POST", "/api/user/v1/trash", {"paths": ["合同/"]})
        asyncio.run(self.app.objects.trash(Scope(self.alice.bucket_id, private_access=True), [".tgdrive/private/私密.txt"]))
        self.assertEqual(ask(), [{key: file[key] for key in ("etag", "size", "source")}])
        self.assertEqual(ask(self.admin), [])
        self.assertEqual(self.call("POST", uri, {"root": "", "trashed": "x"})[0], 400)
        self.assertNotEqual(self.call("POST", uri, {"root": "", "trashed": []}, {**self.user, "x-csrf-token": "wrong"})[0], 200)
        self.assertEqual(self.call("POST", "/api/user/v1/trash/purge", {"all": True})[0], 200)
        self.assertEqual(ask(), [])

    def test_index_journal_shared_metadata_allocates_distinct_sequences(self):
        uri = "/api/user/v1/cache/index-files"
        self.put("音乐/副本A.mp3", b"abc", "audio/mpeg")
        self.put("音乐/副本B.mp3", b"abc", "audio/mpeg")
        with self.app.metadata.transaction() as db:
            ident = db.execute("SELECT metadata_id FROM objects WHERE bucket_id=? AND key='音乐/副本A.mp3'",
                               (self.scope.bucket_id,)).fetchone()[0]
            db.execute("UPDATE objects SET metadata_id=? WHERE bucket_id=? AND key='音乐/副本B.mp3'",
                       (ident, self.scope.bucket_id))
        marker = self.call("POST", uri, {"root": "", "since": 1e10})[1]["journal"]
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE file_metadata SET manual_lyrics=1 WHERE id=?", (ident,))
        page = self.call("POST", uri, {"root": "", "journal": marker})[1]
        self.assertEqual(page["changes"], [{"key": "音乐/副本A.mp3"}, {"key": "音乐/副本B.mp3"}])

    def test_index_manifest_lists_lyrics_and_subtitle_sources(self):
        """歌曲自带的歌词、同名歌词／字幕文件和内置字幕轨归到媒体文件；保存或清空过歌词后不再回退到文件自带的。"""
        from tests.test_media_tags import id3, mpeg_frames
        uri = "/api/user/v1/cache/index-files"
        self.session()
        song = id3([("TIT2", b"\x03Song"), ("USLT", b"\x03chi\x00" + "[00:12.50]故事的小黄花".encode())]) + mpeg_frames(20)
        self.put("音乐/晴天.mp3", song, "audio/mpeg")
        self.put("音乐/无词.mp3", id3([("TIT2", b"\x03None")]) + mpeg_frames(20), "audio/mpeg")
        self.put("音乐/无词.lrc", b"[00:01.00]side")
        self.put("音乐/无词.现场版.lrc", b"[00:01.00]other")
        self.put("音乐/无词.txt", b"text")
        self.put("影片/片.mp3", song, "audio/mpeg")
        self.put("影片/片.LRC", b"[00:01]side")
        self.put("影片/片.mkv", b"\x1a\x45\xdf\xa3" + bytes(64), "video/x-matroska")
        for name in ("片.srt", "片.zh-CN.ass", "片.续集.srt", "片2.srt"):
            self.put("影片/" + name, b"1")
        self.put(".tgdrive/private/私.mp3", song, "audio/mpeg")

        def files():
            return {f["key"]: f for f in self.call("POST", uri, {"root": ""})[1]["files"]}
        first = files()["音乐/晴天.mp3"]
        self.assertTrue(first.get("parsing"), "还没读标签时说明稍后再核对")
        self.assertNotIn("lyrics", first)
        for key in ("音乐/晴天.mp3", "音乐/无词.mp3", "影片/片.mkv"):
            asyncio.run(self.app.media.info(self.scope, key))
        listed = files()
        self.assertTrue(listed["音乐/晴天.mp3"]["lyrics"])
        self.assertNotIn("parsing", listed["音乐/晴天.mp3"])
        self.assertNotIn("lyrics", listed["音乐/无词.mp3"])
        self.assertEqual([s["key"] for s in listed["音乐/无词.mp3"]["sidecars"]], ["音乐/无词.lrc"])
        self.assertEqual([s["key"] for s in listed["影片/片.mp3"]["sidecars"]], ["影片/片.LRC"])
        self.assertEqual([s["key"] for s in listed["影片/片.mkv"]["sidecars"]], ["影片/片.srt", "影片/片.zh-CN.ass"])
        status, text, _ = self.call("GET", "/api/user/v1/media/lyrics?background=1&path=%E9%9F%B3%E4%B9%90/%E6%99%B4%E5%A4%A9.mp3&etag=" + first["etag"])
        self.assertEqual((status, text.decode()), (200, "[00:12.50]故事的小黄花"))
        cursor = self.call("POST", uri, {"root": "", "since": 1e10})[1]["journal"]
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE file_metadata SET manual_lyrics=1 WHERE id=(SELECT metadata_id FROM objects WHERE key='音乐/晴天.mp3')")
            db.execute("UPDATE media_info SET streams=? WHERE blob_uuid=(SELECT blob_uuid FROM objects WHERE key='影片/片.mkv')",
                       (json.dumps([{"index": 0, "text": True}, {"index": 1, "text": False}, {"index": 2, "text": True}]),))
            db.execute("UPDATE file_metadata SET excluded_subtitles='[\"embedded:2\"]' WHERE id=(SELECT metadata_id FROM objects WHERE key='影片/片.mkv')")
        listed = files()
        self.assertNotIn("lyrics", listed["音乐/晴天.mp3"])
        self.assertEqual(listed["影片/片.mkv"]["tracks"], [0])
        changed = self.call("POST", uri, {"root": "", "journal": cursor})[1]
        self.assertEqual({row["key"] for row in changed["changes"]}, {"音乐/晴天.mp3", "影片/片.mkv"})

    def test_index_manifest_since_and_office_kinds(self):
        uri = "/api/user/v1/cache/index-files"
        self.session()
        for key in ["文档/表.xlsx", "文档/演示.pptx", "文档/合同.docx", "文档/旧.doc", "文档/书.pdf"]:
            self.put(key, b"\x00\x01", "application/octet-stream")
        page = self.call("POST", uri, {"root": "文档/"})[1]
        self.assertEqual({f["key"].split("/")[-1]: f["kind"] for f in page["files"]},
                         {"表.xlsx": "spreadsheet", "演示.pptx": "presentation", "合同.docx": "document", "旧.doc": "document", "书.pdf": "pdf"})
        delta = self.call("POST", uri, {"root": "文档/", "since": 0})[1]
        self.assertEqual(len(delta["files"]), 5)
        self.assertIsNone(delta["next"])
        mark = delta["now"]
        time.sleep(0.02)
        self.assertEqual(self.call("POST", uri, {"root": "文档/", "since": mark})[1]["files"], [])
        self.put("文档/新.txt")
        self.put("其他/外部.txt")
        self.assertEqual([f["key"] for f in self.call("POST", uri, {"root": "文档/", "since": mark})[1]["files"]], ["文档/新.txt"])
        self.assertEqual(self.call("POST", uri, {"root": "文档/", "since": -1})[0], 400)
        self.assertEqual(self.call("POST", uri, {"root": "文档/", "since": 0, "after": [0, "其他/x"]})[0], 400)
        self.assertEqual(self.call("POST", uri, {"root": "", "since": 0, "paths": ["文档/新.txt"]})[0], 400)

    def test_check_only_keeps_versions_referenced_in_normal_area(self):
        kept = self.put("photos/a.jpg", b"a")
        self.put("photos/copy.jpg", b"a")
        trashed = self.put("photos/b.jpg", b"b")
        hidden = self.put(PRIVATE_PREFIX + "c.jpg", b"c")
        bob = asyncio.run(self.app.objects.put_object(Scope(self.bob.bucket_id), "x.jpg", b"x"))
        self.assertEqual(self.call("POST", "/api/user/v1/delete", {"paths": ["photos/b.jpg"]})[0], 200)
        etags = [kept.etag, trashed.etag, hidden.etag, bob.etag, "missing"]
        self.assertEqual(self.call("POST", "/api/user/v1/cache/check", {"etags": etags})[1], {"valid": [kept.etag]})
        self.assertEqual(self.call("POST", "/api/user/v1/cache/check", {"etags": ["x"] * 501})[0], 400)

    def test_private_tier_requires_grant_and_filters_by_area(self):
        visible = self.put(PRIVATE_PREFIX + "a.jpg", b"secret-a")
        normal = self.put("plain.jpg", b"plain")
        private = self.unlock()
        payload = {"device": DEVICE, "etags": [visible.etag, normal.etag]}
        self.assertEqual(self.call("POST", "/api/user/v1/private/cache/session", {"device": DEVICE})[0], 423, "需要私密授权")
        status, session, headers = self.call("POST", "/api/user/v1/private/cache/session", {"device": DEVICE}, private)
        self.assertEqual((status, headers["cache-control"]), (200, "no-store"))
        self.assertNotEqual(session["key"], self.session()["key"], "两层密钥不同")
        status, data, _ = self.call("POST", "/api/user/v1/private/cache/keys", payload, private)
        self.assertEqual(status, 200)
        status, combined, headers = self.call("POST", "/api/user/v1/private/cache/session", payload, private)
        self.assertEqual((status, headers["cache-control"]), (200, "no-store"))
        self.assertEqual(combined, {**session, **data})
        self.assertIsNone(data["keys"][normal.etag], "普通区的版本不给私密密钥")
        entry = data["keys"][visible.etag]
        self.assertEqual(len(entry["id"]), 32)
        self.assertEqual(data, self.call("POST", "/api/user/v1/private/cache/keys", payload, private)[1])
        other = self.call("POST", "/api/user/v1/private/cache/keys", {**payload, "device": OTHER_DEVICE}, private)[1]
        self.assertNotEqual(entry, other["keys"][visible.etag])
        self.assertEqual(self.call("POST", "/api/user/v1/private/lock", {}, private)[0], 204)
        self.assertEqual(self.call("POST", "/api/user/v1/private/cache/keys", payload, private)[0], 423, "锁定后不再下发")
        self.assertEqual(self.call("POST", "/api/user/v1/private/cache/session", payload, private)[0], 423)

    def test_private_cache_keys_accepts_500_versions_per_request(self):
        visible = self.put(PRIVATE_PREFIX + "photo.jpg", b"secret")
        private = self.unlock()
        etags = [visible.etag, *(f"missing-{index}" for index in range(499))]
        status, data, _ = self.call("POST", "/api/user/v1/private/cache/keys", {"device": DEVICE, "etags": etags}, private)
        self.assertEqual(status, 200)
        self.assertEqual(len(data["keys"]), 500)
        self.assertTrue(data["keys"][visible.etag]["key"])
        status, _, _ = self.call("POST", "/api/user/v1/private/cache/keys", {"device": DEVICE, "etags": [*etags, "one-more"]}, private)
        self.assertEqual(status, 400)

    def test_private_check_is_authorized_batched_and_never_derives_keys(self):
        endpoint = "/api/user/v1/private/cache/check"
        visible = self.put(PRIVATE_PREFIX + "yes", b"yes")
        other = self.put("ordinary", b"ordinary")
        removed = self.put(PRIVATE_PREFIX + "gone", b"gone")
        bob = asyncio.run(self.app.objects.put_object(Scope(self.bob.bucket_id, private_access=True), PRIVATE_PREFIX + "other", b"bob"))
        private = self.unlock()
        self.assertEqual(self.call("POST", "/api/user/v1/private/delete", {"paths": [removed.key]}, private)[0], 200)
        tags = [str(i) for i in range(4092)] + [bob.etag, removed.etag, visible.etag, other.etag]
        payload = {"etags": tags}
        self.assertEqual(self.call("POST", endpoint, payload)[0], 423)
        with patch.object(self.app.client_cache, "_derive", side_effect=AssertionError("无需派生密钥")):
            status, data, headers = self.call("POST", endpoint, payload, private)
        self.assertEqual((status, headers["cache-control"]), (200, "no-store"))
        self.assertEqual(set(data), {"checked", "valid", "missing"})
        self.assertEqual(data["checked"], 4096)
        self.assertEqual(data["valid"], [visible.etag])
        self.assertEqual(set(data["missing"]), set(tags) - {visible.etag})
        self.assertEqual(self.call("POST", endpoint, {"etags": tags + ["extra"]}, private)[0], 400)
        self.assertEqual(self.call("POST", endpoint, {"etags": [visible.etag] * 2}, private)[1]["checked"], 1)

    def test_private_manifest_flat_pages_changes_and_scope(self):
        private = self.unlock()
        endpoint = "/api/user/v1/private/cache/sync"
        folder = PRIVATE_PREFIX + "图%_/"
        item = self.put(folder + "深层/a.jpg", b"abc")
        self.put(PRIVATE_PREFIX + "图XX/x.jpg", b"out")
        self.put(folder + "empty/")
        rule = {"path": folder}
        payload = {"rules": [rule, {"path": item.key}]}
        self.assertEqual(self.call("POST", endpoint, payload)[0], 423)
        for bad in ({"path": "docs/"}, {"path": ".tgdrive/trash/"}, {"path": folder, "cursor": "outside"},
                    {"path": folder, "revision": "wrong"}):
            self.assertIn(self.call("POST", endpoint, {"rules": [bad]}, private)[0], (400, 403))
        status, data, headers = self.call("POST", endpoint, payload, private)
        self.assertEqual((status, headers["cache-control"]), (200, "no-store"))
        self.assertEqual(len(data["pages"]), 2)
        first = data["pages"][0]
        self.assertEqual([row["key"] for row in first["objects"]], [item.key])
        self.assertEqual(first["objects"], data["pages"][1]["objects"])
        rule["revision"] = first["revision"]
        self.assertNotIn("objects", self.call("POST", endpoint, payload, private)[1]["pages"][0])
        with self.app.metadata.transaction() as db:
            db.execute("INSERT INTO thumbnails(blob_uuid,variant,mime,data,created_at) VALUES(?, 'thumb','image/jpeg',x'01',1)",
                       (item.blob_uuid,))
        changed = self.call("POST", endpoint, payload, private)[1]["pages"][0]
        self.assertNotEqual(changed["revision"], first["revision"])
        self.assertEqual(changed["objects"][0]["thumbnails"], ["thumb"])
        self.put(folder + "z.jpg", b"next")
        with patch("tgdrive.client_cache.SYNC_PAGE", 1):
            page = self.call("POST", endpoint, payload, private)[1]["pages"][0]
            self.assertEqual(page["next_cursor"], folder + "z.jpg")
            rule["cursor"] = page["next_cursor"]
            last = self.call("POST", endpoint, payload, private)[1]["pages"][0]
            self.assertIsNone(last["next_cursor"])
            self.assertEqual(last["objects"][0]["key"], item.key)
        self.assertEqual(self.call("POST", "/api/user/v1/private/lock", {}, private)[0], 204)
        self.assertEqual(self.call("POST", endpoint, payload, private)[0], 423)

    def test_private_manifest_revoked_during_read_and_cross_account(self):
        private = self.unlock()
        visible = self.put(PRIVATE_PREFIX + "a.txt")
        foreign = asyncio.run(self.client.login("user", "bob@example.com", "bob password"))
        payload = {"rules": [{"path": PRIVATE_PREFIX}]}
        endpoint = "/api/user/v1/private/cache/sync"
        foreign["x-private-access"] = private["x-private-access"]
        self.assertEqual(self.call("POST", endpoint, payload, foreign)[0], 423)
        self.assertEqual(self.call("POST", endpoint, {"rules": payload["rules"] * 65}, private)[0], 400)
        metadata = self.app.metadata
        run = metadata.run_in_thread

        async def revoke_after_query(function, *args):
            result = await run(function, *args)
            grant = self.app.private_space.grants[private["x-private-access"]]
            self.app.private_space.lock(grant.session, private["x-csrf-token"], private["x-private-access"])
            return result

        with patch.object(metadata, "run_in_thread", revoke_after_query):
            status, data, _ = self.call("POST", endpoint, payload, private)
        self.assertEqual(status, 423)
        self.assertNotIn(visible.key, json.dumps(data))

    def test_service_worker_registration_is_limited_to_sw_script(self):
        self.put("evil.js", b"self.onfetch=()=>{}")
        status, _, _ = self.call("GET", "/api/user/v1/content?path=evil.js", headers={**self.user, "service-worker": "script"})
        self.assertEqual(status, 403)
        self.assertEqual(self.call("GET", "/api/user/v1/content?path=evil.js")[0], 200)


    def test_cache_policy_is_no_longer_configured_by_admins(self):
        # 本机缓存完全由用户在各自设备上设置：旧版保存的管理员策略不再生效，配置接口也已移除。
        with self.app.metadata.transaction() as db:
            db.execute("INSERT INTO settings(key,value) VALUES('client_cache.policy',?)",
                       (json.dumps({"enabled": False, "private_enabled": False, "private_ttl_days": 3}),))
        self.assertEqual(self.session()["policy"], {"enabled": True, "private_enabled": True})
        self.assertEqual(self.call("GET", "/api/admin/v1/client-cache", headers=self.admin)[0], 404)
