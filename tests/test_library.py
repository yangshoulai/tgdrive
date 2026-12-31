"""跨文件夹浏览（GET /api/user/v1/library）与照片拍摄时间（exif.py）。"""
import asyncio
import json
import struct
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from tests.test_public_links import Client
from tgdrive import exif, library
from tgdrive.app import create_app
from tgdrive.objects import Scope


def exif_jpeg(taken: str, offset: str | None = None, order: str = "<") -> bytes:
    """最小的带 EXIF 的 JPEG：IFD0 指向 Exif 子目录，子目录里有 DateTimeOriginal（和可选的时区）。"""
    mark = b"II" if order == "<" else b"MM"
    entries = [(exif.DATETIME_ORIGINAL, taken.encode() + b"\x00")] + ([(0x9011, offset.encode() + b"\x00")] if offset else [])
    ifd0_at = 8
    sub_at = ifd0_at + 2 + 12 + 4
    data_at = sub_at + 2 + 12 * len(entries) + 4
    tiff = mark + struct.pack(order + "HI", 42, ifd0_at)
    tiff += struct.pack(order + "H", 1) + struct.pack(order + "HHII", exif.EXIF_IFD, 4, 1, sub_at) + struct.pack(order + "I", 0)
    blob, sub = b"", struct.pack(order + "H", len(entries))
    for tag, value in entries:
        sub += struct.pack(order + "HHII", tag, 2, len(value), data_at + len(blob))
        blob += value
    tiff += sub + struct.pack(order + "I", 0) + blob
    app1 = b"Exif\x00\x00" + tiff
    return b"\xff\xd8" + b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1 + b"\xff\xda" + b"\x00" * 64


def heic(taken: str, gap: int = 0) -> bytes:
    """最小的 HEIC：meta 里登记一个 Exif 条目，数据放在 mdat，gap 为它前面的字节数。"""
    def box(kind, body):
        return struct.pack(">I4s", len(body) + 8, kind) + body
    payload = struct.pack(">I", 6) + exif_jpeg(taken)[6:].partition(b"Exif\x00\x00")[1] + exif_jpeg(taken).partition(b"Exif\x00\x00")[2]
    infe = box(b"infe", b"\x02\x00\x00\x00" + struct.pack(">HH4s", 7, 0, b"Exif") + b"\x00")

    def meta(offset):
        iloc = b"\x01\x00\x00\x00\x44\x00" + struct.pack(">H", 1) + struct.pack(">HHHHII", 7, 0, 0, 1, offset, len(payload))
        return box(b"meta", b"\x00" * 4 + box(b"iinf", b"\x00" * 4 + struct.pack(">H", 1) + infe) + box(b"iloc", iloc))
    head = box(b"ftyp", b"heic\x00\x00\x00\x00mif1heic")
    offset = len(head) + len(meta(0)) + 8 + gap
    return head + meta(offset) + box(b"mdat", b"\x00" * gap + payload)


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


if __name__ == "__main__":
    unittest.main()
