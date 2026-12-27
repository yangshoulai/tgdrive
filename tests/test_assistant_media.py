"""文件助手的在线获取封面、歌词与字幕（docs/assistant-design.md §40）：候选冻结、优先级、已有数据的覆盖确认与执行。
第三方接口用替身，不连接真实网络。"""

import asyncio
import json
import tempfile
import time
import unittest
from pathlib import Path

from tgdrive.app import create_app
from tgdrive.assistant.actions import Progress, media_choices
from tgdrive.assistant.media_tools import best_index, last_time, propose_media_assets, read_media_text
from tgdrive.assistant.tools import TAINT_TOOLS, ToolContext, ToolError
from tgdrive.objects import Scope
from tgdrive.media.providers.base import Fetched
from tests.test_media_service import FakeHttp
from tests.test_assistant import AssistantCase, call
from tests.test_assistant_actions import ActionHelpers
from tests.test_media_tags import id3, mpeg_frames

LENGTH = ("TLEN", b"\x03269000")  # 4:29，与替身来源里的时长一致


def song(title="晴天", artist="周杰伦", lyrics="[00:01.00]故事的小黄花\n[00:03.00]从出生那年就飘着", *extra):
    frames = [("TIT2", title), ("TPE1", artist), *extra]
    return id3([(name, b"\x03" + value.encode()) for name, value in frames if value] + [LENGTH]
               + ([("USLT", b"\x03chi\x00" + lyrics.encode())] if lyrics else [])) + mpeg_frames(20)


PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64


class PriorityTests(unittest.TestCase):
    def test_lyrics_prefer_duration_then_synced_then_embedded(self):
        candidates = [
            {"provider": "embedded", "synced": True, "score": 0.9},
            {"provider": "lrclib", "synced": True, "score": 0.6, "duration": 200},
            {"provider": "netease", "synced": False, "score": 0.95, "duration": 250},
            {"provider": "qqmusic", "synced": True, "score": 0.7, "duration": 269.5},
        ]
        self.assertEqual(best_index("lyrics", candidates, 269), 3)
        # 没有时长一致的：能滚动的优先，同样能滚动时内置优先。
        self.assertEqual(best_index("lyrics", candidates[:3], 269), 0)
        self.assertEqual(best_index("lyrics", candidates[1:3], 269), 0)
        # 匹配分太低的在线结果不自动选择。
        self.assertIsNone(best_index("lyrics", [{"provider": "lrclib", "synced": True, "score": 0.2}], 269))

    def test_cover_prefers_embedded_and_subtitle_prefers_hash(self):
        covers = [{"provider": "itunes", "score": 0.95}, {"provider": "embedded", "score": 0.0}]
        self.assertEqual(best_index("cover", covers, None), 1)
        subtitles = [{"provider": "assrt", "score": 0.9}, {"provider": "opensubtitles", "score": 0.5, "hash_match": True}]
        self.assertEqual(best_index("subtitle", subtitles, None), 1)

    def test_last_time_and_choices(self):
        self.assertEqual(last_time("[00:01.00]a\n[03:05.50]b"), 185.5)
        self.assertIsNone(last_time("没有时间标签"))
        payload = {"items": [{"candidates": [{}, {}], "best": 1, "choice": None}, {"candidates": [{}], "best": 0, "choice": 0}]}
        self.assertEqual(media_choices(payload, None), [None, 0])
        self.assertEqual(media_choices({**payload, "auto": True}, None), [1, 0])
        self.assertEqual(media_choices(payload, {"choices": {"0": 0, "1": None}}), [0, None])
        for bad in ({"0": 2}, {"0": True}, {"1": "0"}):
            with self.assertRaises(ValueError):
                media_choices(payload, {"choices": bad})


class MediaToolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.http = FakeHttp()
        self.app.media.http = self.http
        self.app.media.resources = None  # 没有 FFmpeg：封面直接使用来源的小图与原图
        self.http.add("https://lrclib.net/api/search", (200, [
            {"id": 7, "trackName": "晴天", "artistName": "周杰伦", "duration": 269.0,
             "syncedLyrics": "[00:29.00]故事的小黄花\n[00:32.00]从出生那年就飘着", "plainLyrics": "故事的小黄花"}]))
        self.http.add("https://itunes.apple.com/search", (200, {"results": [
            {"trackName": "晴天", "artistName": "周杰伦", "collectionName": "叶惠美",
             "artworkUrl100": "https://is1.mzstatic.com/image/thumb/a/100x100bb.jpg", "trackTimeMillis": 269000}]}))
        self.http.add("https://is1.mzstatic.com/image/thumb/a/240x240bb.jpg", (200, PNG))
        self.http.add("https://is1.mzstatic.com/image/thumb/a/1200x1200bb.jpg", (200, PNG + b"\x00" * 32))
        self.proposed: list[dict] = []

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def wait(self, coroutine):
        return asyncio.run(coroutine)

    def put(self, key, data, content_type="audio/mpeg"):
        return self.wait(self.app.objects.put_object(self.scope, key, data, len(data), content_type))

    def context(self):
        async def propose(kind, payload, count):
            self.proposed.append(payload)
            return {"action_id": f"a_{len(self.proposed)}", "expires_at": time.time() + 3600}
        return ToolContext(self.alice.id, self.alice.bucket_id, "", self.app.objects, None, "files", "", {}, {},
                           limits={"action_items": 1000}, propose=propose, media=self.app.media)

    def run_tool(self, args):
        return self.wait(propose_media_assets(self.context(), args))

    def execute(self, payload, confirm=None):
        progress = Progress(total=len(payload["items"]))
        self.wait(self.app.assistant.executor.execute(user_id=self.alice.id, bucket_id=self.alice.bucket_id, payload=payload,
                                                      progress=progress, confirm=confirm))
        return progress

    def test_embedded_synced_lyrics_are_kept_and_cover_saved_without_ffmpeg(self):
        self.put("音乐/晴天.mp3", song())
        output = self.run_tool({"paths": ["/音乐/"], "want": ["cover", "lyrics"]})
        payload = self.proposed[-1]
        self.assertEqual([item["want"] for item in payload["items"]], ["cover"])
        self.assertTrue(any("播放器会直接使用" in entry["reason"] for entry in payload["skipped"]))
        cover = payload["items"][0]
        self.assertIsNone(cover["exists"])
        self.assertEqual(cover["candidates"][cover["choice"]]["provider"], "itunes")
        # 来源引用只在服务端：不在条目、样例或模型结果里。
        self.assertNotIn("ref", cover["candidates"][0])
        self.assertIn("_refs", payload)
        self.assertNotIn("mzstatic", str(output.result))
        progress = self.execute(payload)
        self.assertEqual((progress.ok, progress.failed), (1, 0), progress.failures)
        info = self.app.objects.head_object(self.scope, "音乐/晴天.mp3")
        variants = set(self.app.objects.file_thumbnail_versions([info])[(info.bucket_id, info.key)])
        self.assertTrue({"thumb", "grid", "poster"} <= variants)

    def test_existing_lyrics_need_choice_unless_auto(self):
        self.put("音乐/晴天.mp3", id3([("TIT2", b"\x03\xe6\x99\xb4\xe5\xa4\xa9"), LENGTH]) + mpeg_frames(20))
        self.put("音乐/晴天.lrc", b"[00:01.00]sidecar", "text/plain")
        self.wait(self.app.media._write_asset(self.scope, "音乐/晴天.mp3", "lyrics", "test", Fetched(text="[00:01.00]old", format="lrc")))
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["lyrics"]})
        payload = self.proposed[-1]
        item = payload["items"][0]
        self.assertEqual((item["exists"], item["choice"], item["target"]), ("已有歌词元数据", None, "歌词元数据"))
        progress = self.execute(payload)
        self.assertEqual((progress.ok, progress.skipped), (0, 1))
        self.assertEqual(progress.failures[0]["reason"], "保留现有")
        progress = self.execute(payload, {"choices": {"0": item["best"]}})
        self.assertEqual(progress.ok, 1, progress.failures)
        info = self.app.objects.head_object(self.scope, "音乐/晴天.mp3")
        asset = self.app.objects.file_metadata.assets(info.metadata_id, "lyrics")[0]
        self.assertIn("故事的小黄花", self.wait(self.app.objects.file_metadata.read_asset(self.scope, info.key, asset["id"]))[0].decode())
        _, stream = self.wait(self.app.objects.get_object(self.scope, "音乐/晴天.lrc"))
        self.assertEqual(b"".join(self.wait(self._collect(stream))), b"[00:01.00]sidecar")
        # 完全访问：直接覆盖。
        self.put("音乐/晴天.lrc", b"[00:01.00]old", "text/plain")
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["lyrics"]})
        self.assertEqual(self.execute({**self.proposed[-1], "auto": True}).ok, 1)

    async def _collect(self, stream):
        return [chunk async for chunk in stream]

    def test_force_online_replaces_embedded_and_changed_files_are_skipped(self):
        self.put("音乐/晴天.mp3", song())
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["lyrics"], "force_online": True})
        payload = self.proposed[-1]
        item = payload["items"][0]
        self.assertEqual(item["exists"], "文件内置能滚动的歌词")
        self.assertEqual([candidate["provider"] for candidate in item["candidates"]], ["lrclib"])
        self.assertEqual(item["choice"], 0)
        self.put("音乐/晴天.mp3", song(title="晴天（新版）"))
        progress = self.execute(payload)
        self.assertEqual((progress.ok, progress.skipped), (0, 1))
        self.assertEqual(progress.failures[0]["reason"], "源文件已被修改")

    # ---------- 信息 ----------

    def lrclib(self, *items):
        self.http.add("https://lrclib.net/api/search", (200, [
            {"id": index, "trackName": title, "artistName": artist, "albumName": album, "duration": duration, "syncedLyrics": lyrics, "plainLyrics": "x"}
            for index, (title, artist, album, duration, lyrics) in enumerate(items, 1)]))

    def itunes(self, *items):
        self.http.add("https://itunes.apple.com/search", (200, {"results": [
            {"artworkUrl100": "https://is1.mzstatic.com/image/thumb/a/100x100bb.jpg", "trackTimeMillis": 269000, **item} for item in items]}))

    def fields(self, key):
        info = self.app.objects.head_object(self.scope, key)
        store = self.app.objects.file_metadata
        return store.fields(store.row(info.metadata_id)), json.loads(store.row(info.metadata_id)["overrides"])

    def test_info_fills_missing_fields_from_several_sources_with_lyrics(self):
        self.put("音乐/晴天.mp3", song(lyrics=""))
        self.lrclib(("晴天", "周杰伦", "叶惠美", 269, "[00:29.00]故事的小黄花"))
        self.itunes({"trackName": "晴天", "artistName": "周杰倫", "collectionName": "叶惠美", "releaseDate": "2003-07-31", "primaryGenreName": "国语流行", "trackNumber": 3})
        output = self.run_tool({"paths": ["/音乐/晴天.mp3"]})
        payload = self.proposed[-1]
        self.assertEqual([item["want"] for item in payload["items"]], ["info", "cover", "lyrics"])
        info = payload["items"][0]
        best = info["candidates"][info["choice"]]
        # 已有的歌名与歌手不动，其余字段由两个来源拼齐。
        self.assertEqual({item["field"]: item["to"] for item in best["changes"]}, {"album": "叶惠美", "year": "2003", "genre": "国语流行", "track": "3"})
        self.assertIn("专辑「叶惠美」", output.result["samples"][0])
        progress = self.execute(payload)
        # 信息与歌词共用一个元数据版本，同一次操作里都要保存成功。
        self.assertEqual((progress.ok, progress.failed, progress.skipped), (3, 0, 0), progress.failures)
        fields, overrides = self.fields("音乐/晴天.mp3")
        self.assertEqual((fields["title"], fields["artist"], fields["album"], fields["track"]), ("晴天", "周杰伦", "叶惠美", "3"))
        self.assertNotIn("artist", overrides)
        self.assertEqual(self.app.objects.head_object(self.scope, "音乐/晴天.mp3").etag, info["etag"], "原文件不变")
        # 补齐后再次查找没有可补的内容。
        with self.assertRaisesRegex(ToolError, "已完整"):
            self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["info"]})

    def test_info_replaces_only_named_fields_and_accepts_given_values(self):
        self.put("音乐/晴天.mp3", song("晴天", "周杰伦", "", ("TALB", "未知专辑"), ("TCON", "Other")))
        self.lrclib(("晴天", "周杰伦", "叶惠美", 269, "[00:29.00]a"))
        self.itunes({"trackName": "晴天", "artistName": "周杰伦", "collectionName": "叶惠美", "primaryGenreName": "流行"})
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["info"], "replace_fields": ["album"]})
        item = self.proposed[-1]["items"][0]
        self.assertEqual([(change["field"], change["from"], change["to"]) for change in item["candidates"][item["best"]]["changes"]],
                         [("album", "未知专辑", "叶惠美")])
        self.assertIn("替换现有的专辑", item["note"])
        calls = len(self.http.calls)
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "fields": {"genre": "", "composer": "周杰伦"}})
        self.assertEqual(len(self.http.calls), calls, "指定内容不联网")
        stale = self.proposed[-2]
        self.assertEqual(self.execute(self.proposed[-1]).ok, 1)
        fields, _ = self.fields("音乐/晴天.mp3")
        self.assertEqual((fields["genre"], fields["composer"], fields["album"]), ("", "周杰伦", "未知专辑"))
        progress = self.execute(stale)
        self.assertEqual((progress.ok, progress.failures[0]["reason"]), (0, "元数据已修改，请重新获取候选"))
        with self.assertRaisesRegex(ToolError, "音频没有这些字段：director"):
            self.run_tool({"paths": ["/音乐/晴天.mp3"], "fields": {"director": "x"}})
        with self.assertRaisesRegex(ToolError, "只能包含"):
            self.run_tool({"paths": ["/音乐/晴天.mp3"], "fields": {"lyrics": "x"}})

    def test_info_from_other_artists_is_listed_but_not_recommended(self):
        self.put("音乐/晴天.mp3", song(lyrics=""))
        self.lrclib(("晴天", "别的歌手", "翻唱集", 269, "[00:29.00]别的词"))
        self.itunes()
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["info", "lyrics"]})
        for item in self.proposed[-1]["items"]:
            self.assertEqual((item["best"], item["choice"], item["candidates"][0]["note"]), (None, None, "歌手与文件不一致"), item["want"])
        # 不知道歌手时，只有时长一致的才自动采用。
        self.put("音乐/晴天.mp3", song(artist="", lyrics=""))
        self.lrclib(("晴天", "周杰伦", "叶惠美", 200, "[00:29.00]a"))
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["info"]})
        self.assertIsNone(self.proposed[-1]["items"][0]["best"])
        self.app.media._results.clear()
        self.lrclib(("晴天", "周杰伦", "叶惠美", 268, "[00:29.00]a"))
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["info"]})
        self.assertEqual(self.proposed[-1]["items"][0]["best"], 0)

    def test_info_follows_agreement_between_sources(self):
        """同一首歌有原专辑、合辑与填反歌名歌手的条目：取多个来源一致的专辑，封面随之选同一张专辑。"""
        self.put("音乐/周杰伦 - 晴天.mp3", song("", "", ""))
        self.lrclib(("周杰伦", "晴天", "叶惠美", 269, "[00:29.00]a"), ("晴天", "周杰伦", "单曲合集", 269, "[00:29.00]a"),
                    ("晴天", "周杰伦", "叶惠美", 270, "[00:29.00]a"))
        self.itunes({"trackName": "晴天", "artistName": "周杰倫", "collectionName": "精选", "releaseDate": "2010-01-01"},
                    {"trackName": "晴天", "artistName": "周杰倫", "collectionName": "葉惠美 (Remastered)", "releaseDate": "2003-07-31", "primaryGenreName": "流行"})
        self.run_tool({"paths": ["/音乐/周杰伦 - 晴天.mp3"], "want": ["cover", "info"]})
        info, cover = self.proposed[-1]["items"]
        changes = {change["field"]: change["to"] for change in info["candidates"][info["best"]]["changes"]}
        self.assertEqual((changes["title"], changes["year"], changes["genre"]), ("晴天", "2003", "流行"))
        self.assertIn("惠美", changes["album"])
        self.assertIn("葉惠美", cover["candidates"][cover["best"]]["subtitle"])

    def test_artist_first_file_names_match(self):
        self.put("音乐/周杰伦 - 晴天.mp3", song("", "", ""))
        self.lrclib(("晴天", "周杰伦", "叶惠美", 269, "[00:29.00]a"))
        self.itunes()
        self.run_tool({"paths": ["/音乐/周杰伦 - 晴天.mp3"], "want": ["info"]})
        item = self.proposed[-1]["items"][0]
        self.assertEqual({change["field"]: change["to"] for change in item["candidates"][item["best"]]["changes"]},
                         {"title": "晴天", "artist": "周杰伦", "album": "叶惠美"})

    def test_lyrics_follow_song_length_and_skip_overrunning_text(self):
        self.put("音乐/晴天.mp3", song(lyrics=""))
        self.lrclib(("晴天", "周杰伦", "现场", 330, "[00:29.00]现场版"),
                    ("晴天", "周杰伦", "叶惠美", 269, "[00:29.00]错的\n[06:00.00]超出歌曲"),
                    ("晴天", "周杰伦", "叶惠美", 270, "[00:29.00]对的\n[04:20.00]结束"))
        self.run_tool({"paths": ["/音乐/晴天.mp3"], "want": ["lyrics"]})
        item = self.proposed[-1]["items"][0]
        best = item["candidates"][item["best"]]
        self.assertEqual((best["duration"], best["preview"]), (270, "对的\n结束"))
        self.assertEqual(sum("超出歌曲时长" in candidate["note"] for candidate in item["candidates"]), 1)

    # ---------- 读取正文 ----------

    def read(self, **args):
        return self.wait(read_media_text(self.context(), args)).result

    def test_reads_embedded_saved_and_online_lyrics(self):
        self.put("音乐/晴天.mp3", song())
        self.assertIn("read_media_text", TAINT_TOOLS)
        result = self.read(path="/音乐/晴天.mp3")
        self.assertEqual((result["source"], result["content"], result["synced"]), ("文件内置歌词", "故事的小黄花\n从出生那年就飘着", True))
        self.assertIn("[00:01.00]故事的小黄花", self.read(path="/音乐/晴天.mp3", timestamps=True)["content"])
        self.assertEqual(len(self.http.calls), 0, "默认不联网")
        online = self.read(path="/音乐/晴天.mp3", online=True)
        self.assertEqual((online["source"], online["matched"]["duration"], online["matched"]["same_duration"], online["saved"]), ("在线：LRCLIB", 269.0, True, False))
        self.wait(self.app.media._write_asset(self.scope, "音乐/晴天.mp3", "lyrics", "test", Fetched(text="[00:01.00]保存的", format="lrc")))
        self.assertEqual(self.read(path="/音乐/晴天.mp3")["content"], "保存的")
        self.put("音乐/无词.mp3", song("无词", "某人", ""))
        self.assertFalse(self.read(path="/音乐/无词.mp3")["found"])

    def test_reads_subtitle_tracks_in_pages(self):
        self.put("视频/a.mp4", b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64, "video/mp4")
        self.assertFalse(self.read(path="/视频/a.mp4")["found"])
        for language, line in (("en", "Hello"), ("zh-CN", "1984")):
            self.wait(self.app.media._write_asset(self.scope, "视频/a.mp4", "subtitle", "test", Fetched(
                text=f"1\n00:00:01,000 --> 00:00:02,000\n<i>{line}</i>\n第二行\n", format="srt"), language=language))
        result = self.read(path="/视频/a.mp4", track="zh")
        self.assertEqual((result["content"], len(result["tracks"])), ("1984\n第二行", 2))
        self.assertEqual(self.read(path="/视频/a.mp4", track="zh", offset=5)["content"], "第二行")
        with self.assertRaisesRegex(ToolError, "没有这条字幕轨"):
            self.read(path="/视频/a.mp4", track="ja")
        self.put("文档/a.txt", b"hello", "text/plain")
        with self.assertRaises(ToolError):
            self.read(path="/文档/a.txt")

    def test_video_info_uses_original_title_and_details(self):
        self.put("视频/Inception.2010.1080p.mp4", b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64, "video/mp4")
        self.app.media.configure({"providers": {"tmdb": {"enabled": True, "config": {"token": "0" * 32}}, "douban": {"enabled": False}}})
        self.http.add("https://api.themoviedb.org/3/search/tv", (200, {"results": []}))
        self.http.add("https://api.themoviedb.org/3/search/movie", (200, {"results": [
            {"id": 27205, "title": "盗梦空间", "original_title": "Inception", "release_date": "2010-07-15", "overview": "潜入梦境。", "poster_path": "/p.jpg"}]}))
        self.http.add("https://api.themoviedb.org/3/movie/27205", (200, {"genres": [{"name": "动作"}, {"name": "科幻"}], "credits": {
            "cast": [{"name": "莱昂纳多"}, {"name": "渡边谦"}], "crew": [{"name": "诺兰", "job": "Director"}, {"name": "某人", "job": "Editor"}]}}))
        self.run_tool({"paths": ["/视频/Inception.2010.1080p.mp4"], "want": ["info", "cover"]})
        info, cover = self.proposed[-1]["items"]
        self.assertEqual({change["field"]: change["to"] for change in info["candidates"][info["best"]]["changes"]},
                         {"title": "盗梦空间", "director": "诺兰", "actors": "莱昂纳多 / 渡边谦", "year": "2010", "genre": "动作 / 科幻", "description": "潜入梦境。"})
        self.assertEqual(cover["best"], 0, "中文片名的结果按原名匹配")

    def test_rejects_non_media_and_too_many_files(self):
        self.put("文档/a.txt", b"hello", "text/plain")
        with self.assertRaises(ToolError):
            self.run_tool({"paths": ["/文档/a.txt"]})
        for index in range(11):
            self.put(f"专辑/{index:02d}.mp3", mpeg_frames(5))
        with self.assertRaisesRegex(ToolError, "最多处理 10 个"):
            self.run_tool({"paths": ["/专辑/"]})
        with self.assertRaisesRegex(ToolError, "单个文件"):
            self.run_tool({"paths": ["/专辑/00.mp3", "/专辑/01.mp3"], "title": "x"})


class MediaActionFlowTests(ActionHelpers, AssistantCase):
    """经对话生成操作、卡片读取候选图片与全文、带选择确认。"""

    def test_card_reads_candidates_and_confirms_choices(self):
        async def run():
            await self.setup_assistant()
            http = FakeHttp()
            self.app.media.http = http
            http.add("https://lrclib.net/api/search", (200, [
                {"id": 7, "trackName": "晴天", "artistName": "周杰伦", "duration": 269.0,
                 "syncedLyrics": "[00:29.00]故事的小黄花", "plainLyrics": "故事的小黄花"}]))
            data = id3([("TIT2", b"\x03\xe6\x99\xb4\xe5\xa4\xa9"), LENGTH]) + mpeg_frames(20)
            await self.app.objects.put_object(Scope(self.alice.bucket_id), "音乐/晴天.mp3", data, len(data), "audio/mpeg")
            await self.app.objects.put_object(Scope(self.alice.bucket_id), "音乐/晴天.lrc", b"[00:01.00]old", 13, "text/plain")
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user, "音乐/")
            action_id, tool = await self.propose(user, conversation, call("propose_media_assets", paths=["/音乐/晴天.mp3"], want=["lyrics"]))
            self.assertNotIn("_refs", json.dumps(tool["result"], ensure_ascii=False))
            _, detail = await self.req("GET", f"/api/user/v1/assistant/actions/{action_id}", headers=user)
            self.assertNotIn("_refs", detail["payload"])
            self.assertEqual(detail["payload"]["samples"][0]["choice"], 0, "同目录文件不再视为已有歌词元数据")
            status, _, text = await self.client.request("GET", f"/api/user/v1/assistant/actions/{action_id}/media/0/0", b"", user)
            self.assertEqual(status, 200)
            self.assertIn("故事的小黄花", text.decode())
            status, _, _ = await self.client.request("GET", f"/api/user/v1/assistant/actions/{action_id}/media/0/9", b"", user)
            self.assertEqual(status, 404)
            status, _ = await self.confirm(user, action_id, {"choices": {"0": 5}}, wait=False)
            self.assertEqual(status, 400)
            status, done = await self.confirm(user, action_id, {"choices": {"0": 0}})
            self.assertEqual((status, done["status"], done["result"]["ok"]), (200, "done", 1))
            scope = Scope(self.alice.bucket_id)
            info = self.app.objects.head_object(scope, "音乐/晴天.mp3")
            asset = self.app.objects.file_metadata.assets(info.metadata_id, "lyrics")[0]
            self.assertIn("故事的小黄花", (await self.app.objects.file_metadata.read_asset(scope, info.key, asset["id"]))[0].decode())
        self.run_async(run())


if __name__ == "__main__":
    unittest.main()
