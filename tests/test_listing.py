import asyncio
import json
import random
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

from tests.support import Client
from tgdrive.app import create_app
from tgdrive.asgi import TgDriveASGI
from tgdrive.objects import Scope
from tgdrive.private import PrivateLocked

# ---- M14：SQL 键集分页列表、按前缀删除、管理端文件隐私边界与密钥搜索 ----

class ListingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.objects = self.app.objects
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, *keys):
        async def run():
            for key in keys:
                if key.endswith("/"):
                    await self.objects.put_directory_marker(self.scope, key)
                else:
                    await self.objects.put_object(self.scope, key, b"x")
        asyncio.run(run())

    def walk(self, prefix, delimiter, limit, scope=None):
        objects, prefixes, cursor = [], [], None
        while True:
            page = self.objects.list_objects(scope or self.scope, prefix, delimiter, cursor, limit)
            objects += [item.key for item in page.objects]
            prefixes += page.common_prefixes
            self.assertLessEqual(len(page.objects) + len(page.common_prefixes), limit)
            if page.next_cursor is None:
                return objects, prefixes
            cursor = page.next_cursor

    @staticmethod
    def expected(keys, prefix, delimiter):
        objects, prefixes = [], []
        for key in sorted(keys):
            if not key.startswith(prefix):
                continue
            rest = key[len(prefix):]
            if delimiter and delimiter in rest:
                value = prefix + rest[:rest.index(delimiter) + 1]
                if value not in prefixes:
                    prefixes.append(value)
            else:
                objects.append(key)
        return objects, prefixes

    def test_pagination_matches_reference_for_random_trees(self):
        rng = random.Random(7)
        segments = ["a", "b", "docs", "照片", "z", "a.b", "a-b"]
        keys = set()
        while len(keys) < 160:
            depth = rng.randint(1, 4)
            key = "/".join(rng.choice(segments) for _ in range(depth))
            keys.add(key + ("/" if rng.random() < 0.1 else ""))
        self.put(*sorted(keys))
        for prefix in ("", "a/", "docs/", "a", "照片/", "missing/"):
            for delimiter in ("/", None):
                for limit in (1, 3, 1000):
                    self.assertEqual(self.walk(prefix, delimiter, limit), self.expected(keys, prefix, delimiter),
                                     (prefix, delimiter, limit))

    def test_listing_reads_rows_proportional_to_page(self):
        self.put(*[f"big/{index:05d}.txt" for index in range(3000)], "small/a.txt", "small/b.txt")
        queries = []
        self.app.metadata.db.set_trace_callback(queries.append)
        page = self.objects.list_objects(self.scope, "", "/", None, 10)
        self.app.metadata.db.set_trace_callback(None)
        self.assertEqual(page.common_prefixes, ["big/", "small/"])
        # 遇到 big/ 后直接跳过 3000 个子项：只需要少量查询。
        self.assertLessEqual(len([query for query in queries if query.startswith("SELECT * FROM objects")]), 4)

    def test_recursive_delete_via_user_and_key_api(self):
        self.put("tree/", "tree/a.txt", "tree/sub/b.txt", "tree-other.txt", "keep/c.txt")
        token = self.objects.set_public(self.scope, "tree/a.txt", True).public_token
        session = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        status, _, data = asyncio.run(self.client.request("POST", "/api/user/v1/delete",
                                                          json.dumps({"paths": ["tree/"], "recursive": True}).encode(), session))
        self.assertEqual(json.loads(data)["results"], [{"path": "tree/", "deleted": True, "count": 3}])
        self.assertEqual(self.walk("", None, 1000)[0], ["keep/c.txt", "tree-other.txt"])
        self.assertEqual(asyncio.run(self.client.request("GET", f"/p/{token}"))[0], 404)
        # 非递归删除文件夹只删除目录标记，行为不变。
        self.put("only/", "only/x.txt")
        asyncio.run(self.client.request("POST", "/api/user/v1/delete", json.dumps({"paths": ["only/"]}).encode(), session))
        self.assertIn("only/x.txt", self.walk("", None, 1000)[0])

        clients = self.app.s3.auth
        cid = clients.create_client("cli", owner_user_id=self.alice.id)
        ak, secret = clients.create_key(cid)
        clients.grant(cid, self.alice.bucket_id, "", "rw")
        status, _, data = asyncio.run(self.client.request("POST", "/api/v1/delete",
                                                          json.dumps({"paths": ["only/"], "recursive": True}).encode(),
                                                          {"authorization": f"Bearer {ak}:{secret}"}))
        self.assertEqual(json.loads(data)["results"][0]["count"], 1)  # 目录标记已在上一步删除

    def test_key_search_limits_and_respects_prefix_in_sql(self):
        self.put(*[f"pub/{index}.log" for index in range(30)], *[f"priv/{index}.log" for index in range(30)])
        clients = self.app.s3.auth
        cid = clients.create_client("reader")
        ak, secret = clients.create_key(cid)
        clients.grant(cid, self.alice.bucket_id, "pub/", "ro")
        headers = {"authorization": f"Bearer {ak}:{secret}"}
        keys, cursor = [], ""
        while True:
            _, _, data = asyncio.run(self.client.request("GET", f"/api/v1/search?q=log&limit=7&cursor={cursor}", headers=headers))
            body = json.loads(data)
            keys += [item["key"] for item in body["objects"]]
            if not body["next_cursor"]:
                break
            cursor = body["next_cursor"]
        self.assertEqual(sorted(keys), sorted(f"pub/{index}.log" for index in range(30)))

    def test_admin_only_gets_aggregate_file_counts(self):
        self.put(*[f"f{index:03d}.txt" for index in range(25)], "folder/")
        self.objects.set_public(self.scope, "f003.txt", True)
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        for route in ("objects", "content", "thumbnail", "preview-assets", "preview-list"):
            for method in ("GET", "HEAD"):
                status, _, data = asyncio.run(self.client.request(method,
                    f"/api/admin/v1/{route}?bucket_id={self.alice.bucket_id}&path=f003.txt", headers=admin))
                self.assertEqual(status, 403, (route, data))
        status, _, data = asyncio.run(self.client.request("GET", "/api/admin/v1/objects/summary", headers=admin))
        self.assertEqual((status, json.loads(data)), (200, {"total": 25, "public_total": 1}))
        # 管理员在个人空间中仍可上传和读取自己的文件，不能伪造存储桶读取他人的内容。
        asyncio.run(self.client.request("PUT", "/api/user/v1/files?path=own.txt", b"own", admin))
        self.assertEqual(asyncio.run(self.client.request("GET", "/api/user/v1/content?path=own.txt", headers=admin))[2], b"own")
        self.assertEqual(asyncio.run(self.client.request("GET", "/api/user/v1/content?path=f003.txt", headers=admin))[0], 404)

    def test_admin_cannot_grant_access_to_other_users_files(self):
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        payload = {"name": "foreign", "grants": [{"bucket_id": self.alice.bucket_id, "prefix": "", "perms": "ro"}]}
        status, _, _ = asyncio.run(self.client.request("POST", "/api/admin/v1/clients", json.dumps(payload).encode(), admin))
        self.assertEqual(status, 403)
        self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM clients").fetchone()[0], 0)
        cid = self.app.s3.auth.create_client("alice client", owner_user_id=self.alice.id)
        self.app.s3.auth.grant(cid, self.alice.bucket_id, "private-folder/", "ro")
        payload = {"bucket_id": self.alice.bucket_id, "prefix": "", "perms": "ro"}
        status, _, _ = asyncio.run(self.client.request("POST", f"/api/admin/v1/clients/{cid}/grants", json.dumps(payload).encode(), admin))
        self.assertEqual(status, 403)
        _, _, data = asyncio.run(self.client.request("GET", "/api/admin/v1/clients?limit=50", headers=admin))
        self.assertNotIn("alice client", data.decode())
        self.assertNotIn("private-folder", data.decode())
        self.assertTrue(json.loads(data)["clients"][0]["grants"][0]["path_hidden"])

    def test_user_and_client_pages_keep_filters_and_owner_scope(self):
        bob = self.app.accounts.create_user("bob@example.com", "bob password")
        self.app.accounts.set_account_status(bob.id, "disabled")
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        alice = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        def get(path, headers=admin):
            status, _, data = asyncio.run(self.client.request("GET", path, headers=headers))
            self.assertEqual(status, 200, data)
            return json.loads(data)
        first = get("/api/admin/v1/users?limit=1")
        second = get(f"/api/admin/v1/users?limit=1&cursor={first['next_cursor']}")
        self.assertEqual((first["total"], second["users"][0]["username"]), (3, "alice@example.com"))
        filtered = get("/api/admin/v1/users?limit=1&q=BO&status=disabled")
        self.assertEqual([user["username"] for user in filtered["users"]], ["bob@example.com"])
        self.assertIsNone(filtered["next_cursor"])
        self.assertIsInstance(get("/api/admin/v1/users"), list)
        for i in range(3):
            self.app.s3.auth.create_client_with_key(f"alice-{i}", owner_user_id=self.alice.id)
        self.app.s3.auth.create_client_with_key("bob@example.com", owner_user_id=bob.id)
        seen, cursor = [], 0
        while True:
            page = get(f"/api/user/v1/clients?limit=1&cursor={cursor}", alice)
            self.assertEqual(page["total"], 3)
            self.assertEqual(len(page["clients"]), 1)
            self.assertEqual(page["clients"][0]["owner_username"], "alice@example.com")
            seen.extend(item["id"] for item in page["clients"])
            cursor = page["next_cursor"]
            if cursor is None:
                break
        self.assertEqual(len(set(seen)), 3)
        self.assertEqual(get("/api/admin/v1/clients?limit=1")["total"], 4)
        for route in ("/users?limit=1", "/clients?limit=1", "/users/summary"):
            self.assertEqual(asyncio.run(self.client.request("GET", "/api/admin/v1" + route, headers=alice))[0], 403)

    def test_public_pages_and_directory_filters_do_not_hide_later_matches(self):
        from urllib.parse import quote
        self.put("docs/", "docs/a.txt", "docs/b.txt", "docs/child/", "docs/child/x.txt", "private.txt")
        for key in ("docs/", "docs/b.txt", "docs/child/", "docs/child/x.txt"):
            self.objects.set_public(self.scope, key, True)
        alice = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        seen, cursor = [], ""
        while True:
            status, _, data = asyncio.run(self.client.request("GET", f"/api/user/v1/public?limit=1&cursor={quote(cursor)}", headers=alice))
            self.assertEqual(status, 200)
            page = json.loads(data)
            self.assertEqual(page["total"], 4)
            seen.extend(item["key"] for item in page["objects"])
            cursor = page["next_cursor"]
            if cursor is None:
                break
        self.assertEqual(seen, ["docs/", "docs/b.txt", "docs/child/", "docs/child/x.txt"])
        seen, cursor = [], ""
        while True:
            path = f"/api/user/v1/list?prefix=docs/&public=1&limit=1&cursor={quote(cursor)}"
            page = json.loads(asyncio.run(self.client.request("GET", path, headers=alice))[2])
            seen.extend([item["key"] for item in page["objects"]] + page["common_prefixes"])
            cursor = page["next_cursor"]
            if cursor is None:
                break
        self.assertEqual(seen, ["docs/b.txt", "docs/child/"])
        page = json.loads(asyncio.run(self.client.request("GET", "/api/user/v1/search?q=txt&public=1&limit=1", headers=alice))[2])
        self.assertEqual(page["objects"][0]["key"], "docs/b.txt")

    def test_search_matches_every_word_and_media_tags(self):
        """多个关键词都要命中（可在路径不同位置）；普通空间的音频另按歌名、艺人、专辑匹配，分页不重复。"""
        import time
        self.put("旅行/2026/海边 日落.jpg", "旅行/2025/山顶.jpg", "工作/日落报告.pdf", "音乐/track01.mp3", "音乐/track02.mp3")
        now = time.time()
        with self.app.metadata.transaction() as tx:
            tx.execute("INSERT INTO file_metadata(id,bucket_id,source_blob,kind,auto_fields,overrides,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                       ("m1", self.alice.bucket_id, "b1", "audio", json.dumps({"title": "晴天", "artist": "周杰伦", "album": "叶惠美"}), "{}", now, now))
            tx.execute("UPDATE objects SET metadata_id='m1' WHERE bucket_id=? AND key='音乐/track01.mp3'", (self.alice.bucket_id,))
        alice = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        def search(q, limit=100):
            from urllib.parse import quote
            keys, cursor = [], ""
            while True:
                status, _, data = asyncio.run(self.client.request("GET", f"/api/user/v1/search?q={quote(q)}&limit={limit}&cursor={quote(cursor)}", headers=alice))
                self.assertEqual(status, 200, data)
                page = json.loads(data)
                keys += [item["key"] for item in page["objects"]]
                cursor = page["next_cursor"]
                if cursor is None:
                    return keys
        self.assertEqual(search("日落"), ["工作/日落报告.pdf", "旅行/2026/海边 日落.jpg"])
        self.assertEqual(search("旅行 日落"), ["旅行/2026/海边 日落.jpg"])
        self.assertEqual(search("  旅行   jpg ", limit=1), ["旅行/2025/山顶.jpg", "旅行/2026/海边 日落.jpg"])
        self.assertEqual(search("周杰伦"), ["音乐/track01.mp3"])
        self.assertEqual(search("晴天 track"), ["音乐/track01.mp3"])
        self.assertEqual(search("叶惠美 track02"), [])

    def test_folder_picker_paginates_implicit_directories_and_checks_exact_conflicts(self):
        from urllib.parse import quote
        self.put("docs/a.txt", "docs/z.txt", "docs/child/a.txt", "empty/", "照片/portrait.jpg", "root.txt")
        alice = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        seen, cursor = [], ""
        while True:
            status, _, data = asyncio.run(self.client.request("GET", f"/api/user/v1/folders?limit=1&cursor={quote(cursor)}", headers=alice))
            self.assertEqual(status, 200)
            page = json.loads(data)
            self.assertLessEqual(len(page["folders"]), 1)
            seen.extend(page["folders"])
            cursor = page["next_cursor"]
            if cursor is None:
                break
        self.assertEqual(seen, ["docs/", "empty/", "照片/"])
        page = json.loads(asyncio.run(self.client.request("GET", "/api/user/v1/folders?prefix=docs/", headers=alice))[2])
        self.assertEqual(page["folders"], ["docs/child/"])
        status, _, data = asyncio.run(self.client.request("POST", "/api/user/v1/files/check",
            json.dumps({"paths": ["docs/z.txt", "missing.txt"]}).encode(), alice))
        self.assertEqual((status, json.loads(data)), (200, {"paths": ["docs/z.txt"]}))
        # 文件夹以 / 结尾：没有自己的标记、但里面有文件也算存在；名称相近的不算。
        data = asyncio.run(self.client.request("POST", "/api/user/v1/files/check",
            json.dumps({"paths": ["docs/", "doc/", "docs/child/", "docs/z.txt/", "api/login", "api/login/"]}).encode(), alice))[2]
        self.assertEqual(json.loads(data), {"paths": ["docs/", "docs/child/"]})
        without_csrf = {key: value for key, value in alice.items() if key.lower() != "x-csrf-token"}
        self.assertEqual(asyncio.run(self.client.request("POST", "/api/user/v1/files/check",
            json.dumps({"paths": ["docs/z.txt"]}).encode(), without_csrf))[0], 403)
        for paths in (["../escape.txt"], [1], ["missing.txt"] * 201):
            status = asyncio.run(self.client.request("POST", "/api/user/v1/files/check", json.dumps({"paths": paths}).encode(), alice))[0]
            self.assertEqual(status, 400)

    def test_trash_page_totals_and_overview_summary_are_not_page_counts(self):
        from urllib.parse import quote
        self.put("a.txt", "b.txt", "c.txt")
        asyncio.run(self.objects.trash(self.scope, ["a.txt", "b.txt", "c.txt"]))
        alice = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        seen, cursor = [], ""
        while True:
            page = json.loads(asyncio.run(self.client.request("GET", f"/api/user/v1/trash?limit=1&cursor={quote(cursor)}", headers=alice))[2])
            self.assertEqual((page["total"], page["total_size"], page["retention_days"]), (3, 3, 30))
            seen.extend(item["id"] for item in page["items"])
            cursor = page["next_cursor"]
            if cursor is None:
                break
        self.assertEqual(len(set(seen)), 3)
        admin = asyncio.run(self.client.login("admin", "admin@example.com", "admin password"))
        summary = json.loads(asyncio.run(self.client.request("GET", "/api/admin/v1/users/summary", headers=admin))[2])
        self.assertEqual((summary["total"], summary["active"], summary["user_total"], summary["used_bytes"]), (2, 2, 1, 3))
        self.assertEqual([user["username"] for user in summary["top_users"]], ["alice@example.com"])


# ---- 文件列表按类型筛选：规则与前端 getFileKind 一致，服务端键集分页 ----

class KindFilterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.session = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, content_type=None):
        # 这些用例检验按已保存类型分类的规则（旧数据与 S3 写入的类型），内容只是占位，按声明的类型保存。
        asyncio.run(self.app.objects.put_object(self.scope, key, b"x", 1, content_type, declared_type=True))

    def keys(self, path):
        keys, cursor = [], ""
        while True:
            status, _, data = asyncio.run(self.client.request("GET", f"{path}&limit=2&cursor={quote(cursor)}", headers=self.session))
            self.assertEqual(status, 200, data)
            body = json.loads(data)
            self.assertEqual(body["common_prefixes"], [])
            keys += [item["key"] for item in body["objects"]]
            if not body["next_cursor"]:
                return keys
            cursor = body["next_cursor"]

    def test_list_and_search_filter_by_kind(self):
        for key, content_type in [("a.MP4", None), ("b.jpg", None), ("c.txt", None), ("d.py", None), ("e.mp3", None),
                                  ("f.pdf", None), ("g.xlsx", None), ("h.zip", None), ("clip.ts", "video/mp2t"),
                                  ("photo.txt", "image/png"), ("noext", "video/webm"), ("song.flac", "video/x-flac"), ("Dockerfile", None),
                                  ("sub/deep.mp4", None), (".env.local", None), ("movie.srt", "application/x-subrip"),
                                  ("feed.xml", "application/xml"), ("run.sh", "application/x-sh")]:
            self.put(key, content_type)
        self.put("pub.mp4")
        self.app.objects.set_public(self.scope, "pub.mp4", True)
        expected = {
            "video": ["a.MP4", "noext", "pub.mp4"], "image": ["b.jpg", "photo.txt"], "audio": ["e.mp3", "song.flac"],
            "document": ["f.pdf", "g.xlsx"], "text": [".env.local", "Dockerfile", "c.txt", "d.py", "feed.xml", "movie.srt", "run.sh"], "archive": ["h.zip"],
        }
        for kind, keys in expected.items():
            # 只列当前目录，子目录里的文件与文件夹都不出现；MPEG-TS 不算视频，MIME 为图片的 .txt 算图片。
            self.assertEqual(self.keys(f"/api/user/v1/list?prefix=&kind={kind}"), keys, kind)
        self.assertEqual(self.keys("/api/user/v1/list?prefix=&kind=video&public=1"), ["pub.mp4"])
        self.assertEqual(self.keys("/api/user/v1/list?prefix=sub/&kind=video"), ["sub/deep.mp4"])
        self.assertEqual(self.keys("/api/user/v1/search?q=mp4&kind=video"), ["a.MP4", "pub.mp4", "sub/deep.mp4"])
        # 多选取并集，顺序无关；任一项未知整体拒绝。
        self.assertEqual(self.keys("/api/user/v1/list?prefix=&kind=video,image"), sorted(expected["video"] + expected["image"]))
        self.assertEqual(self.keys("/api/user/v1/list?prefix=&kind=archive%2Caudio"), ["e.mp3", "h.zip", "song.flac"])
        for bogus in ("bogus", "video,bogus", ","):
            status, _, _ = asyncio.run(self.client.request("GET", f"/api/user/v1/list?prefix=&kind={bogus}", headers=self.session))
            self.assertEqual(status, 400, bogus)

    def test_search_within_folder_and_subfolders(self):
        for key in ("照片/a.jpg", "照片/2025/照片-b.jpg", "照片集/c.jpg", "other/照片.jpg", "d.txt"):
            self.put(key)
        # 当前文件夹及其子文件夹；关键词只匹配文件夹之下的相对路径，上级目录名「照片」本身不算命中。
        self.assertEqual(self.keys("/api/user/v1/search?q=jpg&prefix=" + quote("照片/")), ["照片/2025/照片-b.jpg", "照片/a.jpg"])
        self.assertEqual(self.keys("/api/user/v1/search?q=" + quote("照片") + "&prefix=" + quote("照片/")), ["照片/2025/照片-b.jpg"])
        # 不带 prefix 时仍是整个空间。
        self.assertEqual(self.keys("/api/user/v1/search?q=" + quote("照片")), ["other/照片.jpg", "照片/2025/照片-b.jpg", "照片/a.jpg", "照片集/c.jpg"])

    def test_rename_extension_keeps_content_type(self):
        # 改名（含扩展名）只改名称：文件的实际类型来自上传时的内容类型，不随名称变化。
        self.put("a.txt", "text/plain")
        self.app.objects.move(self.scope, "a.txt", "a.jpg")
        self.assertEqual(self.app.objects.head_object(self.scope, "a.jpg").content_type, "text/plain")

    def test_public_folder_filters_by_kind(self):
        for key in ("pub/a.mp4", "pub/b.jpg", "pub/c.txt", "pub/sub/d.mp4", "other.mp4"):
            self.put(key)
        token = self.app.objects.set_public(self.scope, "pub/", True).public_token
        def names(query):
            status, _, data = asyncio.run(self.client.request("GET", f"/api/public/v1/folders/{token}/list?{query}"))
            self.assertEqual(status, 200, data)
            body = json.loads(data)
            return [item["name"] for item in body["files"]], [item["name"] for item in body["folders"]]
        self.assertEqual(names("kind=video"), (["a.mp4"], []))
        self.assertEqual(names("kind=video&path=sub/"), (["d.mp4"], []))
        self.assertEqual(names("kind=image"), (["b.jpg"], []))
        self.assertEqual(names("kind=image,video"), (["a.mp4", "b.jpg"], []))
        self.assertEqual(names(""), (["a.mp4", "b.jpg", "c.txt"], ["sub"]))
        self.assertEqual(asyncio.run(self.client.request("GET", f"/api/public/v1/folders/{token}/list?kind=bogus"))[0], 400)

    def test_kind_filter_keeps_private_space_protected(self):
        private = Scope(self.alice.bucket_id, ".tgdrive/private/", private_access=True)
        asyncio.run(self.app.objects.put_object(private, ".tgdrive/private/secret.mp4", b"x", 1))
        self.assertEqual(self.keys("/api/user/v1/list?prefix=&kind=video"), [])
        status, _, _ = asyncio.run(self.client.request("GET", "/api/user/v1/list?prefix=.tgdrive/private/&kind=video", headers=self.session))
        self.assertIn(status, (400, 403))

    def test_folder_stats_group_by_kind_recursively_and_skip_system_area(self):
        for key, content_type in [("a/x.jpg", None), ("a/b/y.mp4", None), ("a/b/c/z.txt", None), ("a/empty/", None),
                                  ("a/clip.ts", "video/mp2t"), ("top.zip", None)]:
            self.put(key, content_type)
        private = Scope(self.alice.bucket_id, ".tgdrive/private/", private_access=True)
        asyncio.run(self.app.objects.put_object(private, ".tgdrive/private/secret.mp4", b"x", 1))
        def stats(prefix):
            status, _, data = asyncio.run(self.client.request("GET", f"/api/user/v1/stats?prefix={quote(prefix)}", headers=self.session))
            return status, json.loads(data)
        status, body = stats("a/")
        self.assertEqual(status, 200, body)
        self.assertEqual((body["files"], body["folders"], body["direct_files"], body["direct_folders"]), (4, 3, 2, 2))
        self.assertEqual({item["kind"]: item["count"] for item in body["kinds"]}, {"image": 1, "video": 1, "text": 1, "other": 1})
        self.assertEqual(len(body["largest"]), 4)
        status, body = stats("")
        self.assertEqual(body["files"], 5, "根目录不统计 .tgdrive/ 系统区")
        self.assertNotIn("secret", json.dumps(body))
        status, _ = stats(".tgdrive/private/")
        self.assertIn(status, (400, 403))


# ---- 目录浏览一次响应的边界与中途撤权，不初始化数据库 ----

class DirectoryStreamTests(unittest.IsolatedAsyncioTestCase):
    async def test_stream_continues_only_when_consumed(self):
        app = object.__new__(TgDriveASGI)
        seen = []

        async def listing(token, **params):
            seen.append(params["cursor"])
            return {"objects": [{"key": f"{len(seen)}.jpg"}], "common_prefixes": [],
                    "next_cursor": "server-only" if len(seen) == 1 else None}

        app.user = SimpleNamespace(list=listing)
        stream = app._directory_stream("/api/user/v1/list", {}, "session", app.user, False)
        first = await anext(stream)
        self.assertEqual(seen, [None])
        self.assertNotIn(b"server-only", first)
        self.assertFalse(json.loads(first)["done"])
        self.assertTrue(json.loads(await anext(stream))["done"])
        self.assertEqual(seen, [None, "server-only"])
        self.assertIsNone(await anext(stream, None))

    async def test_revocation_cannot_finish_as_a_partial_directory(self):
        app = object.__new__(TgDriveASGI)

        async def listing(token, **params):
            if params["cursor"]:
                raise PrivateLocked("私密空间已锁定")
            return {"objects": [], "common_prefixes": ["照片/"], "next_cursor": "next"}

        app.user = SimpleNamespace(list=listing)
        stream = app._directory_stream("/api/user/v1/list", {}, "session", app.user, True)
        records = [json.loads(line) async for line in stream]
        self.assertEqual(records[-1]["status"], 423)
        self.assertEqual(records[-1]["error"]["code"], "private_locked")
        self.assertFalse(any(row.get("done") for row in records))
