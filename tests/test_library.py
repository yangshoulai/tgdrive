import asyncio
import itertools
import json
import sqlite3
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from tests.support import Client, exif_jpeg, heic
from tgdrive import exif, library
from tgdrive.app import create_app
from tgdrive.library import BOOK_FORMATS, BOOK_SQL, DOCUMENT_FORMATS, book_type
from tgdrive.objects import Scope

# ---- 跨文件夹浏览（GET /api/user/v1/library）与照片拍摄时间（exif.py） ----

class ExifTests(unittest.TestCase):
    def test_reads_datetime_original_in_both_byte_orders(self):
        expected = datetime(2023, 8, 15, 18, 30, 5, tzinfo=timezone.utc).timestamp()
        self.assertEqual(exif.taken_at(exif_jpeg("2023:08:15 18:30:05")), expected)
        self.assertEqual(exif.taken_at(exif_jpeg("2023:08:15 18:30:05", order=">")), expected)

    def test_keeps_wall_clock_when_offset_is_present(self):
        """清晨拍的照片不能因为换算时区归到前一天。"""
        self.assertEqual(exif.taken_at(exif_jpeg("2023:08:01 06:30:05", "+08:00")),
                         datetime(2023, 8, 1, 6, 30, 5, tzinfo=timezone.utc).timestamp())

    def test_reads_heif_exif_item(self):
        expected = datetime(2023, 8, 15, 18, 30, 5, tzinfo=timezone.utc).timestamp()
        near, far = heic("2023:08:15 18:30:05"), heic("2023:08:15 18:30:05", gap=100_000)
        self.assertEqual(exif.taken_at(near), expected)
        self.assertEqual(exif.taken_at(memoryview(far)), expected, "写入时第 1 段在内存里，后面的 EXIF 也读得到")
        self.assertIsNone(exif.taken_at(far[:exif.HEAD_BYTES]))
        start, length = exif.heif_range(far[:exif.HEAD_BYTES])
        self.assertEqual(exif.heif_taken(far[start:start + length]), expected)
        for size in range(0, 200, 7):
            exif.taken_at(near[:size])  # 不完整的文件不报错

    def test_rejects_non_photos_and_bad_dates(self):
        self.assertIsNone(exif.taken_at(b"\x89PNG\r\n\x1a\n" + b"\x00" * 100))
        self.assertIsNone(exif.taken_at(exif_jpeg("0000:00:00 00:00:00")))
        self.assertIsNone(exif.taken_at(b"\xff\xd8\xff\xe1\x00"))


class LibraryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.session = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, data, content_type, modified=None):
        asyncio.run(self.app.objects.put_object(self.scope, key, data, len(data), content_type))
        if modified is not None:
            with self.app.metadata.transaction() as db:
                db.execute("UPDATE objects SET modified_at=? WHERE bucket_id=? AND key=?", (modified, self.alice.bucket_id, key))

    def get(self, path):
        status, _, data = asyncio.run(self.client.request("GET", path, headers=self.session))
        self.assertEqual(status, 200, data)
        return json.loads(data)

    def test_large_video_library_pagination_has_no_gaps(self):
        data = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 64
        for index in range(501):
            self.put(f"videos/{index:04}.mp4", data, "video/mp4")
        keys, _ = self.page("videos", limit=37)
        self.assertEqual(len(keys), 501)
        self.assertEqual(len(set(keys)), 501)
        self.assertEqual(keys[0], "videos/0000.mp4")
        self.assertEqual(keys[-1], "videos/0500.mp4")

    def page(self, view, limit=2, extra=""):
        keys, cursor, bodies = [], "", []
        while True:
            status, _, data = asyncio.run(self.client.request("GET", f"/api/user/v1/library?view={view}&limit={limit}&cursor={quote(cursor)}{extra}",
                                                              headers=self.session))
            self.assertEqual(status, 200, data)
            body = json.loads(data)
            bodies += body["objects"]
            keys += [item["key"] for item in body["objects"]]
            if not body["next_cursor"]:
                return keys, bodies
            cursor = body["next_cursor"]

    def test_recent_lists_newest_files_across_folders(self):
        now = time.time()
        self.put("a/old.txt", b"old", "text/plain", now - 300)
        self.put("b/new.txt", b"new", "text/plain", now - 10)
        self.put("c/mid.txt", b"mid", "text/plain", now - 100)
        self.put("c/same.txt", b"same", "text/plain", now - 100)
        asyncio.run(self.app.objects.put_object(Scope(self.alice.bucket_id, private_access=True), ".tgdrive/private/secret.txt", b"secret", 6, "text/plain"))
        asyncio.run(self.app.objects.put_directory_marker(self.scope, "empty/"))
        keys, _ = self.page("recent")
        self.assertEqual(keys, ["b/new.txt", "c/mid.txt", "c/same.txt", "a/old.txt"], "按修改时间倒序，同一时间按路径，翻页不重复不遗漏")

    def test_recent_reads_only_the_newest_rows(self):
        """沿 (bucket_id, modified_at) 索引读到够数为止，不能退回按主键读出整个空间再排序。"""
        from tgdrive import library
        db, bucket = self.app.metadata.db, self.alice.bucket_id
        for after in ("", "AND o.modified_at<=5 AND (o.modified_at<5 OR o.key>'x')"):
            origin, joins, sql, args = library.query(db, bucket, "", "recent")
            plan = " ".join(row[3] for row in db.execute(
                f"EXPLAIN QUERY PLAN SELECT o.* FROM {origin} {joins} WHERE {sql} {after} ORDER BY o.modified_at DESC, o.key LIMIT 10", args))
            self.assertIn("objects_by_modified", plan)
            self.assertNotIn("TEMP B-TREE", plan)

    def test_photos_are_images_only_and_folder_lists_by_taken_time(self):
        now = time.time()
        self.put("trip/early.jpg", exif_jpeg("2019:05:01 08:00:00"), "image/jpeg", now)
        self.put("trip/plain.jpg", b"\xff\xd8\xff\xdb" + b"\x00" * 64, "image/jpeg", now - 50)
        self.put("trip/day/sub.jpg", b"\xff\xd8\xff\xdb" + b"\x00" * 64, "image/jpeg", now)
        self.put("trip/clip.mp4", b"\x00\x00\x00\x18ftypisom" + b"\x00" * 64, "video/mp4", now)
        self.put("notes.txt", b"x", "text/plain", now)
        keys, bodies = self.page("photos", extra="&folder=" + quote("trip/"))
        self.assertEqual(keys, ["trip/plain.jpg", "trip/early.jpg"], "只列这个文件夹直接包含的图片，有 EXIF 的按拍摄时间（2019 年）排在后面，不含视频")
        self.assertEqual(bodies[1]["taken_at"], datetime(2019, 5, 1, 8, tzinfo=timezone.utc).timestamp())
        self.assertNotIn("taken_at", bodies[0])
        keys, _ = self.page("photos")
        self.assertEqual(keys, ["trip/day/sub.jpg", "trip/early.jpg", "trip/plain.jpg"], "不带文件夹时按路径排列，便于网页按文件夹分段")
        keys, _ = self.page("videos")
        self.assertEqual(keys, ["trip/clip.mp4"])

    def test_folders_group_media_by_parent_directory(self):
        now = time.time()
        for index in range(6):
            self.put(f"trip/{index}.jpg", b"\xff\xd8\xff\xdb" + bytes([index]) * 64, "image/jpeg", now - 100 + index)
        self.put("home.jpg", b"\xff\xd8\xff\xdb" + b"\x09" * 64, "image/jpeg", now)
        self.put("trip/day/sub.jpg", b"\xff\xd8\xff\xdb" + b"\x08" * 64, "image/jpeg", now - 500)
        body = self.get("/api/user/v1/library/folders?view=photos")
        self.assertFalse(body["truncated"])
        self.assertEqual([(item["path"], item["count"]) for item in body["folders"]], [("", 1), ("trip/", 6), ("trip/day/", 1)],
                         "按最近时间倒序；根目录与子文件夹各自成组")
        trip = body["folders"][1]
        self.assertEqual([item["key"] for item in trip["samples"]], ["trip/5.jpg", "trip/4.jpg", "trip/3.jpg", "trip/2.jpg"], "样本取最新的 4 张")
        self.assertEqual(trip["size"], 6 * 68)

    def test_groups_are_paged_with_totals(self):
        now = time.time()
        for index in range(5):
            self.put(f"集{index}/a.mp4", b"\x00\x00\x00\x18ftypisom" + bytes([index]) * 64, "video/mp4", now - index)
        seen, offset = [], 0
        while offset is not None:
            body = self.get(f"/api/user/v1/library/folders?view=videos&offset={offset}&limit=2")
            self.assertEqual((body["total"], body["files"]), (5, 5))
            seen += [item["path"] for item in body["folders"]]
            self.assertTrue(all(len(item["samples"]) == 1 for item in body["folders"]))
            offset = body["next"]
        self.assertEqual(seen, [f"集{index}/" for index in range(5)])
        self.assertEqual(self.get("/api/user/v1/library/folders?view=videos&offset=9")["next"], None)
        for index, album in enumerate(("乙", "甲", None, None)):
            self.put(f"音{index}/{index}.mp3", b"ID3" + bytes([index]) * 64, "audio/mpeg", now)
            if album:
                self.tag(f"音{index}/{index}.mp3", album=album)
        first = self.get("/api/user/v1/library/albums?limit=3")
        self.assertEqual((first["total"], first["total_albums"], first["files"], first["loose_files"], first["next"]), (4, 2, 4, 2, 3))
        self.assertEqual((len(first["albums"]), [item["path"] for item in first["folders"]]), (2, ["音2/"]), "专辑在前，文件夹在后")
        last = self.get("/api/user/v1/library/albums?limit=3&offset=3")
        self.assertEqual((last["albums"], [item["path"] for item in last["folders"]], last["next"]), ([], ["音3/"], None))

    def test_pages_come_from_one_snapshot_while_files_change(self):
        now = time.time()
        clip = lambda name, stamp: self.put(f"{name}/a.mp4", b"\x00\x00\x00\x18ftypisom" + name.encode() * 9, "video/mp4", stamp)
        for index in range(6):
            clip(f"集{index}", now - index)
        url = "/api/user/v1/library/folders?view=videos&limit=2"
        first = self.get(url)
        self.assertEqual(self.get(url)["snapshot"], first["snapshot"], "没有写入时直接复用")
        # 翻页途中：排在后面的一组有了新文件（本来会跳到最前面被漏掉），新增一组，另有一组被删除。
        self.put("集4/b.mp4", b"\x00\x00\x00\x18ftypisom" + b"b" * 64, "video/mp4", now + 10)
        clip("新", now + 20)
        asyncio.run(self.app.objects.delete_objects(self.scope, ["集3/a.mp4"]))
        seen, offset = [item["path"] for item in first["folders"]], first["next"]
        while offset is not None:
            body = self.get(f"{url}&offset={offset}&snapshot={first['snapshot']}")
            self.assertEqual(body["snapshot"], first["snapshot"])
            seen += [item["path"] for item in body["folders"]]
            offset = body["next"]
        self.assertEqual(seen, ["集0/", "集1/", "集2/", "集4/", "集5/"], "不漏、不重，已删除的不再出现")
        fresh = self.get(url)
        self.assertNotEqual(fresh["snapshot"], first["snapshot"])
        self.assertEqual([item["path"] for item in fresh["folders"]], ["新/", "集4/"], "重新打开时看到最新内容")
        # 快照只能用于原来的查询；过期后按新的汇总继续。
        other = self.get(f"/api/user/v1/library/folders?view=photos&offset=2&snapshot={first['snapshot']}")
        self.assertEqual((other["total"], other["folders"]), (0, []))
        self.app.user._snapshots._items.clear()
        self.assertEqual(self.get(f"{url}&offset=2&snapshot={first['snapshot']}")["total"], 6)

    def test_group_survives_when_all_samples_are_deleted(self):
        now = time.time()
        clip = lambda key, stamp: self.put(key, b"\x00\x00\x00\x18ftypisom" + key.encode() * 9, "video/mp4", stamp)
        clip("甲/1.mp4", now)
        for number in range(1, 6):
            clip(f"乙/{number}.mp4", now - 10)
        clip("丙/1.mp4", now - 20)
        url = "/api/user/v1/library/folders?view=videos&limit=1"
        first = self.get(url)
        asyncio.run(self.app.objects.delete_objects(self.scope, [f"乙/{number}.mp4" for number in range(1, 5)] + ["丙/1.mp4"]))
        second = self.get(f"{url}&offset=1&snapshot={first['snapshot']}")
        self.assertEqual([(item["path"], item["count"], [file["key"] for file in item["samples"]]) for item in second["folders"]], [("乙/", 1, ["乙/5.mp4"])])
        self.assertEqual(second["snapshot"], first["snapshot"])
        self.assertEqual((first["files"], second["files"], second["total"]), (7, 3, 3), "合计与换上的分组一致")
        third = self.get(f"{url}&offset=2&snapshot={first['snapshot']}")
        self.assertEqual((third["folders"], third["files"], third["total"], third["next"]), ([], 2, 2, None), "确实空了的跳过，也不再计入")

    def test_album_totals_follow_replaced_groups(self):
        for album, count in (("甲", 1), ("乙", 5), ("丙", 1)):
            for number in range(count):
                key = f"{album}/{number}.mp3"
                self.put(key, b"ID3" + key.encode() * 9, "audio/mpeg")
                self.tag(key, album=album)
        for number in range(5):
            self.put(f"散/{number}.mp3", b"ID3" + f"loose{number}".encode() * 9, "audio/mpeg")
        url = "/api/user/v1/library/albums?limit=1"
        first = self.get(url)
        self.assertEqual((first["total_albums"], first["loose_files"], first["files"], first["total"]), (3, 5, 12, 4))
        # 除第一张以外，清空一张专辑，另一张与散歌各只留下一首。
        rest = [name for name in ("甲", "乙", "丙") if name != first["albums"][0]["album"]]
        keys = [item["key"] for item in self.get("/api/user/v1/library?view=music&limit=100")["objects"]]
        drop = [key for key in keys if key.split("/")[0] in (*rest, "散") and not key.endswith("/4.mp3")]
        asyncio.run(self.app.objects.delete_objects(self.scope, drop))
        shown, body, offset = first["albums"], first, first["next"]
        loose = []
        while offset is not None:
            body = self.get(f"{url}&offset={offset}&snapshot={first['snapshot']}")
            shown, loose, offset = shown + body["albums"], loose + body["folders"], body["next"]
        self.assertEqual((body["total_albums"], body["loose_files"]), (len(shown), sum(item["count"] for item in loose)))
        self.assertEqual((body["files"], body["total"]), (sum(item["count"] for item in shown + loose), len(shown + loose)))

    def test_expired_snapshot_starts_over_instead_of_reusing_the_offset(self):
        now = time.time()
        clip = lambda name, stamp: self.put(f"{name}/a.mp4", b"\x00\x00\x00\x18ftypisom" + name.encode() * 9, "video/mp4", stamp)
        for index in range(5):
            clip(f"集{index}", now - index)
        url = "/api/user/v1/library/folders?view=videos&limit=2"
        first = self.get(url)
        self.assertNotIn("restarted", first)
        # 已显示的一组被删除：后面的整体前移，沿用旧位置会跳过「集2」。
        asyncio.run(self.app.objects.delete_objects(self.scope, ["集0/a.mp4"]))
        self.app.user._snapshots._items.clear()
        page = self.get(f"{url}&offset=2&snapshot={first['snapshot']}")
        self.assertEqual((page["restarted"], [item["path"] for item in page["folders"]], page["next"]), (True, ["集1/", "集2/", "集3/", "集4/"], None))
        self.assertNotEqual(page["snapshot"], first["snapshot"])

    def test_search_matches_path_or_tags_literally(self):
        self.put("music/100%_a.mp3", b"ID3" + b"\x01" * 64, "audio/mpeg")
        self.put("music/1000xa.mp3", b"ID3" + b"\x02" * 64, "audio/mpeg")
        self.put("music/b\\c.txt", b"x", "text/plain")
        self.tag("music/1000xa.mp3", title="Winter Song", artist="歌手甲")
        search = lambda query, extra="": [item["key"] for item in self.get(f"/api/user/v1/search?q={quote(query)}{extra}")["objects"]]
        self.assertEqual(search("0%_A"), ["music/100%_a.mp3"], "% 与 _ 按字面匹配，不区分 ASCII 大小写")
        self.assertEqual(search("b\\c"), ["music/b\\c.txt"])
        self.assertEqual(search("winter 歌手甲"), ["music/1000xa.mp3"], "多个词都命中标签")
        self.assertEqual(search("winter 1000"), ["music/1000xa.mp3"], "一个词命中标签、一个词命中文件名")
        self.assertEqual(search("winter 100%"), [])
        self.assertEqual(search("music", "&prefix=" + quote("music/")), [], "只匹配所选文件夹之下的相对路径")
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE file_metadata SET overrides=? WHERE auto_fields LIKE '%Winter%'", (json.dumps({"title": "改名"}, ensure_ascii=False),))
        self.assertEqual((search("winter"), search("改名")), ([], ["music/1000xa.mp3"]), "手动修改的标签优先，索引随之更新")
        plan = [row[3] for row in self.app.metadata.db.execute("EXPLAIN QUERY PLAN " + library.TAG_MATCH, (1, "x"))]
        self.assertTrue(any(library.TAG_INDEX in line for line in plan), plan)

    def tag(self, key, **fields):
        # 音乐库只读文件级元数据（首次解析字段），不再读取按 Blob 的解析缓存 media_info。
        row = self.app.metadata.db.execute("SELECT metadata_id FROM objects WHERE bucket_id=? AND key=?", (self.alice.bucket_id, key)).fetchone()
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE file_metadata SET auto_fields=?, fields_ready=1, state='ready' WHERE id=?",
                       (json.dumps(fields, ensure_ascii=False), row["metadata_id"]))

    def test_music_groups_by_album_name(self):
        self.put("a/1.mp3", b"ID3" + b"\x01" * 64, "audio/mpeg")
        self.put("b/2.mp3", b"ID3" + b"\x02" * 64, "audio/mpeg")
        self.put("b/3.mp3", b"ID3" + b"\x03" * 64, "audio/mpeg")
        self.put("c/loose.mp3", b"ID3" + b"\x04" * 64, "audio/mpeg")
        self.put("c/blank.mp3", b"ID3" + b"\x05" * 64, "audio/mpeg")
        self.put("根目录.mp3", b"ID3" + b"\x06" * 64, "audio/mpeg")
        self.tag("b/2.mp3", album="精选", artist="甲", track="2/10", duration=30.0)
        self.tag("a/1.mp3", album=" 精选 ", artist="乙", track="1", duration=40.0)
        self.tag("b/3.mp3", album="林间", artist="甲")
        self.tag("c/blank.mp3", album="", title="空专辑")
        body = self.get("/api/user/v1/library/albums")
        self.assertFalse(body["truncated"])
        self.assertEqual([(item["album"], item["count"]) for item in body["albums"]], [("林间", 1), ("精选", 2)],
                         "同名专辑（去掉首尾空白）合为一张，不区分艺人；没有专辑的歌曲不在专辑里")
        self.assertEqual([(item["path"], item["count"]) for item in body["folders"]], [("", 1), ("c/", 2)], "没有专辑的歌曲按所在文件夹分组")
        self.assertEqual([item["key"] for item in body["folders"][1]["samples"]], ["c/blank.mp3", "c/loose.mp3"])
        album = body["albums"][1]
        self.assertEqual([item["key"] for item in album["samples"]], ["a/1.mp3", "b/2.mp3"], "按曲目号排列，第一首作封面")
        self.assertEqual((album["artist"], album["duration"]), ("多位艺人", 70.0))
        self.assertEqual(body["albums"][0]["artist"], "甲")
        keys, _ = self.page("music", extra="&album=" + quote("精选"))
        self.assertEqual(sorted(keys), ["a/1.mp3", "b/2.mp3"])
        keys, _ = self.page("music", extra="&album=")
        self.assertEqual(keys, ["c/blank.mp3", "c/loose.mp3", "根目录.mp3"], "空专辑名与没有标签记录的歌曲都算没有专辑")
        keys, _ = self.page("music", extra="&album=&folder=" + quote("c/"))
        self.assertEqual(keys, ["c/blank.mp3", "c/loose.mp3"], "可以只列一个文件夹里没有专辑的歌曲")
        keys, _ = self.page("music", extra="&album=&folder=")
        self.assertEqual(keys, ["根目录.mp3"])

    def test_music_search_matches_path_and_tags(self):
        self.put("music/b.mp3", b"ID3" + b"\x00" * 64, "audio/mpeg")
        self.put("albums/Rain Song.mp3", b"ID3" + b"\x02" * 64, "audio/mpeg")
        keys, _ = self.page("music", extra="&q=rain")
        self.assertEqual(keys, ["albums/Rain Song.mp3"], "按文件名匹配，不区分大小写")
        keys, _ = self.page("music", extra="&q=" + quote("albums"))
        self.assertEqual(keys, ["albums/Rain Song.mp3"], "也匹配文件夹名")
        self.tag("music/b.mp3", title="晨间漫步", artist="Tessera 乐队", album="林间")
        keys, _ = self.page("music", extra="&q=" + quote("乐队"))
        self.assertEqual(keys, ["music/b.mp3"], "音乐还匹配标签里的歌名、艺人与专辑")
        albums = self.get("/api/user/v1/library/albums?q=" + quote("漫步"))["albums"]
        self.assertEqual([(item["album"], item["count"]) for item in albums], [("林间", 1)], "搜索时只统计匹配的歌曲")
        status, _, _ = asyncio.run(self.client.request("GET", "/api/user/v1/library/folders?view=music", headers=self.session))
        self.assertEqual(status, 400, "音乐按专辑浏览，不提供文件夹分组")

    def test_recent_search_matches_relative_path(self):
        now = time.time()
        self.put("Work/report.txt", b"r", "text/plain", now)
        self.put("notes.txt", b"n", "text/plain", now)
        keys, _ = self.page("recent", extra="&q=work")
        self.assertEqual(keys, ["Work/report.txt"])

    def test_rejects_unknown_view(self):
        status, _, data = asyncio.run(self.client.request("GET", "/api/user/v1/library?view=all", headers=self.session))
        self.assertEqual(status, 400, data)


# ---- 书籍索引用的 SQL 分类要与 Python 的 book_type 逐项一致 ----

class BookIndexTests(unittest.TestCase):
    def test_sql_matches_python(self):
        formats = BOOK_FORMATS + DOCUMENT_FORMATS
        suffixes = [value for extensions, _, _ in formats for value in extensions] + ["jpg", "zip", "bin", ""]
        mimes = {value for _, known, containers in formats for value in (*known, *containers)} | {
            None, "", "application/octet-stream", "binary/x", "image/jpeg", "video/mp4", "audio/mpeg", "text/plain; charset=utf-8", " Application/PDF ;x", "application/json"}
        db = sqlite3.connect(":memory:")
        db.execute("CREATE TABLE objects(key TEXT, content_type TEXT)")
        for suffix, mime in itertools.product(suffixes, mimes):
            for key in (f"目录/a.{suffix}", f"目录/a.{suffix.upper()}", suffix):
                db.execute("DELETE FROM objects")
                db.execute("INSERT INTO objects VALUES(?,?)", (key, mime))
                expected = 2 if book_type(key, mime) else 1 if book_type(key, mime, documents=True) else 0
                with self.subTest(key=key, mime=mime):
                    self.assertEqual(db.execute(f"SELECT {BOOK_SQL} FROM objects").fetchone()[0], expected)


# ---- 文件星标（POST /star、GET /starred）与音乐歌单（/playlists） ----

MP3 = b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"\x00" * 64


class StarPlaylistTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.bob = self.app.accounts.create_user("bob@example.com", "bob password")
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.session = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        self.bob_session = asyncio.run(self.client.login("user", "bob@example.com", "bob password"))

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, data=MP3, content_type="audio/mpeg"):
        asyncio.run(self.app.objects.put_object(self.scope, key, data, len(data), content_type))

    def call(self, method, path, body=None, *, session=None, expect=200):
        payload = b"" if body is None else json.dumps(body).encode()
        status, _, data = asyncio.run(self.client.request(method, "/api/user/v1" + path, payload, headers=session or self.session))
        self.assertEqual(status, expect, data)
        return json.loads(data) if data else None

    def starred(self, extra=""):
        keys, cursor = [], ""
        while True:
            body = self.call("GET", f"/starred?limit=1&cursor={quote(cursor)}{extra}")
            keys += [item["key"] for item in body["objects"]]
            if not body["next_cursor"]:
                return keys
            cursor = body["next_cursor"]

    def test_stars_follow_moves_trash_and_overwrite(self):
        self.put("a/one.txt", b"one", "text/plain")
        self.put("a/two.txt", b"two", "text/plain")
        self.put("b/song.mp3")
        self.assertEqual(self.call("POST", "/star", {"paths": ["a/one.txt", "b/song.mp3"]})["changed"], 2)
        self.assertEqual(self.call("POST", "/star", {"paths": ["a/two.txt"]})["changed"], 1)
        self.assertEqual(self.call("POST", "/star", {"paths": ["a/two.txt"]})["changed"], 0, "已有星标时不重复改动")
        self.assertEqual(self.starred(), ["a/two.txt", "b/song.mp3", "a/one.txt"], "最近加星标的在前，翻页不重复")
        self.assertEqual(self.starred("&kind=audio"), ["b/song.mp3"])
        self.assertEqual(self.starred("&q=one"), ["a/one.txt"])
        listing = self.call("GET", "/list?prefix=a/")
        self.assertTrue(next(item for item in listing["objects"] if item["key"] == "a/one.txt").get("starred_at"))
        self.app.objects.move(self.scope, "a/", "c/")
        self.put("c/one.txt", b"changed", "text/plain")
        self.assertIn("c/one.txt", self.starred(), "移动与覆盖写入保留星标")
        entry = asyncio.run(self.app.objects.trash(self.scope, ["c/one.txt"]))[0]
        self.assertNotIn("c/one.txt", self.starred(), "回收站里的文件不在星标视图")
        self.app.objects.restore(self.scope, [entry["id"]])
        self.assertIn("c/one.txt", self.starred(), "还原后星标仍在")
        asyncio.run(self.app.objects.copy_object(self.scope, "c/one.txt", self.scope, "copy.txt"))
        self.assertNotIn("copy.txt", self.starred(), "复制的文件不继承星标")
        self.call("POST", "/star", {"paths": ["c/one.txt"], "starred": False})
        self.assertNotIn("c/one.txt", self.starred())
        self.call("POST", "/star", {"paths": ["c/"]}, expect=400)
        self.call("POST", "/star", {"paths": ["missing.txt"]}, expect=404)
        self.assertEqual(self.call("GET", "/starred", session=self.bob_session)["objects"], [], "星标按账号隔离")

    def test_playlists_keep_order_and_follow_files(self):
        for name in ("1.mp3", "2.mp3", "3.mp3"):
            self.put("music/" + name)
        self.put("notes.txt", b"x", "text/plain")
        created = self.call("POST", "/playlists", {"name": "  通勤  ", "paths": ["music/1.mp3", "music/2.mp3"]}, expect=201)
        self.assertEqual(created["name"], "通勤")
        playlist = f"/playlists/{created['id']}"
        self.assertEqual(self.call("POST", playlist, {"add": ["music/3.mp3", "music/1.mp3"]})["added"], 1, "已在歌单里的歌曲不重复添加")
        self.call("POST", playlist, {"add": ["notes.txt"]}, expect=400)
        self.call("POST", playlist, {"move": {"path": "music/3.mp3", "before": "music/1.mp3"}})
        keys = lambda: [item["key"] for item in self.call("GET", playlist)["objects"]]
        self.assertEqual(keys(), ["music/3.mp3", "music/1.mp3", "music/2.mp3"])
        self.app.objects.move(self.scope, "music/", "songs/")
        self.assertEqual(keys(), ["songs/3.mp3", "songs/1.mp3", "songs/2.mp3"], "移动文件夹后歌单跟着走")
        entry = asyncio.run(self.app.objects.trash(self.scope, ["songs/1.mp3"]))[0]
        self.assertEqual(keys(), ["songs/3.mp3", "songs/2.mp3"], "回收站里的歌曲不列出")
        listed = self.call("GET", "/playlists")["playlists"]
        self.assertEqual((listed[0]["count"], len(listed[0]["samples"])), (2, 2))
        self.app.objects.restore(self.scope, [entry["id"]])
        self.assertEqual(keys(), ["songs/3.mp3", "songs/1.mp3", "songs/2.mp3"], "还原后回到原来的位置")
        self.assertEqual(self.call("POST", "/playlists/containing", {"paths": ["songs/2.mp3"]})["playlists"], {"songs/2.mp3": [created["id"]]})
        self.call("POST", playlist, {"remove": ["songs/3.mp3"], "name": "晨跑"})
        self.assertEqual(keys(), ["songs/1.mp3", "songs/2.mp3"])
        page = self.call("GET", playlist + "?limit=1")
        self.assertEqual((page["playlist"]["name"], [item["key"] for item in page["objects"]]), ("晨跑", ["songs/1.mp3"]))
        self.assertEqual([item["key"] for item in self.call("GET", f"{playlist}?limit=1&cursor={page['next_cursor']}")["objects"]], ["songs/2.mp3"])
        self.call("GET", playlist, session=self.bob_session, expect=404)
        self.call("POST", playlist + "/delete", {}, session=self.bob_session, expect=404)
        self.call("POST", playlist + "/delete", {}, expect=204)
        self.assertEqual(self.call("GET", "/playlists")["playlists"], [])


class PlaylistShareTests(unittest.TestCase):
    """歌单分享：访客只看到歌单里的歌曲（不含路径），密码、有效期、下载与保存选项，歌单改动立即生效。"""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.bob = self.app.accounts.create_user("bob@example.com", "bob password")
        self.client = Client(self.app)
        self.alice_session = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        self.bob_session = asyncio.run(self.client.login("user", "bob@example.com", "bob password"))
        scope = Scope(self.alice.bucket_id)
        for key in ("私人/歌/a.mp3", "私人/歌/b.mp3", "私人/歌/a.lrc", "私人/secret.mp3"):
            data = b"[00:01.00]hello" if key.endswith(".lrc") else MP3 + key.encode()
            asyncio.run(self.app.objects.put_object(scope, key, data, len(data), "text/plain" if key.endswith(".lrc") else "audio/mpeg"))
        async def register():
            info, _ = self.app.objects.file_metadata.ensure(scope, "私人/歌/a.mp3")
            await self.app.objects.file_metadata.initial_asset(scope, info, "lyrics", "[00:01.00]hello", source="embedded", default=True)
        asyncio.run(register())
        self.playlist = self.call("POST", "/api/user/v1/playlists", {"name": "分享", "paths": ["私人/歌/a.mp3", "私人/歌/b.mp3"]}, expect=201)["id"]

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def call(self, method, path, body=None, *, session=None, expect=200, raw=False):
        payload = b"" if body is None else json.dumps(body).encode()
        status, headers, data = asyncio.run(self.client.request(method, path, payload, headers={} if session is False else session or self.alice_session))
        self.assertEqual(status, expect, data[:300])
        return (headers, data) if raw else json.loads(data) if data else None

    def share(self, **options):
        return self.call("POST", f"/api/user/v1/playlists/{self.playlist}/share", {"enabled": True, **options})["share"]

    def test_visitors_see_only_playlist_songs_without_paths(self):
        share = self.share()
        self.assertEqual((share["download"], share["save"], share["has_password"]), (False, False, False), "两个选项默认关闭")
        page = self.call("GET", f"/api/public/v1/playlists/{share['token']}", session=False)
        self.assertEqual([item["name"] for item in page["items"]], ["a.mp3", "b.mp3"])
        self.assertNotIn("私人", json.dumps(page, ensure_ascii=False), "访客看不到存放路径")
        item = page["items"][0]["id"]
        base = f"/api/public/v1/playlists/{share['token']}/items/{item}"
        _, data = self.call("GET", base + "/content", session=False, raw=True)
        self.assertTrue(data.startswith(MP3))
        self.call("GET", base + "/content?download=1", session=False, expect=403)
        assets = self.call("GET", base + "/assets", session=False)
        self.assertEqual([asset["kind"] for asset in assets], ["lyrics"])
        self.assertNotIn("私人", json.dumps(assets, ensure_ascii=False))
        asset_item, index = assets[0]["path"].split("/")
        _, lyric = self.call("GET", f"/api/public/v1/playlists/{share['token']}/items/{asset_item}/assets/{index}", session=False, raw=True)
        self.assertEqual(lyric, b"[00:01.00]hello")
        # 不在歌单里的文件无法通过编号读取；移出歌单后立即失效。
        from tgdrive.playlists import Playlists
        self.call("GET", f"/api/public/v1/playlists/{share['token']}/items/{Playlists.item_id(share['token'], '私人/secret.mp3')}/content", session=False, expect=404)
        self.call("POST", f"/api/user/v1/playlists/{self.playlist}", {"remove": ["私人/歌/a.mp3"]})
        self.call("GET", base + "/content", session=False, expect=404)
        # 关闭分享后链接失效，再开启得到新链接。
        self.call("POST", f"/api/user/v1/playlists/{self.playlist}/share", {"enabled": False})
        self.call("GET", f"/api/public/v1/playlists/{share['token']}", session=False, expect=404)
        self.assertNotEqual(self.share()["token"], share["token"])

    def test_share_pages_carry_link_preview_metadata(self):
        """分享页的 index.html 带上分享名作为 Open Graph 标题；设了密码、失效的链接不透露名称。"""
        static = Path(self.temp.name) / "static"
        static.mkdir()
        (static / "index.html").write_text(
            '<head><title>Tessera</title><meta name="description" content="站点"><meta property="og:site_name" content="Tessera">'
            '<meta property="og:title" content="Tessera · 标语"><meta property="og:description" content="站点"><meta property="og:url" content="/">'
            '<meta property="og:image" content="/social.png"><meta property="og:image:width" content="1200"><meta name="twitter:card" content="summary_large_image">'
            '<meta name="twitter:title" content="Tessera"><meta name="twitter:description" content="站点"><meta name="twitter:image" content="/social.png"></head>', encoding="utf-8")
        self.app.static_dir = static.resolve()
        page = lambda path: self.call("GET", path, session=False, raw=True)[1].decode()
        token = self.share()["token"]
        html = page(f"/m/{token}")
        self.assertIn("<title>分享 · Tessera</title>", html)
        self.assertIn('<meta property="og:title" content="分享">', html)
        self.assertIn(f'<meta property="og:url" content="http://localhost/m/{token}">', html)
        self.assertIn("2 首", html)
        self.assertNotIn("私人", html, "预览信息不含存放路径")
        self.assertIn('content="http://localhost/social.png"', html, "没有封面时保留站点卡片")
        # 有密码：只给通用标题。
        self.share(password="1234")
        html = page(f"/m/{token}")
        self.assertIn("受密码保护的歌单", html)
        self.assertNotIn("<title>分享 ·", html)
        # 无效令牌：通用标题，不把请求路径写回页面。
        html = page("/m/nonexistent-token")
        self.assertIn("这个链接已失效", html)
        self.assertNotIn("nonexistent-token", html)
        # 单个文件的分享：文件名与大小。
        self.call("POST", "/api/user/v1/public", {"path": "私人/歌/b.mp3", "public": True})
        file_token = self.app.metadata.db.execute("SELECT public_token FROM objects WHERE key='私人/歌/b.mp3'").fetchone()[0]
        html = page(f"/s/{file_token}")
        self.assertIn('<meta property="og:title" content="b.mp3">', html)
        self.assertIn("分享的文件", html)
        self.assertNotIn("私人", html)

    def test_share_card_rewrites_cover(self):
        from tgdrive.static import apply_share_card
        html = ('<title>T</title><meta property="og:site_name" content="T"><meta property="og:image" content="/s.png">'
                '<meta property="og:image:width" content="1200"><meta name="twitter:image" content="/s.png"><meta name="twitter:card" content="summary_large_image">'
                '<meta property="og:title" content="T">')
        out = apply_share_card(html, {"title": 'A "<b>"', "description": "d", "path": "/m/x", "image": "/api/c?thumbnail=poster"})
        self.assertIn("<title>A &quot;&lt;b&gt;&quot; · T</title>".replace("&quot;", '"'), out)
        self.assertIn('content="A &quot;&lt;b&gt;&quot;"', out)
        self.assertEqual(out.count('content="/api/c?thumbnail=poster"'), 2)
        self.assertNotIn("og:image:width", out)
        self.assertIn('<meta name="twitter:card" content="summary">', out)

    def test_password_expiry_download_and_save(self):
        share = self.share(password="1234", download=True, save=True)
        token = share["token"]
        self.assertTrue(self.call("GET", f"/api/public/v1/playlists/{token}", session=False)["password_required"])
        self.call("POST", f"/api/public/v1/playlists/{token}/unlock", {"password": "wrong"}, session=False, expect=400)
        access = self.call("POST", f"/api/public/v1/playlists/{token}/unlock", {"password": "1234"}, session=False)["access"]
        page = self.call("GET", f"/api/public/v1/playlists/{token}?access={access}", session=False)
        self.assertEqual(len(page["items"]), 2)
        item = page["items"][1]["id"]
        self.call("GET", f"/api/public/v1/playlists/{token}/items/{item}/content", session=False, expect=403)
        _, data = self.call("GET", f"/api/public/v1/playlists/{token}/items/{item}/content?download=1&access={access}", session=False, raw=True)
        self.assertTrue(data.startswith(MP3))
        # 访客保存：引用同一份数据到自己的文件夹；自己的分享不能保存。
        self.call("POST", f"/api/user/v1/playlist-shares/{token}/save", {"destination": "收到的", "items": [item]}, session=self.bob_session, expect=403)
        saved = self.call("POST", f"/api/user/v1/playlist-shares/{token}/save", {"destination": "收到的", "items": [item], "access": access}, session=self.bob_session)
        self.assertEqual(saved["items"], ["收到的/b.mp3"])
        self.assertEqual(self.call("GET", f"/api/user/v1/playlist-shares/{token}/status", session=self.bob_session)["own"], False)
        self.call("POST", f"/api/user/v1/playlist-shares/{token}/save", {"destination": "", "access": access}, expect=400)
        audit = [row["detail"] or "" for row in self.app.metadata.db.execute("SELECT detail FROM audit_log WHERE action LIKE 'playlist%'")]
        self.assertTrue(audit and not any("1234" in detail or token in detail for detail in audit), "审计不记录密码与令牌")
        # 关闭保存后访客不能再保存；过期后链接不可用。
        self.share(save=False)
        self.call("POST", f"/api/user/v1/playlist-shares/{token}/save", {"destination": "", "access": access}, session=self.bob_session, expect=400)
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE playlists SET share_expires_at=? WHERE id=?", (time.time() - 1, self.playlist))
        self.call("GET", f"/api/public/v1/playlists/{token}?access={access}", session=False, expect=410)


# ---- 跨设备续播：较新的记录生效、看完后同步、私密内容不上传、继续观看列表 ----

class ViewProgressTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope, self.client = Scope(self.alice.bucket_id), Client(self.app)
        self.auth = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, data, kind="video/mp4"):
        scope = Scope(self.alice.bucket_id, private_access=True) if key.startswith(".tgdrive/") else self.scope
        return asyncio.run(self.app.objects.put_object(scope, key, data, None, kind, declared_type=True))

    def call(self, method, path, payload=None, auth=None):
        status, _, data = asyncio.run(self.client.request(method, "/api/user/v1/progress" + path,
            json.dumps(payload).encode() if payload is not None else b"", self.auth if auth is None else auth))
        return status, json.loads(data) if data else None

    def save(self, etag, position, total=600, age=0):
        return self.call("POST", "", {"items": [{"etag": etag, "position": position, "total": total, "age": age}]})

    def test_newer_record_wins_regardless_of_arrival_order(self):
        etag = self.put("影视/a.mp4", b"a").etag
        self.assertEqual(self.call("GET", f"?etag={etag}")[0], 404)
        self.assertEqual(self.save(etag, 300)[1], {"saved": 1})
        # 断网的设备过一会儿才补传较早的位置，不能把较新的盖掉。
        self.assertEqual(self.save(etag, 100, age=3600)[1], {"saved": 0})
        status, value = self.call("GET", f"?etag={etag}")
        self.assertEqual((status, value["position"], value["total"]), (200, 300, 600))
        self.assertLess(value["age"], 5)
        # 看完：保留记录，让其他设备不再跳回旧位置。
        self.save(etag, 0)
        self.assertEqual(self.call("GET", f"?etag={etag}")[1]["position"], 0)
        self.assertEqual(self.call("GET", "/unfinished")[1]["objects"], [])

    def test_private_unknown_and_other_accounts_are_not_recorded(self):
        private = self.put(".tgdrive/private/秘密.mp4", b"secret").etag
        self.assertEqual(self.save(private, 10)[1], {"saved": 0})
        self.assertEqual(self.save("no-such-etag", 10)[1], {"saved": 0})
        etag = self.put("a.mp4", b"a").etag
        self.save(etag, 10)
        admin = asyncio.run(self.client.login("user", "admin@example.com", "admin password"))
        self.assertEqual(self.call("GET", f"?etag={etag}", auth=admin)[0], 404)

    def test_unfinished_follows_moves_and_filters_by_view(self):
        video, book = self.put("影视/a.mp4", b"a").etag, self.put("书/b.pdf", b"%PDF-1.4", "application/pdf").etag
        self.save(video, 300, age=60)
        self.save(book, 12, 300)
        self.app.objects.move(self.scope, "影视/a.mp4", "电影/新名字.mp4")
        items = self.call("GET", "/unfinished")[1]["objects"]
        self.assertEqual([item["key"] for item in items], ["书/b.pdf", "电影/新名字.mp4"])
        self.assertEqual(items[1]["progress"]["position"], 300)
        self.assertEqual([item["key"] for item in self.call("GET", "/unfinished?view=videos")[1]["objects"]], ["电影/新名字.mp4"])
        self.assertEqual([item["key"] for item in self.call("GET", "/unfinished?view=books")[1]["objects"]], ["书/b.pdf"])
        asyncio.run(self.app.objects.delete_objects(self.scope, ["书/b.pdf"]))
        self.assertEqual(len(self.call("GET", "/unfinished")[1]["objects"]), 1)

    def test_rejects_bad_input_and_requires_csrf(self):
        etag = self.put("a.mp4", b"a").etag
        for value in ({"position": -1, "total": 5}, {"position": "3", "total": 5}, {"position": float("nan"), "total": 5}, {"position": True, "total": 5}):
            self.assertEqual(self.call("POST", "", {"items": [{"etag": etag, **value}]})[0], 400, value)
        self.assertEqual(self.call("POST", "", {"items": []})[0], 400)
        self.assertEqual(self.call("POST", "", {"items": [{"etag": etag, "position": 1, "total": 2}]}, auth={"cookie": self.auth["cookie"]})[0], 403)

    def test_keeps_only_the_latest_records(self):
        from tgdrive import progress
        etags = [self.put(f"{i}.mp4", str(i).encode()).etag for i in range(4)]
        limit, progress.LIMIT = progress.LIMIT, 3
        try:
            for index, etag in enumerate(etags):
                self.save(etag, 10, age=100 - index)
        finally:
            progress.LIMIT = limit
        self.assertEqual([self.call("GET", f"?etag={etag}")[0] for etag in etags], [404, 200, 200, 200])
