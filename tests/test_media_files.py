import asyncio
import base64
import ctypes.util
import io
import json
import shutil
import sqlite3
import struct
import subprocess
import tempfile
import unittest
import zipfile
import zlib
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from urllib.parse import quote

from tests.support import WEBP, BytesHttp, Client, FakeHttp, song
from tgdrive.app import create_app
from tgdrive.errors import VersionConflict
from tgdrive.filekinds import kind_of, served_type
from tgdrive.media.book_covers import BookCoverError, read_cover
from tgdrive.media.service import FileAccess, MediaService
from tgdrive.metadata import Metadata
from tgdrive.objects import Scope
from tgdrive.offline.mp4 import video_size
from tgdrive.sniff import resolve, sniff

# ---- 文件级元数据：升级补建、音乐库只读存储的元数据、排除内置字幕、在线查找信息。仅使用临时存储 ----

class FileMetadataTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "data"
        self.app = create_app(self.root, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("test encryption passphrase", "admin@example.com", "admin password")
        self.user = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.user.bucket_id)
        self.store = self.app.objects.file_metadata
        self.client = Client(self.app)
        self.auth = await self.client.login("user", "alice@example.com", "alice password")

    async def asyncTearDown(self):
        await self.app.media.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    async def put(self, key, data=None, mime="audio/mpeg"):
        return await self.app.objects.put_object(self.scope, key, song() if data is None else data, content_type=mime, declared_type=True)

    async def get(self, path):
        status, _, data = await self.client.request("GET", path, b"", self.auth)
        self.assertEqual(status, 200, data)
        return json.loads(data)

    async def test_upgrade_backfills_from_parse_cache_without_reading(self):
        parsed = await self.put("音乐/晴天.mp3")
        await self.app.media.ensure_metadata(self.scope, parsed.key)
        fresh = await self.put("音乐/新歌.mp3", song(title="新歌"))
        note = await self.put("文档/a.txt", b"hello", "text/plain")
        self.app.metadata.close()
        # 模拟升级前的数据库：对象还没有元数据编号，只有按 Blob 的解析缓存。
        with closing(sqlite3.connect(self.root / "meta.db")) as db:
            db.execute("UPDATE objects SET metadata_id=NULL")
            db.execute("DELETE FROM file_metadata")
            db.execute("DELETE FROM media_info WHERE blob_uuid=?", (fresh.blob_uuid,))
            db.execute("PRAGMA user_version=43")
            db.commit()
        with closing(Metadata(self.root / "meta.db")) as migrated:
            rows = {row["key"]: row for row in migrated.db.execute(
                "SELECT o.key, f.kind, f.state, f.fields_ready, f.auto_fields FROM objects o JOIN file_metadata f ON f.id=o.metadata_id")}
        self.assertEqual(set(rows), {parsed.key, fresh.key, note.key})
        cached = rows[parsed.key]
        self.assertEqual((cached["kind"], cached["state"], cached["fields_ready"]), ("audio", "ready", 1))
        fields = json.loads(cached["auto_fields"])
        self.assertEqual((fields["title"], fields["artist"]), ("晴天", "周杰伦"))
        self.assertGreater(fields["duration"], 0)
        # 没有解析缓存的音频留给后台按需解析；其他文件只管理封面。
        self.assertEqual((rows[fresh.key]["state"], rows[fresh.key]["fields_ready"]), ("pending", 0))
        self.assertEqual((rows[note.key]["kind"], rows[note.key]["state"]), ("other", "ready"))

    async def test_music_library_uses_stored_metadata_only(self):
        info = await self.put("音乐/晴天.mp3")
        editor = self.app.media.editor
        opened = await editor.info(self.scope, info.key)
        job = await editor.start(self.scope, info.key, {"etag": info.etag, "revision": opened["revision"],
                                                        "fields": {"album": "我的专辑", "title": "改过的歌名", "track": "3"}})
        await editor.jobs[job["id"]].task
        # 解析缓存里的旧标签不再参与展示与归类。
        self.app.metadata.db.execute("UPDATE media_info SET album='缓存专辑', title='缓存歌名' WHERE blob_uuid=?", (info.blob_uuid,))
        albums = await self.get("/api/user/v1/library/albums")
        self.assertEqual([item["album"] for item in albums["albums"]], ["我的专辑"])
        page = await self.get("/api/user/v1/library?view=music&album=" + quote("我的专辑"))
        media = page["objects"][0]["media"]
        self.assertEqual((media["title"], media["album"], media["track"], media["artist"]), ("改过的歌名", "我的专辑", "3", "周杰伦"))
        self.assertNotIn("metadata_revision", media)
        found = await self.get("/api/user/v1/library?view=music&q=" + quote("改过"))
        self.assertEqual(len(found["objects"]), 1)
        self.assertEqual((await self.get("/api/user/v1/library?view=music&q=" + quote("缓存")))["objects"], [])
        # 非音视频文件不带 media 字段。
        note = await self.put("a.txt", b"hello", "text/plain")
        self.assertNotIn((note.bucket_id, note.key), self.app.objects.file_media_fields([note]))

    async def test_reset_field_restores_file_value(self):
        info = await self.put("音乐/晴天.mp3")
        editor = self.app.media.editor
        opened = await editor.info(self.scope, info.key)
        job = await editor.start(self.scope, info.key, {"etag": info.etag, "revision": opened["revision"], "fields": {"title": "", "album": "我的专辑"}})
        await editor.jobs[job["id"]].task
        opened = await editor.info(self.scope, info.key)
        self.assertEqual((opened["fields"]["title"], opened["overridden"]), ("", ["album", "title"]))
        self.assertEqual(opened["auto_fields"]["title"], "晴天")
        # null 表示去掉覆盖，恢复为文件自带的值；其他覆盖保留。
        job = await editor.start(self.scope, info.key, {"etag": info.etag, "revision": opened["revision"], "fields": {"title": None}})
        await editor.jobs[job["id"]].task
        self.assertEqual(editor.jobs[job["id"]].state, "done", editor.jobs[job["id"]].detail)
        opened = await editor.info(self.scope, info.key)
        self.assertEqual((opened["fields"]["title"], opened["fields"]["album"], opened["overridden"]), ("晴天", "我的专辑", ["album"]))

    async def test_over_limit_subtitles_do_not_lock_field_edits(self):
        from tgdrive.media.records import ASSET_LIMIT
        info = await self.put("视频/b.mkv", b"\x1a\x45\xdf\xa3" + b"\x00" * 64, "video/x-matroska")
        await self.app.media.ensure_metadata(self.scope, info.key)
        row = self.store.row(info.metadata_id)
        # 旧版本自动提取时不检查数量：模拟已有 ASSET_LIMIT+2 条字幕。
        for index in range(ASSET_LIMIT + 2):
            asset = await self.store.stage_text(self.scope, info, "subtitle", f"1\n00:00:01,000 --> 00:00:02,000\n第{index}条\n", source=f"embedded:{index}")
            with self.app.metadata.transaction() as db:
                self.store.insert_asset(db, asset)
        # 自动提取不再超过上限。
        await self.store.initial_asset(self.scope, info, "subtitle", "1\n00:00:01,000 --> 00:00:02,000\nx\n", source="embedded:99")
        self.assertEqual(len(self.store.assets(info.metadata_id, "subtitle")), ASSET_LIMIT + 2)
        editor = self.app.media.editor
        job = await editor.start(self.scope, info.key, {"etag": info.etag, "revision": row["revision"], "fields": {"title": "新标题"}})
        await editor.jobs[job["id"]].task
        self.assertEqual(editor.jobs[job["id"]].state, "done", editor.jobs[job["id"]].detail)

    async def test_excluded_embedded_subtitles_stop_falling_back(self):
        info = await self.put("视频/a.mkv", b"\x1a\x45\xdf\xa3" + b"\x00" * 64, "video/x-matroska")
        _, row = self.store.ensure(self.scope, info.key)
        streams = [{"index": 0, "text": True, "language": "chi"}, {"index": 1, "text": True, "language": "eng"}, {"index": 2, "text": False}]
        self.assertEqual([item["index"] for item in self.store.embedded_subtitles(row, streams)], [0, 1])
        editor = self.app.media.editor
        await self.app.media.ensure_metadata(self.scope, info.key)
        row = self.store.row(info.metadata_id)
        job = await editor.start(self.scope, info.key, {"etag": info.etag, "revision": row["revision"], "subtitles": {"exclude": [1]}})
        await editor.jobs[job["id"]].task
        self.assertEqual(editor.jobs[job["id"]].state, "done", editor.jobs[job["id"]].detail)
        row = self.store.row(info.metadata_id)
        self.assertEqual([item["index"] for item in self.store.embedded_subtitles(row, streams)], [0])
        with self.assertRaises(ValueError):
            await editor.start(self.scope, info.key, {"etag": info.etag, "revision": row["revision"], "subtitles": {"exclude": ["1"]}})

    async def test_info_lookup_returns_structured_fields_without_tokens(self):
        http = FakeHttp()
        self.app.media.http = http
        http.add("https://lrclib.net/api/search", (200, [
            {"id": 7, "trackName": "晴天", "artistName": "周杰伦", "albumName": "叶惠美", "duration": 269.0, "syncedLyrics": "[00:29.00]故事的小黄花"},
        ]))
        info = await self.put("音乐/晴天.mp3")
        status, _, data = await self.client.request("POST", "/api/user/v1/media/lookup",
                                                    json.dumps({"path": info.key, "want": "info"}).encode(), self.auth)
        self.assertEqual(status, 200, data)
        body = json.loads(data)
        by_provider = {item["provider"]: item for item in body["candidates"]}
        self.assertEqual(by_provider["lrclib"]["fields"], {"title": "晴天", "artist": "周杰伦", "album": "叶惠美"})
        self.assertEqual(by_provider["embedded"]["fields"]["title"], "晴天")
        self.assertTrue(all(item["token"] == "" and item["want"] == "info" for item in body["candidates"]))
        media = await self.get("/api/user/v1/media/info?path=" + quote(info.key))
        self.assertIn({"id": "lrclib", "name": "LRCLIB"}, media["providers"]["info"])


# ---- 文件级元数据编辑回归：内容不变、小资源计费、版本冲突、生命周期和权限。仅使用临时存储 ----

FFMPEG = shutil.which("ffmpeg")
LYRICS = "[00:00.10]第一句 # = ; \\\n[00:00.20]Second line\n"
SRT = "1\n00:00:00,200 --> 00:00:01,500\n第一句字幕\n"


class AudioEditorTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.folder = Path(self.temp.name)
        self.app = create_app(self.folder / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("test encryption passphrase", "admin@example.com", "admin password")
        self.user = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.user.bucket_id)
        self.editor = self.app.media.editor
        self.store = self.app.objects.file_metadata

    async def asyncTearDown(self):
        await self.app.media.stop()
        await self.app.thumbnails.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    def sample(self, extension):
        if not FFMPEG:
            self.skipTest("需要 FFmpeg")
        path = self.folder / ("source." + extension)
        subprocess.run([FFMPEG, "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.4",
                        "-metadata", "artist=原歌手", "-metadata", "comment=keep me", str(path)], check=True)
        return path

    async def start(self, scope, key, payload):
        info, row = self.store.ensure(scope, key)
        return await self.editor.start(scope, key, {"revision": row["revision"], **payload})

    async def wait(self, job):
        await asyncio.wait_for(self.editor.jobs[job["id"]].task, timeout=20)
        return self.editor.status(self.scope, [job["id"]])[0]

    async def put(self, key="song.mp3", data=None, mime="audio/mpeg"):
        return await self.app.objects.put_object(self.scope, key, song() if data is None else data, content_type=mime, declared_type=True)

    async def test_fields_and_lyrics_do_not_read_or_replace_original(self):
        info = await self.put()
        await self.editor.info(self.scope, info.key)
        with patch.object(self.app.objects.engine, "stream", side_effect=AssertionError("编辑不得读取原文件")):
            result = await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"title": "新歌曲", "artist": "新歌手", "album": "新专辑", "lyrics": LYRICS}}))
        self.assertEqual(result["state"], "done", result)
        latest = await self.editor.info(self.scope, info.key)
        self.assertEqual((latest["fields"]["title"], latest["fields"]["artist"], latest["lyrics"]), ("新歌曲", "新歌手", LYRICS.strip()))
        current = self.app.objects.head_object(self.scope, info.key)
        self.assertEqual((current.blob_uuid, current.etag, current.modified_at, current.size), (info.blob_uuid, info.etag, info.modified_at, info.size))
        resources = self.store.assets(info.metadata_id)
        self.assertTrue(resources)
        self.assertTrue(all(item["object_key"].startswith(".tgdrive/media/") for item in resources))
        self.assertEqual(self.app.objects._bucket(info.bucket_id)["used_bytes"], info.size + sum(item["size"] for item in resources))
        self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM objects WHERE key LIKE '%.lrc' AND substr(key,1,9)!='.tgdrive/'").fetchone()[0], 0)
        raw = self.app.metadata.db.execute("SELECT auto_fields,overrides FROM file_metadata WHERE id=?", (info.metadata_id,)).fetchone()
        self.assertNotIn("第一句", str(tuple(raw)))

    async def test_all_audio_formats_keep_exact_original_bytes(self):
        for extension in ("mp3", "flac", "m4a", "wav"):
            path = self.sample(extension)
            data = path.read_bytes()
            info = await self.put(path.name, data, "audio/" + extension)
            await self.editor.info(self.scope, path.name)
            result = await self.wait(await self.start(self.scope, path.name, {"etag": info.etag, "fields": {"title": "中文歌曲", "lyrics": LYRICS}}))
            self.assertEqual(result["state"], "done", result)
            self.assertEqual(b"".join([piece async for piece in self.app.objects.engine.stream(info.blob_uuid, bucket_id=self.scope.bucket_id)]), data)

    async def test_multiple_subtitles_update_delete_and_no_resurrection(self):
        info = await self.put("movie.mp4", b"video fixture", "video/mp4")
        await self.app.objects.put_object(self.scope, "movie.zh.srt", SRT.encode(), content_type="application/x-subrip")
        self.assertEqual(self.app.objects.preview_assets(self.scope, info.key), [])
        self.assertEqual(len(self.app.objects.related_media_files(self.scope, info.key)), 1)
        result = await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"actors": "演员甲、演员乙", "director": "导演甲"}, "subtitles": {"upsert": [
            {"text": SRT, "language": "zh-CN", "title": "中文字幕", "default": True},
            {"text": SRT.replace("第一句字幕", "Hello"), "language": "en", "title": "English", "default": False}]}}))
        self.assertEqual(result["state"], "done", result)
        assets = self.store.assets(info.metadata_id, "subtitle")
        # 模拟首次提取的中文轨；删除后后台不能重新加回这一来源。
        zh = next(item for item in assets if item["language"] == "zh-CN")
        self.app.metadata.db.execute("UPDATE file_media_assets SET source='embedded:0' WHERE id=?", (zh["id"],))
        self.assertEqual({item["language"] for item in assets}, {"zh-CN", "en"})
        zh, en = next(item for item in assets if item["language"] == "zh-CN"), next(item for item in assets if item["language"] == "en")
        result = await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "subtitles": {"remove": [zh["id"]], "upsert": [{"id": en["id"], "title": "English default", "default": True}]}}))
        self.assertEqual(result["state"], "done", result)
        await self.store.initial_asset(self.scope, info, "subtitle", SRT, source="embedded:0", language="zh-CN")
        remaining = self.store.assets(info.metadata_id, "subtitle")
        self.assertEqual(len(remaining), 1)
        self.assertEqual((remaining[0]["title"], remaining[0]["is_default"]), ("English default", 1))
        await self.store.initial_asset(self.scope, info, "subtitle", SRT, source="embedded:1", language="ja")
        self.assertEqual(len(self.store.assets(info.metadata_id, "subtitle")), 2)
        self.assertEqual(self.app.objects.head_object(self.scope, info.key).etag, info.etag)

    async def test_revision_conflict_and_cancel_preserve_resources(self):
        info = await self.put()
        await self.editor.info(self.scope, info.key)
        result = await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"title": "已保存"}}))
        self.assertEqual(result["state"], "done", result)
        with self.assertRaises(VersionConflict):
            await self.editor.start(self.scope, info.key, {"etag": info.etag, "revision": 0, "fields": {"title": "冲突"}})
        await self.editor.slot.acquire()
        try:
            job = await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"lyrics": "取消歌词"}})
            await asyncio.sleep(0)
            self.editor.cancel(self.scope, job["id"])
            self.assertEqual((await self.wait(job))["state"], "cancelled")
        finally:
            self.editor.slot.release()
        self.assertEqual((await self.editor.info(self.scope, info.key))["fields"]["title"], "已保存")
        self.assertTrue(self.editor.cancel(self.scope, result["id"])["committed"])

    async def test_quota_failure_rolls_back_and_cleans_staged_objects(self):
        info = await self.put()
        await self.editor.info(self.scope, info.key)
        used = self.app.objects._bucket(info.bucket_id)["used_bytes"]
        self.app.metadata.db.execute("UPDATE buckets SET quota_bytes=? WHERE id=?", (used + len(SRT.encode()) + 50, info.bucket_id))
        result = await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"title": "不可提交", "lyrics": "新歌词" * 300}}))
        self.assertEqual(result["state"], "failed")
        self.assertEqual(self.app.objects._bucket(info.bucket_id)["used_bytes"], used)
        self.assertEqual((await self.editor.info(self.scope, info.key))["fields"]["title"], "晴天")

    async def test_copy_move_trash_restore_and_delete_preserve_independence(self):
        info = await self.put()
        await self.editor.info(self.scope, info.key)
        await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"title": "源歌曲", "lyrics": LYRICS}}))
        copied = self.app.objects.link_copy(info.bucket_id, info.key, self.scope, "copy.mp3")
        self.assertNotEqual(copied.metadata_id, info.metadata_id)
        await self.wait(await self.start(self.scope, copied.key, {"etag": copied.etag, "fields": {"title": "副本"}}))
        self.assertEqual((await self.editor.info(self.scope, info.key))["fields"]["title"], "源歌曲")
        self.app.objects.move(self.scope, info.key, "renamed.mp3")
        entries = await self.app.objects.trash(self.scope, ["renamed.mp3"])
        self.app.objects.restore(self.scope, [entries[0]["id"]])
        self.assertEqual((await self.editor.info(self.scope, "renamed.mp3"))["fields"]["title"], "源歌曲")
        await self.app.objects.delete_objects(self.scope, ["renamed.mp3"])
        self.assertIsNone(self.store.row(info.metadata_id))
        self.assertTrue(self.store.assets(copied.metadata_id))
        self.assertEqual(self.app.objects._bucket(info.bucket_id)["used_bytes"], copied.size + sum(a["size"] for a in self.store.assets(copied.metadata_id)))

    async def test_private_assets_and_jobs_require_source_authorization(self):
        private = Scope(self.user.bucket_id, ".tgdrive/private/", private_access=True)
        key = ".tgdrive/private/song.mp3"
        info = await self.app.objects.put_object(private, key, song(), content_type="audio/mpeg")
        # 没有保存歌词时编辑器预填内置歌词，但不另存资源。
        opened = await self.editor.info(private, key)
        self.assertEqual((opened["lyrics_source"], self.store.assets(info.metadata_id, "lyrics")), ("embedded", []))
        self.assertIn("故事", opened["lyrics"])
        job = await self.start(private, key, {"etag": info.etag, "fields": {"lyrics": LYRICS}})
        await asyncio.wait_for(self.editor.jobs[job["id"]].task, timeout=20)
        asset = self.store.assets(info.metadata_id, "lyrics")[0]
        with self.assertRaises(PermissionError):
            await self.store.read_asset(self.scope, key, asset["id"])
        data, _, _ = await self.store.read_asset(private, key, asset["id"])
        self.assertIn("第一句", data.decode())
        revoked = False
        def authorize():
            if revoked:
                raise PermissionError("已上锁")
        guarded = Scope(self.user.bucket_id, private_access=True, authorize=authorize)
        read = self.app.objects.engine.read_small
        async def lock_while_reading(blob):
            nonlocal revoked
            data = await read(blob); revoked = True; return data
        with patch.object(self.app.objects.engine, "read_small", lock_while_reading):
            with self.assertRaises(PermissionError):
                await self.store.read_asset(guarded, key, asset["id"])

    async def test_http_requires_csrf_and_never_audits_text(self):
        client = Client(self.app)
        auth = await client.login("user", "alice@example.com", "alice password")
        info = await self.put()
        await self.editor.info(self.scope, info.key)
        payload = json.dumps({"path": info.key, "etag": info.etag, "revision": 0, "fields": {"title": "不要记录的歌名", "lyrics": "正文" * 100000}}).encode()
        self.assertEqual((await client.request("POST", "/api/user/v1/media/edit", payload, {"cookie": auth["cookie"]}))[0], 403)
        status, _, data = await client.request("POST", "/api/user/v1/media/edit", payload, auth)
        self.assertEqual(status, 202, data)
        self.assertEqual((await self.wait(json.loads(data)))["state"], "done")
        rows = self.app.metadata.db.execute("SELECT target,detail FROM audit_log WHERE action='media.edit'").fetchall()
        self.assertTrue(rows)
        self.assertNotIn("不要记录", str([tuple(row) for row in rows]))
        self.assertNotIn("正文", str([tuple(row) for row in rows]))

    async def test_custom_covers_are_independent_and_other_files_only_support_covers(self):
        from dataclasses import replace
        info = await self.put("note.txt", b"plain text", "text/plain")
        self.assertFalse((await self.editor.info(self.scope, info.key))["editable"])
        with self.assertRaises(ValueError):
            await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"title": "no"}})
        scope = replace(self.scope, custom_cover=True)
        for variant in ("thumb", "grid", "poster"):
            await self.app.objects.set_thumbnail(scope, info.key, WEBP, variant)
        copied = self.app.objects.link_copy(info.bucket_id, info.key, self.scope, "copy.txt")
        await self.app.objects.set_thumbnail(scope, copied.key, WEBP + b"different", "thumb")
        versions = self.app.objects.file_thumbnail_versions([info, copied])
        data, _, _ = await self.app.objects.get_thumbnail_by_etag(self.scope, copied.etag,
            version=versions[(copied.bucket_id, copied.key)]["thumb"])
        self.assertEqual(data, WEBP + b"different")
        self.assertEqual((await self.app.objects.read_thumbnail(info))[0], WEBP)
        self.assertEqual(set(versions[(info.bucket_id, info.key)]), {"thumb", "grid", "poster"})

    async def test_public_metadata_assets_follow_password_and_revocation(self):
        client = Client(self.app)
        auth = await client.login("user", "alice@example.com", "alice password")
        info = await self.put()
        await self.editor.info(self.scope, info.key)
        await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"lyrics": LYRICS}}))
        payload = json.dumps({"paths": [info.key], "public": True, "password": "share secret"}).encode()
        status, _, data = await client.request("POST", "/api/user/v1/public", payload, auth)
        self.assertEqual(status, 200, data)
        token = json.loads(data)["objects"][0]["public_token"]
        base = "/api/public/v1/objects/" + token
        self.assertEqual((await client.request("GET", base + "/preview-assets"))[0], 403)
        status, _, data = await client.request("POST", base + "/unlock", json.dumps({"password": "share secret"}).encode())
        self.assertEqual(status, 200, data)
        access = json.loads(data)["access"]
        status, _, data = await client.request("GET", base + "/preview-assets?access=" + access)
        self.assertEqual(status, 200, data)
        asset = json.loads(data)["assets"][0]
        route = base + "/asset?access=" + access + "&id=" + asset["id"]
        status, _, data = await client.request("GET", route)
        self.assertEqual(status, 200, data)
        self.assertIn("第一句", data.decode())
        other = await self.put("other.mp3")
        await self.editor.info(self.scope, other.key)
        await self.wait(await self.start(self.scope, other.key, {"etag": other.etag, "fields": {"lyrics": LYRICS}}))
        foreign = self.store.assets(other.metadata_id, "lyrics")[0]
        self.assertEqual((await client.request("GET", base + "/asset?access=" + access + "&id=" + foreign["id"]))[0], 404)
        await client.request("POST", "/api/user/v1/public", json.dumps({"paths": [info.key], "public": False}).encode(), auth)
        self.assertEqual((await client.request("GET", route))[0], 404)

    async def test_library_search_and_album_group_use_manual_fields(self):
        from urllib.parse import quote
        info = await self.put()
        await self.editor.info(self.scope, info.key)
        await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"title": "编辑歌名", "album": "编辑专辑", "artist": "编辑歌手"}}))
        client = Client(self.app)
        auth = await client.login("user", "alice@example.com", "alice password")
        status, _, data = await client.request("GET", "/api/user/v1/library?view=music&q=" + quote("编辑歌名"), headers=auth)
        self.assertEqual(status, 200, data)
        self.assertEqual(len(json.loads(data)["objects"]), 1)
        status, _, data = await client.request("GET", "/api/user/v1/library/albums", headers=auth)
        self.assertEqual(status, 200, data)
        self.assertEqual((json.loads(data)["albums"][0]["album"], json.loads(data)["albums"][0]["artist"]), ("编辑专辑", "编辑歌手"))
        await self.wait(await self.start(self.scope, info.key, {"etag": info.etag, "fields": {"album": "", "artist": ""}}))
        status, _, data = await client.request("GET", "/api/user/v1/library/albums", headers=auth)
        self.assertEqual((json.loads(data)["albums"], json.loads(data)["folders"][0]["count"]), ([], 1))

    async def test_edit_keeps_chinese_in_legacy_mp3_tags(self):
        path = self.sample("mp3")
        data = path.read_bytes()
        size = sum((value & 127) << shift for value, shift in zip(data[6:10], (21, 14, 7, 0)))
        frames = b""
        for name, text in ((b"TIT2", "原歌曲"), (b"TPE1", "原歌手"), (b"TALB", "原专辑")):
            body = b"\x00" + text.encode("gb18030")
            frames += name + struct.pack(">I", len(body)) + b"\x00\x00" + body
        header = b"ID3\x03\x00\x00" + bytes((len(frames) >> shift) & 127 for shift in (21, 14, 7, 0))
        path.write_bytes(header + frames + data[10 + size:])
        info = await self.app.objects.put_object(self.scope, path.name, path.read_bytes(), content_type="audio/mpeg")
        original = await self.editor.info(self.scope, path.name)
        self.assertEqual(original["fields"]["artist"], "原歌手")
        result = await self.wait(await self.start(self.scope, path.name, {"etag": info.etag, "fields": {"title": "改后的歌曲"}}))
        self.assertEqual(result["state"], "done", result)
        latest = await self.editor.info(self.scope, path.name)
        self.assertEqual(latest["fields"]["title"], "改后的歌曲")
        self.assertEqual(latest["fields"]["artist"], "原歌手")
        self.assertEqual(latest["fields"]["album"], "原专辑")

    async def test_edit_keeps_chinese_in_legacy_flac_tags(self):
        path = self.sample("flac")
        data, position, blocks = path.read_bytes(), 4, []
        while True:
            kind = data[position]
            length = int.from_bytes(data[position + 1:position + 4], "big")
            body = data[position + 4:position + 4 + length]
            position += 4 + length
            if kind & 127 == 4:
                vendor_size = int.from_bytes(body[:4], "little")
                offset = 4 + vendor_size
                count = int.from_bytes(body[offset:offset + 4], "little")
                prefix, offset, entries = body[:offset], offset + 4, []
                for _ in range(count):
                    size = int.from_bytes(body[offset:offset + 4], "little")
                    item = body[offset + 4:offset + 4 + size]
                    if item.partition(b"=")[0].lower() == b"artist":
                        item = b"artist=" + "原歌手".encode("gb18030")
                    entries.append(item); offset += 4 + size
                body = prefix + struct.pack("<I", count) + b"".join(struct.pack("<I", len(item)) + item for item in entries)
            blocks.append(bytes([kind]) + len(body).to_bytes(3, "big") + body)
            if kind & 128:
                break
        path.write_bytes(b"fLaC" + b"".join(blocks) + data[position:])
        info = await self.app.objects.put_object(self.scope, path.name, path.read_bytes(), content_type="audio/flac")
        original = await self.editor.info(self.scope, path.name)
        self.assertEqual(original["fields"]["artist"], "原歌手")
        result = await self.wait(await self.start(self.scope, path.name, {"etag": info.etag, "fields": {"title": "中文歌名"}}))
        self.assertEqual(result["state"], "done", result)
        latest = await self.editor.info(self.scope, path.name)
        self.assertEqual((latest["fields"]["title"], latest["fields"]["artist"]), ("中文歌名", "原歌手"))


# ---- 音频的响应类型：存成 video/x-flac、通用二进制或非标准别名的音乐按扩展名返回标准音频 MIME 并内联播放 ----

class ServedTypeTests(unittest.TestCase):
    def test_audio_extensions_get_standard_types(self):
        self.assertEqual(served_type("歌/以父之名.flac", "video/x-flac"), "audio/flac")
        self.assertEqual(served_type("a.FLAC", "audio/x-flac"), "audio/flac")
        self.assertEqual(served_type("a.mp3", "application/octet-stream"), "audio/mpeg")
        self.assertEqual(served_type("a.m4a", None), "audio/mp4")
        self.assertEqual(served_type("a.mp3", "audio/mpeg; charset=binary"), "audio/mpeg")

    def test_other_files_keep_their_type(self):
        self.assertEqual(served_type("a.mp4", "video/mp4"), "video/mp4")
        self.assertEqual(served_type("notes.txt", "text/plain"), "text/plain")
        self.assertEqual(served_type("flac/readme", "application/octet-stream"), "application/octet-stream")


class AudioResponseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.client = Client(self.app)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def test_mislabeled_flac_is_served_as_audio_inline(self):
        data = b"fLaC" + b"\0" * 60
        asyncio.run(self.app.objects.put_object(Scope(self.alice.bucket_id), "音乐/以父之名.flac", data, len(data), "video/x-flac"))
        auth = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))
        status, headers, _ = asyncio.run(self.client.request("GET", "/api/user/v1/content?path=" + quote("音乐/以父之名.flac"),
                                                             headers={**auth, "range": "bytes=0-9"}))
        self.assertEqual(status, 206)
        self.assertEqual(headers["content-type"], "audio/flac")
        self.assertTrue(headers["content-disposition"].startswith("inline"))


# ---- 文件类型以内容为准：写入时看文件开头判断，文件名与上传方声明的类型不能推翻；S3 与复制保留声明的类型 ----

JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + bytes(64)
PNG = b"\x89PNG\r\n\x1a\n" + bytes(64)
MP4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2" + bytes(64)
M4A = b"\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00isomiso2" + bytes(64)


class SniffTests(unittest.TestCase):
    def test_signatures(self):
        cases = {JPEG: "exact:image/jpeg", PNG: "exact:image/png", MP4: "exact:video/mp4", M4A: "exact:audio/mp4",
                 b"%PDF-1.7\n": "exact:application/pdf", b"fLaC\x00\x00": "exact:audio/flac", b"ID3\x04": "exact:audio/mpeg",
                 b"\x1aE\xdf\xa3\x01\x00\x00\x00webm": "exact:video/webm", b"PK\x03\x04" + bytes(26): "zip:application/zip",
                 b"PK\x03\x04" + bytes(26) + b"[Content_Types].xml word/document.xml": "exact:application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                 "# 标题\n正文".encode(): "text:text/plain", b"<svg xmlns='http://www.w3.org/2000/svg'/>": "exact:image/svg+xml",
                 b"\x00\x01\x00\x00\x00\x12\x01\x00\x00\x04\x00\x20" + bytes(64): "exact:font/ttf", b"OTTO\x00\x0b" + bytes(64): "exact:font/otf",
                 b"wOFF" + bytes(64): "exact:font/woff", b"wOF2" + bytes(64): "exact:font/woff2",
                 b"PK\x03\x04" + bytes(26) + b"mimetypeapplication/epub+zip": "exact:application/epub+zip",
                 b"": "empty:", bytes(range(256)) * 4: "unknown:"}
        for head, expected in cases.items():
            with self.subTest(head=head[:12]):
                self.assertEqual(sniff(head), expected)

    def test_resolve_prefers_content(self):
        self.assertEqual(resolve("exact:image/png", "image/jpeg", "a.jpg"), "image/png", "扩展名说是 JPEG，内容是 PNG")
        self.assertEqual(resolve("text:text/plain", "image/jpeg", "a.jpg"), "text/plain")
        self.assertEqual(resolve("text:text/plain", "text/markdown", "a.md"), "text/markdown", "文本的具体种类保留声明")
        self.assertEqual(resolve("text:text/plain", "video/mp2t", "a.ts"), "text/plain", "TypeScript 源码不是 MPEG-TS")
        self.assertEqual(resolve("exact:video/mp4", "audio/mp4", "a.m4a"), "audio/mp4", "同一容器的音频保留声明")
        self.assertEqual(resolve("unknown:", "image/jpeg", "a.jpg"), "application/octet-stream", "声称是 JPEG 却认不出")
        self.assertEqual(resolve("unknown:", "application/x-sqlite3", "a.db"), "application/x-sqlite3")
        self.assertEqual(resolve("zip:application/zip", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "a.xlsx"),
                         "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        self.assertEqual(resolve(None, "image/jpeg", "a.jpg"), "image/jpeg", "旧数据没有记录时沿用原类型")

    def test_kinds_follow_specific_type_not_name(self):
        self.assertEqual(kind_of("a.jpg", "text/plain"), "text")
        self.assertEqual(kind_of("a.jpg", None), "image", "没有类型时才按扩展名")
        self.assertEqual(kind_of("a.jpg", "application/octet-stream"), "image")
        self.assertEqual(kind_of("song.flac", "video/x-flac"), "audio", "容器相同时音频扩展名仍算音频")
        self.assertEqual(kind_of("main.py", "text/plain"), "text")
        self.assertEqual(kind_of("book.epub", "application/epub+zip"), "document", "电子书归文档，不算压缩包")
        self.assertEqual(kind_of("a.rar", "application/vnd.rar"), "archive")
        self.assertEqual(kind_of("a.r00", "application/x-rar-compressed"), "archive")
        self.assertEqual(kind_of("a.ipynb", "application/x-ipynb+json"), "text")
        self.assertEqual(kind_of("a.jsonl", None), "text")
        self.assertEqual(kind_of("movie.srt", "application/x-subrip"), "text", "字幕是文本，可以直接查看")
        self.assertEqual(kind_of("feed.xml", "application/xml"), "text")
        self.assertEqual(kind_of("a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "document")
        self.assertEqual(kind_of("0018.png", "application/force-download"), "image", "下载站的强制下载类型不说明格式，按扩展名")
        self.assertEqual(kind_of("a.png", "binary/x-anything"), "image")


class StoredTypeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)

    async def asyncTearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    async def type_of(self, key):
        return self.app.objects.head_object(self.scope, key).content_type

    async def test_upload_and_multipart_use_content(self):
        objects = self.app.objects
        await objects.put_object(self.scope, "photo.jpg", PNG, len(PNG), "image/jpeg")
        self.assertEqual(await self.type_of("photo.jpg"), "image/png")
        await objects.put_object(self.scope, "notes.jpg", b"just text", 9, "image/jpeg")
        self.assertEqual(await self.type_of("notes.jpg"), "text/plain")
        upload = await objects.create_multipart(self.scope, "movie.bin", "application/octet-stream")
        part = await objects.upload_part(self.scope, upload, 1, MP4, len(MP4))
        await objects.complete_multipart(self.scope, upload, [(1, part.etag)])
        self.assertEqual(await self.type_of("movie.bin"), "video/mp4")
        # 改名不改类型。
        objects.move(self.scope, "photo.jpg", "photo.txt")
        self.assertEqual(await self.type_of("photo.txt"), "image/png")

    async def test_s3_declared_type_is_kept(self):
        await self.app.objects.put_object(self.scope, "s3.bin", b"plain text", 10, "image/x-test", declared_type=True)
        self.assertEqual(await self.type_of("s3.bin"), "image/x-test")


class ImageMistakenForVideoTests(unittest.IsolatedAsyncioTestCase):
    """部分图片被当成视频（列表显示为视频却无法播放）：识别规则与已保存文件的修正。"""
    asyncSetUp, asyncTearDown, type_of = StoredTypeTests.asyncSetUp, StoredTypeTests.asyncTearDown, StoredTypeTests.type_of

    def test_unknown_brand_heif_and_miaf_are_images(self):
        # 陌生品牌的 ISO-BMFF：meta 里的处理器是 pict 就是图片，不再一律当成 MP4 视频。
        heif = b"\x00\x00\x00\x14ftypabcd\x00\x00\x00\x00abcd" + b"\x00\x00\x00\x21meta\x00\x00\x00\x00\x00\x00\x00\x21hdlr\x00\x00\x00\x00\x00\x00\x00\x00pict" + bytes(32)
        self.assertEqual(sniff(heif), "exact:image/heif")
        miaf = b"\x00\x00\x00\x1cftypabcd\x00\x00\x00\x00abcdmiafMA1B" + bytes(32)
        self.assertEqual(sniff(miaf), "exact:image/heif")
        self.assertEqual(sniff(MP4), "exact:video/mp4", "普通 MP4 不受影响")

    def test_unknown_content_with_image_name_is_not_video(self):
        self.assertEqual(resolve("unknown:", "video/mp4", "photo.jpg"), "image/jpeg", "网站把图片标成视频：按文件名保存为图片")
        self.assertEqual(resolve("unknown:", "video/mp4", "clip.mp4"), "application/octet-stream", "声称视频又认不出时仍按通用二进制")

    async def test_maintenance_retypes_stored_images(self):
        objects, db = self.app.objects, self.app.metadata
        await objects.put_object(self.scope, "old/photo.jpg", JPEG, len(JPEG), "image/jpeg")
        await objects.put_object(self.scope, "old/movie.mp4", MP4, len(MP4), "video/mp4")
        await objects.put_object(self.scope, "old/real.jpg", MP4, len(MP4), "video/mp4")
        row = db.db.execute("SELECT blob_uuid FROM objects WHERE bucket_id=? AND key=?", (self.alice.bucket_id, "old/photo.jpg")).fetchone()
        with db.transaction() as tx:
            # 模拟内容识别上线前保存、来源把图片标成视频的文件：没有识别记录，类型是 video/mp4，还记过「无法生成封面」。
            tx.execute("UPDATE blobs SET sniffed=NULL WHERE uuid=?", (row["blob_uuid"],))
            tx.execute("UPDATE objects SET content_type='video/mp4' WHERE bucket_id=? AND key=?", (self.alice.bucket_id, "old/photo.jpg"))
            tx.execute("INSERT INTO thumbnails(blob_uuid, variant, mime, data, created_at) VALUES (?, 'none', '', x'', 0)", (row["blob_uuid"],))
        result = await self.app.maintenance.retyper.run_once()
        self.assertEqual((result["fixed"], result["done"]), (1, True))
        self.assertEqual(await self.type_of("old/photo.jpg"), "image/jpeg")
        self.assertEqual(await self.type_of("old/movie.mp4"), "video/mp4", "真正的视频不动")
        self.assertEqual(await self.type_of("old/real.jpg"), "video/mp4", "名字像图片、内容确实是 MP4 的保持视频")
        self.assertIsNone(db.db.execute("SELECT 1 FROM thumbnails WHERE blob_uuid=? AND variant='none'", (row["blob_uuid"],)).fetchone(),
                          "清掉无法生成封面的记录，让封面重新生成")
        self.assertEqual(await self.app.maintenance.retyper.run_once(), {"done": True}, "扫完一遍后不再重复读取")

    async def test_maintenance_retypes_images_saved_with_download_types(self):
        objects, db = self.app.objects, self.app.metadata
        await objects.put_object(self.scope, "dl/0018.png", PNG, len(PNG), "image/png")
        row = db.db.execute("SELECT blob_uuid FROM objects WHERE bucket_id=? AND key=?", (self.alice.bucket_id, "dl/0018.png")).fetchone()
        with db.transaction() as tx:
            tx.execute("UPDATE blobs SET sniffed=NULL WHERE uuid=?", (row["blob_uuid"],))
            tx.execute("UPDATE objects SET content_type='application/force-download' WHERE bucket_id=? AND key=?", (self.alice.bucket_id, "dl/0018.png"))
        result = await self.app.maintenance.retyper.run_once()
        self.assertEqual(result["fixed"], 1)
        self.assertEqual(await self.type_of("dl/0018.png"), "image/png")


# ---- 图片／视频显示尺寸：按内容记录，列表接口返回 dimensions；只写入仍是同一版本的文件；离线下载转封装时自动记录 ----

def sample(directory: str, *flags: str) -> bytes:
    path = Path(directory) / "sample.mp4"
    subprocess.run([FFMPEG, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=2",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", *flags, str(path)], check=True)
    return path.read_bytes()


class MediaSizeApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.auth = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def post(self, body):
        status, _, data = asyncio.run(self.client.request("POST", "/api/user/v1/media/size", json.dumps(body).encode(), self.auth))
        return status, json.loads(data)

    def listed(self):
        status, _, data = asyncio.run(self.client.request("GET", "/api/user/v1/list?prefix=" + quote("视频/"), headers=self.auth))
        return {item["key"]: item.get("dimensions") for item in json.loads(data)["objects"]}

    def test_size_is_recorded_per_content_and_version(self):
        info = asyncio.run(self.app.objects.put_object(self.scope, "视频/a.mp4", b"video-a", 7, "video/mp4"))
        asyncio.run(self.app.objects.put_object(self.scope, "视频/copy.mp4", b"video-a", 7, "video/mp4"))  # 同内容合并到同一 Blob
        self.assertEqual(self.listed(), {"视频/a.mp4": None, "视频/copy.mp4": None})
        self.assertEqual(self.post({"path": "视频/a.mp4", "etag": "stale", "width": 1920, "height": 1080}), (200, {"saved": False}))
        self.assertEqual(self.post({"path": "视频/a.mp4", "etag": info.etag, "width": 1080, "height": 1920}), (200, {"saved": True}))
        self.assertEqual(self.listed(), {"视频/a.mp4": {"width": 1080, "height": 1920}, "视频/copy.mp4": {"width": 1080, "height": 1920}})
        for bad in ({"width": 0, "height": 10}, {"width": "1920", "height": 1080}, {"width": 99999, "height": 1080}, {"width": True, "height": 1}):
            status, _ = self.post({"path": "视频/a.mp4", "etag": info.etag, **bad})
            self.assertEqual(status, 400, bad)


@unittest.skipUnless(FFMPEG, "需要 FFmpeg 生成视频样本")
class VideoSizeParseTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()

    async def asyncTearDown(self):
        self.temp.cleanup()

    async def test_reads_display_size_from_moov(self):
        data = sample(self.temp.name, "-movflags", "+faststart")
        self.assertEqual(video_size(data[:65536]), (320, 180))
        self.assertIsNone(video_size(b"not an mp4"))

    async def test_offline_conversion_records_size(self):
        app = create_app(self.temp.name + "/data", secure_cookies=False, run_scheduler=False)
        try:
            app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
            alice = app.accounts.create_user("alice@example.com", "alice password")
            app.offline.http = BytesHttp(sample(self.temp.name, "-movflags", "frag_keyframe+empty_moov+default_base_moof"))
            parsed = await app.offline.parse(alice.id, "https://example.com/video.mp4")
            task = app.offline.create(alice.id, [{"ticket": parsed["candidates"][0]["ticket"], "name": "video.mp4"}], "downloads/")[0]
            app.offline.start()
            async with asyncio.timeout(30):
                while app.offline._row(task["id"])["status"] not in ("completed", "failed"):
                    await asyncio.sleep(0.02)
            info = app.objects.head_object(Scope(alice.bucket_id), "downloads/video.mp4")
            self.assertEqual(app.objects.media_sizes([info.blob_uuid]), {info.blob_uuid: (320, 180)})
        finally:
            await app.offline.stop()
            app.metadata.close()


# ---- 书籍二进制解析与接入边界；只使用内存样本和替身，不创建或连接数据库 ----

IMAGE = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFz0AAAAASUVORK5CYII=")


def archive(files, compression=zipfile.ZIP_DEFLATED):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=compression) as stream:
        for name, data in files.items():
            stream.writestr(name, data)
    return output.getvalue()


def epub(manifest='<item id="cover" href="cover.png" properties="cover-image"/>', metadata="", extra=None):
    return archive({
        "META-INF/container.xml": '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
        "OPS/book.opf": f'<package><metadata>{metadata}</metadata><manifest>{manifest}</manifest></package>',
        "OPS/cover.png": IMAGE,
        **(extra or {}),
    })


def mobi(with_cover=True):
    record = bytearray(16 + 232)
    record[16:20] = b"MOBI"
    struct.pack_into(">I", record, 20, 232)
    struct.pack_into(">I", record, 108, 2)
    exth_record = struct.pack(">III", 201, 12, 0) if with_cover else b""
    record.extend(b"EXTH" + struct.pack(">II", 12 + len(exth_record), int(with_cover)) + exth_record)
    header = bytearray(78)
    header[60:68] = b"BOOKMOBI"
    struct.pack_into(">H", header, 76, 3)
    first = 78 + 24
    table = b"".join(struct.pack(">II", offset, 0) for offset in (first, first + len(record), first + len(record) + 8))
    return bytes(header) + table + record + b"texttext" + IMAGE


def rar(files):
    # 自建未压缩 RAR4，覆盖原生 libarchive 的目录／范围回调与目标图片读取。
    def header(kind, flags, body):
        value = struct.pack("<BHH", kind, flags, 7 + len(body)) + body
        return struct.pack("<H", zlib.crc32(value) & 0xFFFF) + value
    result = bytearray(b"Rar!\x1a\x07\x00" + header(0x73, 0, b"\0" * 6))
    for name, data in files.items():
        if isinstance(data, str):
            data = data.encode()
        encoded = name.encode()
        body = struct.pack("<IIBIIBBHI", len(data), len(data), 3, zlib.crc32(data), 0, 20, 0x30, len(encoded), 0o100644)
        result.extend(header(0x74, 0x8000, body + encoded) + data)
    result.extend(header(0x7B, 0, b""))
    return bytes(result)


class BookCoverTests(unittest.IsolatedAsyncioTestCase):
    async def cover(self, data, name="book.epub", mime=None):
        self.reads = []
        async def read(start, end):
            self.reads.append((start, end))
            return data[start:end]
        return await read_cover(read, len(data), name, mime)

    async def test_epub3_and_epub2_cover(self):
        self.assertEqual(await self.cover(epub()), IMAGE)
        self.assertEqual(await self.cover(epub('<item id="c" href="cover.png"/>', '<meta name="cover" content="c"/>')), IMAGE)

    async def test_epub_svg_wrapper_references_local_raster(self):
        data = epub('<item id="c" href="cover.svg" properties="cover-image"/>', extra={
            "OPS/cover.svg": '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="cover.png"/></svg>',
        })
        self.assertEqual(await self.cover(data), IMAGE)

    async def test_epub_does_not_read_unrelated_content(self):
        # 体积较大的正文使用存储压缩，防止 fixture 本身被压到读尾范围以内。
        output = io.BytesIO()
        output.write(epub())
        with zipfile.ZipFile(output, "a") as stream:
            stream.writestr("OPS/content.bin", b"body" * (2 * 1024 * 1024))
        self.assertEqual(await self.cover(output.getvalue()), IMAGE)
        self.assertLess(sum(end - start for start, end in self.reads), 150_000)
        self.assertTrue(all(end - start <= 256 * 1024 for start, end in self.reads))

    async def test_no_cover_is_distinct_from_invalid_book(self):
        self.assertIsNone(await self.cover(epub("")))
        with self.assertRaises(BookCoverError):
            await self.cover(b"not an ebook")

    async def test_mobi_azw_azw3_use_explicit_cover_record(self):
        for suffix in ("mobi", "azw", "azw3"):
            with self.subTest(suffix=suffix):
                self.assertEqual(await self.cover(mobi(), f"book.{suffix}"), IMAGE)
        self.assertIsNone(await self.cover(mobi(False), "book.mobi"))

    async def test_joint_mobi_uses_kf8_header_and_shared_image_records(self):
        def record(data):
            start, end = (struct.unpack_from(">I", data, 78 + i * 8)[0] for i in (0, 1))
            return bytearray(data[start:end])
        original, kf8 = record(mobi(False)), record(mobi())
        struct.pack_into(">I", original, 108, 4)
        original[-12:] = b"EXTH" + struct.pack(">IIIII", 24, 1, 121, 12, 3)
        struct.pack_into(">I", kf8, 108, 1)
        records = [original, b"text", b"BOUNDARY", kf8, IMAGE]
        header = bytearray(78)
        header[60:68] = b"BOOKMOBI"
        struct.pack_into(">H", header, 76, len(records))
        offset, table = 78 + 8 * len(records), bytearray()
        for data in records:
            table.extend(struct.pack(">II", offset, 0))
            offset += len(data)
        self.assertEqual(await self.cover(bytes(header + table) + b"".join(records), "joint.mobi"), IMAGE)

    async def test_fb2_streaming_base64_cover_and_utf16(self):
        text = ('<FictionBook xmlns:l="http://www.w3.org/1999/xlink"><description><title-info>'
                '<coverpage><image l:href="#cover"/></coverpage></title-info></description>'
                '<body><p>正文</p></body><binary id="cover">' + base64.b64encode(IMAGE).decode() + '</binary></FictionBook>')
        for encoding in ("utf-8", "utf-16"):
            with self.subTest(encoding=encoding):
                self.assertEqual(await self.cover(text.encode(encoding), "book.fb2"), IMAGE)

    async def test_cbz_natural_order_and_comicinfo_frontcover(self):
        files = {"10.png": b"wrong", "2.png": IMAGE, "__MACOSX/1.png": b"ignored"}
        self.assertEqual(await self.cover(archive(files), "comic.cbz"), IMAGE)
        files["ComicInfo.xml"] = '<ComicInfo><Pages><Page Image="1" Type="FrontCover"/></Pages></ComicInfo>'
        files["10.png"], files["2.png"] = IMAGE, b"wrong"
        self.assertEqual(await self.cover(archive(files), "comic.cbz"), IMAGE)

    @unittest.skipUnless(ctypes.util.find_library("archive"), "本机没有 libarchive")
    async def test_cbr_rar_reader_selects_marked_cover(self):
        data = rar({"2.png": b"wrong", "10.png": IMAGE,
                    "ComicInfo.xml": '<ComicInfo><Pages><Page Image="1" Type="FrontCover"/></Pages></ComicInfo>'})
        self.assertEqual(await self.cover(data, "comic.cbr"), IMAGE)

    async def test_dtd_external_resources_and_path_escape_are_rejected(self):
        for href in ("https://example.com/cover.png", "../../cover.png", "file:///cover.png"):
            with self.subTest(href=href), self.assertRaises(BookCoverError):
                await self.cover(epub(f'<item href="{href}" properties="cover-image"/>'))
        with self.assertRaises(BookCoverError):
            await self.cover(b'<!DOCTYPE FictionBook [<!ENTITY x "test">]><FictionBook>&x;</FictionBook>', "book.fb2")

    async def test_large_zip_member_is_rejected_before_inflating(self):
        data = epub(extra={"OPS/cover.png": b"x" * (20 * 1024 * 1024 + 1)})
        with self.assertRaisesRegex(BookCoverError, "上限"):
            await self.cover(data)

    async def test_pdf_txt_and_misleading_suffix_are_not_supported(self):
        for name, mime in (("report.pdf", "application/pdf"), ("notes.txt", "text/plain"), ("fake.epub", "image/png")):
            with self.subTest(name=name), self.assertRaises(BookCoverError):
                await self.cover(IMAGE, name, mime)

    async def test_cancel_reaps_parser_process(self):
        process = None
        create = asyncio.create_subprocess_exec
        async def spawn(*args, **kwargs):
            nonlocal process
            process = await create(*args, **kwargs)
            return process
        reading = asyncio.Event()
        async def read(*_):
            reading.set()
            await asyncio.Event().wait()
        with patch("tgdrive.media.book_covers.asyncio.create_subprocess_exec", spawn):
            task = asyncio.create_task(read_cover(read, 100, "book.epub"))
            await asyncio.wait_for(reading.wait(), 5)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertIsNotNone(process.returncode)

    async def test_manual_cover_rechecks_source_after_parse(self):
        info = SimpleNamespace(key="book.epub", content_type="application/epub+zip", size=100, etag="v1", metadata_id="m1", blob_uuid="blob", bucket_id=1)
        service = object.__new__(MediaService)
        service.objects = SimpleNamespace(head_object=Mock(return_value=info))
        scope = SimpleNamespace(private_access=False)
        with patch("tgdrive.media.service.book_covers.read_cover", AsyncMock(return_value=IMAGE)):
            data, mime = await service.embedded_cover(scope, info.key, "v1")
            self.assertEqual((data, mime), (IMAGE, "image/png"))
        other = SimpleNamespace(**{**vars(info), "metadata_id": "replacement"})
        service.objects.head_object.side_effect = [info, other]
        with patch("tgdrive.media.service.book_covers.read_cover", AsyncMock(return_value=IMAGE)):
            with self.assertRaisesRegex(ValueError, "变化"):
                await service.embedded_cover(scope, info.key, "v1")

    async def test_manual_read_stops_when_private_access_is_revoked(self):
        info = SimpleNamespace(key="book.epub", content_type="application/epub+zip", size=len(epub()), etag="v1", metadata_id="m1", blob_uuid="blob", bucket_id=1)
        service = object.__new__(MediaService)
        service.objects = SimpleNamespace(head_object=Mock(side_effect=[info, info, PermissionError("已锁定")]))
        with patch.object(FileAccess, "read", AsyncMock(return_value=epub()[:8])):
            with self.assertRaises(PermissionError):
                await service.embedded_cover(SimpleNamespace(private_access=True), info.key, "v1")
