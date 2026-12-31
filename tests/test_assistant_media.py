import asyncio
import json
import tempfile
import time
import unittest
from pathlib import Path

from tests.assistant_support import ActionHelpers, AssistantCase, answer, call, upload
from tests.support import FakeHttp, id3, mpeg_frames
from tgdrive.app import create_app
from tgdrive.assistant import prompts, providers
from tgdrive.assistant.actions import Progress, media_choices
from tgdrive.assistant.media_tools import best_index, last_time, propose_media_assets, read_media_text
from tgdrive.assistant.providers import ProviderError, Reply
from tgdrive.assistant.subtitles import parse_cues, parse_reply, render
from tgdrive.assistant.tools import TAINT_TOOLS, ToolContext, ToolError
from tgdrive.media.providers.base import Fetched
from tgdrive.objects import Scope

# ---- 文件助手的在线获取封面、歌词与字幕（docs/assistant-design.md §40）：候选冻结、优先级、已有数据的覆盖确认与执行 ----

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


# ---- 文件助手识图与聊天框附件（docs/assistant-design.md §22） ----

JPEG = b"\xff\xd8\xff\xe0" + b"poster-jpeg" * 20
ORIGINAL_PNG = b"\x89PNG\r\n\x1a\n" + b"original-png" * 20
SHOT = "截图 1.png"


class VisionTests(AssistantCase):
    async def prepare(self, *, can_see: bool):
        admin, _, model = await self.setup_assistant()
        if can_see:
            status, model = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"vision": "yes"}, admin)
            self.assertEqual(status, 200, model)
            self.assertTrue(model["capabilities"]["vision"])
        user = await self.client.login("user", "alice@example.com", "alice password")
        await self.put("相册/cat.jpg", b"large original that is not used" * 10)
        await self.app.objects.set_thumbnail(Scope(self.alice.bucket_id), "相册/cat.jpg", JPEG, "poster")
        await self.put("相册/notes.txt", b"hello")
        await self.put("文档/readme.txt", b"doc")
        self.shot = await upload(self, user, SHOT, ORIGINAL_PNG, "image/png")
        return admin, user, model

    @staticmethod
    def user_messages(call_record):
        return [m for m in call_record["messages"] if m["role"] == "user" and not m["content"].startswith("<context>")]

    def test_mentions_and_attachments_reach_vision_model_in_current_run_only(self):
        async def scenario():
            _, user, _ = await self.prepare(can_see=True)
            conversation = await self.start_conversation(user)
            self.model.replies = [answer("一只猫和一张截图。"), answer("好的。")]
            status, data = await self.send(user, conversation, "描述一下 @/相册/cat.jpg 和附件", scope="path", scope_path="/相册/",
                                           mentions=["/相册/cat.jpg", "/相册/notes.txt"], attachments=[self.shot["id"]])
            self.assertEqual(status, 201, data)
            first = self.user_messages(self.model.calls[0])[-1]
            self.assertEqual([(image["path"], image["mime"]) for image in first["images"]],
                             [("/相册/cat.jpg", "image/jpeg"), ("附件:" + SHOT, "image/png")])
            self.assertEqual(first["images"][0]["data"], JPEG, "优先发送预览图")
            self.assertEqual(first["images"][1]["data"], ORIGINAL_PNG, "没有预览图时发送受支持格式的小原图")
            self.assertIn("[附件]", first["content"])
            self.assertIn("附件:" + SHOT, first["content"])
            self.assertNotIn(".tgdrive", json.dumps(self.model.calls[0]["messages"], ensure_ascii=False, default=str), "模型看不到存放位置")
            self.assertIn("view_image", self.model.calls[0]["tools"])
            # 附件在作用域外也允许；留痕只保存路径，不保存图片字节。
            stored = [m for m in await self.messages(user, conversation) if m["role"] == "user"][0]
            self.assertEqual([(item["id"], item["name"], item["image"]) for item in stored["attachments"]], [(self.shot["id"], SHOT, True)])
            self.assertNotIn("images", stored)
            await self.send(user, conversation, "谢谢")
            earlier, latest = self.user_messages(self.model.calls[-1])[-2:]
            self.assertNotIn("images", earlier, "更早轮次的图片不再发送")
            self.assertIn("是之前消息里的图片", earlier["content"])
            self.assertNotIn("images", latest)
        self.run_async(scenario())

    def test_model_without_vision_gets_note_and_no_tool(self):
        async def scenario():
            _, user, _ = await self.prepare(can_see=False)
            conversation = await self.start_conversation(user)
            self.model.replies = [answer("我看不到图片。")]
            status, _ = await self.send(user, conversation, "这是什么", mentions=["/相册/cat.jpg"])
            self.assertEqual(status, 201)
            message = self.user_messages(self.model.calls[0])[-1]
            self.assertNotIn("images", message)
            self.assertIn("当前模型不能识图", message["content"])
            self.assertNotIn("view_image", self.model.calls[0]["tools"])
        self.run_async(scenario())

    def test_view_image_and_read_only_attachment_allowlist(self):
        async def scenario():
            _, user, _ = await self.prepare(can_see=True)
            conversation = await self.start_conversation(user)
            self.model.replies = [call("view_image", path="附件:" + SHOT), call("propose_move", sources=["附件:" + SHOT], target="/文档/"),
                                  answer("看过了。")]
            status, data = await self.send(user, conversation, "看看附件", scope="path", scope_path="/文档/", attachments=[self.shot["id"]])
            self.assertEqual(status, 201, data)
            tool = [m for m in self.model.calls[1]["messages"] if m["role"] == "tool"][-1]
            self.assertEqual([(image["path"], image["mime"]) for image in tool["images"]], [("附件:" + SHOT, "image/png")])
            messages = await self.messages(user, conversation)
            viewed, moved = [m for m in messages if m["role"] == "tool"]
            self.assertEqual(viewed["status"], "ok")
            self.assertEqual(viewed["result"]["path"], "附件:" + SHOT)
            self.assertNotIn("images", viewed, "图片引用只留在服务端")
            self.assertEqual(moved["status"], "error", "写入工具不能处理附件")
            self.assertIn("propose_save_attachment", moved["result"]["error"])
            self.assertEqual(self.service._conversation_taint(conversation), "查看过图片内容")
        self.run_async(scenario())

    def test_attachment_validation(self):
        async def scenario():
            _, user, _ = await self.prepare(can_see=True)
            conversation = await self.start_conversation(user)
            for attachments, reason in ((["/相册/cat.jpg"], "不存在"), (["0" * 32], "不存在"),
                                        ([self.shot["id"]] * 11, "最多 10 个"), ("abc", "最多 10 个")):
                status, data = await self.send(user, conversation, "看看", attachments=attachments)
                self.assertEqual(status, 400, attachments)
                self.assertIn(reason, json.dumps(data, ensure_ascii=False))
        self.run_async(scenario())

    def test_vision_override_survives_catalog_refresh(self):
        async def scenario():
            admin, _, model = await self.prepare(can_see=True)
            self.assertIn("vision", self.service.channels.model(model["id"])["manual_fields"])
            self.service.catalog.refresh_models()
            self.assertTrue(self.service.channels.model(model["id"])["capabilities"]["vision"])
            status, model = await self.req("POST", f"/api/admin/v1/assistant/models/{model['id']}/update", {"vision": "auto"}, admin)
            self.assertEqual(status, 200, model)
            self.assertNotIn("vision", model["manual_fields"])
            self.assertFalse(self.service.channels.vision(model), "目录没有声明时按不支持处理")
        self.run_async(scenario())

    def test_estimate_does_not_count_base64(self):
        estimate = self.service._estimate([{"role": "user", "content": "看图",
                                            "images": [{"mime": "image/png", "data": b"x" * 2_000_000, "path": "/a.png"}]}])
        self.assertLess(estimate, 2000)

    def test_attachment_names_resolve_for_read_tools_only(self):
        key = ".tgdrive/assistant/" + "a" * 32 + "/" + SHOT
        context = ToolContext(1, self.alice.bucket_id, "文档/", self.app.objects, None, "files", "", {}, {},
                              attachments={SHOT: key}, read_only=True)
        self.assertEqual(context.resolve("附件:" + SHOT), key)
        self.assertEqual(context.scope_for(key).prefix, "")
        self.assertEqual(context.display(key), "附件:" + SHOT)
        for value in ("附件:other.png", "/.tgdrive/assistant/" + "a" * 32 + "/" + SHOT):
            with self.assertRaises(ToolError):
                context.resolve(value)
        writer = ToolContext(1, self.alice.bucket_id, "文档/", self.app.objects, None, "files", "", {}, {}, attachments={SHOT: key})
        with self.assertRaises(ToolError):
            writer.resolve("附件:" + SHOT)
        self.assertEqual(writer.scope_for(key).prefix, "文档/")

    def test_image_limit_is_learned_and_the_run_continues(self):
        """模型服务限制一次能看的图片数时减到它接受的张数再发，不让整轮失败；同一模型之后直接按上限发送。"""
        async def scenario():
            _, user, model = await self.prepare(can_see=True)
            conversation = await self.start_conversation(user)
            real, limit = self.service.chat, 1

            async def limited(endpoint, name, system, messages, tools, **options):
                if sum(len(m.get("images") or []) for m in messages) > limit:
                    raise ProviderError("Too many images: max 1 per request", status=400, code="image_limit", images=1)
                if system == prompts.DESCRIBE_SYSTEM:
                    described.append(messages[0]["images"][0]["path"])
                    return answer(f"1. 描述{len(described)}：金额 1,899")
                return await real(endpoint, name, system, messages, tools, **options)

            described = []
            self.service.chat = limited
            shots = iter(range(1, 9))
            self.model.replies = [answer("看到两张。"), answer("两张都看过。")]
            for turn in range(2):
                pair = [(await upload(self, user, f"第 {turn}{n} 张.png", ORIGINAL_PNG + bytes([next(shots)]), "image/png"))["id"] for n in range(2)]
                status, data = await self.send(user, conversation, "描述这两张", attachments=pair)
                self.assertEqual(status, 201, data)
                last = [m for record in self.model.calls for m in self.user_messages(record) if m.get("images")][-1]
                self.assertEqual(len(last["images"]), 1)
                self.assertIn("第 11 张" if turn else "第 01 张", last["images"][0]["path"], "保留最近的一张")
                self.assertIn(f"第 {turn}0 张.png：描述{turn + 1}：金额 1,899", last["content"], "放不下的先写成文字")
            self.assertEqual(len(described), 2, "每张只描述一次")
            self.assertEqual(prompts.split_descriptions("1. 甲\n补充\n2、乙", 2), ["甲 补充", "乙"])
            self.assertEqual(prompts.split_descriptions("只有一段", 2), ["只有一段"] * 2)
            self.assertEqual(self.service._image_limits, {model["id"]: 1})
        self.run_async(scenario())


class ProviderImageFormatTests(unittest.TestCase):
    IMAGE = {"mime": "image/png", "data": b"png", "path": "/a.png"}

    def test_openai_puts_tool_images_after_the_whole_batch(self):
        messages = [{"role": "user", "content": "看图", "images": [self.IMAGE]},
                    {"role": "assistant", "content": "", "tool_calls": [{"id": "1", "name": "view_image", "arguments": "{}"},
                                                                         {"id": "2", "name": "list_folder", "arguments": "{}"}]},
                    {"role": "tool", "tool_call_id": "1", "content": "ok", "images": [self.IMAGE]},
                    {"role": "tool", "tool_call_id": "2", "content": "ok"}]
        result = providers._openai_messages("system", messages)
        self.assertEqual([item["role"] for item in result], ["system", "user", "assistant", "tool", "tool", "user"])
        self.assertEqual(result[1]["content"][1], {"type": "image_url", "image_url": {"url": "data:image/png;base64,cG5n"}})
        self.assertEqual(result[3]["content"], "ok", "工具消息保持文本")
        self.assertEqual(result[5]["content"][1]["image_url"]["url"], "data:image/png;base64,cG5n")

    def test_anthropic_uses_image_blocks(self):
        messages = [{"role": "user", "content": "看图", "images": [self.IMAGE]},
                    {"role": "assistant", "content": "", "tool_calls": [{"id": "1", "name": "view_image", "arguments": "{}"}]},
                    {"role": "tool", "tool_call_id": "1", "content": "ok", "images": [self.IMAGE]}]
        result = providers._anthropic_messages(messages)
        image = {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "cG5n"}}
        self.assertEqual(result[0]["content"][1], {**image, "cache_control": providers.CACHE}, "上一个 user 轮次末尾是缓存断点")
        self.assertEqual(result[2]["content"][0]["content"], [{"type": "text", "text": "ok"}, image])

    def test_text_only_messages_are_unchanged(self):
        result = providers._openai_messages("system", [{"role": "user", "content": "你好"}])
        self.assertEqual(result[1], {"role": "user", "content": "你好"})


# ---- 字幕翻译：时间不变、缺漏重试、断点续做、权限与额度、保存与替换 ----

def srt(count):
    return "\n\n".join(f"{i + 1}\n00:{i // 60:02d}:{i % 60:02d},000 --> 00:{i // 60:02d}:{i % 60:02d},900\nLine {i}" for i in range(count)) + "\n"


class Translator:
    """按编号回译文的假模型；drop 里的编号在整批里不返回（单独请求时才返回）。"""

    def __init__(self, drop=(), never=()):
        self.calls, self.drop, self.never, self.fail = [], set(drop), set(never), None

    async def __call__(self, endpoint, model, system, messages, tools, *, max_tokens, **_):
        content = messages[-1]["content"]
        self.calls.append({"system": system, "content": content, "tools": tools})
        if "整理其中反复出现" in system:
            return answer("Line=台词\n随便说一句解释")
        if self.fail and (error := self.fail(len(self.calls))):
            raise error
        lines = json.loads(content)["lines"]
        keep = {key: f"译{value}" for key, value in lines.items()
                if int(key) not in self.never and (int(key) not in self.drop or len(lines) <= 5)}
        await asyncio.sleep(0)
        return Reply(text="```json\n" + json.dumps(keep, ensure_ascii=False) + "\n```", input_tokens=100, output_tokens=50)


class ParseTests(unittest.TestCase):
    def test_timing_lines_survive_unchanged(self):
        text = "WEBVTT\n\nNOTE by someone\n\nid-1\n00:01.000 --> 00:02.000 align:start position:10%\n<i>Hello</i>\nthere\n\n00:03.000 --> 00:04.000\n♪\n"
        preamble, cues = parse_cues(text)
        self.assertEqual(preamble, ["WEBVTT", "NOTE by someone"])
        self.assertEqual([cue.text for cue in cues], ["<i>Hello</i>\nthere", "♪"])
        self.assertEqual(render(preamble, cues, {0: "你好"}),
                         "WEBVTT\n\nNOTE by someone\n\nid-1\n00:01.000 --> 00:02.000 align:start position:10%\n你好\n\n00:03.000 --> 00:04.000\n♪\n")

    def test_reply_only_accepts_requested_numbers_and_cannot_break_the_file(self):
        self.assertEqual(parse_reply('说明 {"1":"你好\\n\\n9\\n00:00 --> 00:01","2":"  ","7":"多余"}', {1, 2}), {1: "你好\n9\n00:00 → 00:01"})
        self.assertEqual(parse_reply("1|早\n2：安", {1, 2}), {1: "早", 2: "安"})
        self.assertEqual(parse_reply("对不起，我不能翻译", {1}), {})


class SubtitleTranslateTests(AssistantCase):
    PATH = "电影/a.mkv"

    async def prepare(self, count=100, model=None):
        self.model = self.service.chat = model or Translator()
        self.admin, self.channel, self.ai = await self.setup_assistant()
        self.user = await self.client.login("user", "alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        await self.put(self.PATH, b"video")
        self.asset = await self.add_subtitle(srt(count))

    @property
    def records(self):
        return self.app.objects.file_metadata

    async def add_subtitle(self, text, language="en"):
        info = self.app.objects.head_object(self.scope, self.PATH)
        staged = await self.records.stage_text(self.scope, info, "subtitle", text, language=language, title="English")
        self.records.commit_edit(self.scope, info, self.records.row(info.metadata_id)["revision"], {}, [staged])
        return staged["id"]

    def assets(self):
        return self.records.assets(self.app.objects.head_object(self.scope, self.PATH).metadata_id, "subtitle")

    async def start(self, **extra):
        return await self.req("POST", "/api/user/v1/subtitles/translate", {"path": self.PATH, "asset": self.asset, **extra}, self.user)

    async def jobs(self):
        return (await self.req("GET", "/api/user/v1/subtitles/jobs", headers=self.user))[1]["jobs"]

    async def body(self, asset_id):
        return (await self.records.read_asset(self.scope, self.PATH, asset_id))[0].decode()

    def test_translates_and_saves_a_second_track_with_identical_timing(self):
        async def run():
            await self.prepare(model=Translator(drop={3, 50}))
            status, options = await self.req("GET", "/api/user/v1/subtitles/options", headers=self.user)
            self.assertEqual((status, options["available"], options["default_model"]), (200, True, self.ai["id"]))
            status, job = await self.start(terms="Tom=汤姆")
            self.assertEqual((status, job["status"], job["total"]), (202, "queued", 100), job)
            self.assertEqual((await self.start())[0], 400, "同一条字幕不能重复排队")
            await self.service.subtitles.run(job["id"])
            job = (await self.jobs())[0]
            self.assertEqual((job["status"], job["done"], job["missed"], job["path"]), ("completed", 100, 0, self.PATH), job)
            assets = {item["id"]: item for item in self.assets()}
            result = assets[job["result"]]
            self.assertEqual((result["title"], result["language"], result["is_default"]), ("中文（AI 翻译）", "zh-CN", 0))
            _, before = parse_cues(srt(100))
            _, after = parse_cues(await self.body(job["result"]))
            self.assertEqual([cue.head for cue in before], [cue.head for cue in after])
            self.assertEqual([cue.text for cue in after], [f"译Line {i}" for i in range(100)])
            self.assertEqual(await self.body(self.asset), srt(100), "原字幕不变")
            batches = self.model.calls[1:]
            self.assertTrue(all("Tom=汤姆\nLine=台词" in item["system"] and item["tools"] == [] for item in batches))
            second = next(json.loads(item["content"]) for item in batches if "40" in json.loads(item["content"])["lines"])
            self.assertEqual(second["before"], [f"Line {i}" for i in range(34, 40)])
            self.assertEqual(second["after"][0], "Line 80")
            self.assertGreater(self.service.trace.tokens_today(self.alice.id), 0)
            self.assertIsNone(self.app.metadata.db.execute("SELECT state_enc FROM subtitle_jobs").fetchone()[0])
            # 再次翻译替换原来的译文，不会越积越多；译文本身不能再翻译。
            _, again = await self.start()
            await self.service.subtitles.run(again["id"])
            self.assertEqual(len(self.assets()), 2)
            self.asset = job["result"]
            self.assertEqual((await self.start())[0], 400)
            detail = self.app.metadata.db.execute("SELECT target,detail FROM audit_log WHERE action='subtitle.translate'").fetchone()
            self.assertEqual((detail["target"], json.loads(detail["detail"])), (None, {"target": "zh-CN", "cues": 100}))
        self.run_async(run())

    def test_untranslated_lines_keep_the_original_and_are_counted(self):
        async def run():
            await self.prepare(20, Translator(never={4}))
            _, job = await self.start()
            await self.service.subtitles.run(job["id"])
            job = (await self.jobs())[0]
            self.assertEqual((job["status"], job["done"], job["missed"]), ("completed", 19, 1))
            self.assertEqual(parse_cues(await self.body(job["result"]))[1][4].text, "Line 4")
            self.model.never = set(range(20))
            _, job = await self.start()
            await self.service.subtitles.run(job["id"])
            self.assertEqual((await self.jobs())[0]["status"], "failed", "大多没有译出时不保存")
            self.assertEqual(len(self.assets()), 2)
        self.run_async(run())

    def test_failure_keeps_finished_batches_and_resumes(self):
        async def run():
            await self.prepare(200)
            self.model.fail = lambda count: ProviderError("额度不足", status=402, code="insufficient_quota") if count > 3 else None
            _, job = await self.start()
            await self.service.subtitles.run(job["id"])
            job = (await self.jobs())[0]
            self.assertEqual(job["status"], "failed")
            self.assertEqual(job["done"], 80)
            self.assertNotIn(b"Line", self.app.metadata.db.execute("SELECT state_enc FROM subtitle_jobs").fetchone()[0])
            self.model.fail, self.model.calls = None, []
            status, _ = await self.req("POST", f"/api/user/v1/subtitles/jobs/{job['id']}/resume", {}, self.user)
            self.assertEqual(status, 200)
            await self.service.subtitles.run(job["id"])
            self.assertEqual((await self.jobs())[0]["status"], "completed")
            self.assertEqual(len(self.model.calls), 3, "已完成的批次与术语表不再请求")
        self.run_async(run())

    def test_source_change_lock_and_cancel(self):
        async def run():
            await self.prepare(20)
            _, job = await self.start()
            self.app.keystore.lock()
            await self.service.subtitles.run(job["id"])
            self.assertEqual(self.service.subtitles._row(job["id"])["status"], "queued", "锁定时等待")
            self.app.keystore.unlock("encryption passphrase")
            self.user = await self.client.login("user", "alice@example.com", "alice password")
            self.app.metadata.db.execute("UPDATE file_media_assets SET etag='changed' WHERE id=?", (self.asset,))
            await self.service.subtitles.run(job["id"])
            self.assertEqual((await self.jobs())[0]["status"], "failed")
            self.assertEqual(len(self.assets()), 1)
            status, _ = await self.req("POST", f"/api/user/v1/subtitles/jobs/{job['id']}/cancel", {}, self.user)
            self.assertEqual((status, await self.jobs()), (200, []))
        self.run_async(run())

    def test_scheduler_picks_up_interrupted_jobs_and_cancels_midway(self):
        async def run():
            await self.prepare(400)
            gate = asyncio.Event()
            original = self.model.__call__

            async def slow(*args, **kwargs):
                if len(self.model.calls) > 2:
                    await gate.wait()
                return await original(*args, **kwargs)
            self.service.chat = slow
            _, job = await self.start()
            self.app.metadata.db.execute("UPDATE subtitle_jobs SET status='running'")  # 上次运行中断
            translator = self.service.subtitles
            translator.start_loop()
            try:
                deadline = time.monotonic() + 10
                while (await self.jobs())[0]["done"] == 0 and time.monotonic() < deadline:
                    await asyncio.sleep(0.01)
                self.assertEqual((await self.jobs())[0]["status"], "running")
                await self.req("POST", f"/api/user/v1/subtitles/jobs/{job['id']}/cancel", {}, self.user)
                while translator._running and time.monotonic() < deadline:
                    await asyncio.sleep(0.01)
                self.assertEqual((translator._running, await self.jobs(), len(self.assets())), ({}, [], 1))
                self.assertEqual(set(self.service._channel_active.values()), {0}, "取消后释放渠道位置")
            finally:
                await translator.stop_loop()
        self.run_async(run())

    def test_source_replaced_or_deleted_midway_is_not_saved_but_other_edits_are(self):
        async def run():
            await self.prepare()
            edit = {"mode": "title"}

            class Midway(Translator):
                async def __call__(inner, endpoint, model, system, messages, tools, **options):
                    mode, edit["mode"] = edit["mode"], None if "整理其中" not in system else edit["mode"]
                    if mode and edit["mode"] is None:
                        info = self.app.objects.head_object(self.scope, self.PATH)
                        revision = self.records.row(info.metadata_id)["revision"]
                        staged = [await self.records.stage_text(self.scope, info, "subtitle", srt(90), language="en", title="English", ident=self.asset)] if mode == "replace" else []
                        self.records.commit_edit(self.scope, info, revision, {"title": "新标题"} if mode == "title" else {}, staged, remove=[self.asset] if mode == "delete" else [])
                    return await super().__call__(endpoint, model, system, messages, tools, **options)
            self.service.chat = self.model = Midway()

            async def translate(mode):
                edit["mode"] = mode
                _, job = await self.start()
                await self.service.subtitles.run(job["id"])
                return next(item for item in await self.jobs() if item["id"] == job["id"])
            job = await translate("title")
            self.assertEqual(job["status"], "completed", "只改影片标题不影响保存")
            kept = await self.body(job["result"])
            job = await translate("replace")
            self.assertEqual((job["status"], "另一版" in job["error"]), ("failed", True), job)
            self.assertEqual([await self.body(item["id"]) for item in self.assets() if item["id"] != self.asset], [kept], "已有的译文保留")
            job = await translate("delete")
            self.assertEqual((job["status"], "删除" in job["error"]), ("failed", True), job)
        self.run_async(run())

    def test_all_active_jobs_are_listed(self):
        async def run():
            await self.prepare(count=3)
            _, job = await self.start()
            row = dict(self.app.metadata.db.execute("SELECT * FROM subtitle_jobs").fetchone())
            with self.app.metadata.transaction() as db:
                db.execute("UPDATE subtitle_jobs SET status='running'")
                for i in range(120):
                    values = {**row, "id": f"{i:024x}", "source_id": f"s{i}", "status": "queued" if i < 60 else "completed", "created_at": row["created_at"] + i + 1, "updated_at": i}
                    db.execute(f"INSERT INTO subtitle_jobs({','.join(values)}) VALUES({','.join('?' * len(values))})", tuple(values.values()))
            jobs = await self.jobs()
            self.assertEqual((jobs[0]["id"], len(jobs)), (job["id"], 61 + 50), "进行中的全部返回，结束的只给最近 50 项")
            self.assertEqual(jobs[61]["updated_at"], 119)
        self.run_async(run())

    def test_permissions(self):
        async def run():
            await self.prepare(5)
            self.assertEqual((await self.start(target="fr"))[0], 400)
            self.assertEqual((await self.start(path=".tgdrive/private/x.mkv"))[0] >= 400, True)
            _, job = await self.start()
            self.app.accounts.create_user("bob@example.com", "bob password")
            bob = await self.client.login("user", "bob@example.com", "bob password")
            self.assertEqual((await self.req("GET", "/api/user/v1/subtitles/jobs", headers=bob))[1]["jobs"], [])
            self.assertEqual((await self.req("POST", f"/api/user/v1/subtitles/jobs/{job['id']}/cancel", {}, bob))[0], 404)
            no_csrf = {key: value for key, value in self.user.items() if key.lower() != "x-csrf-token"}
            self.assertGreaterEqual((await self.req("POST", "/api/user/v1/subtitles/translate", {"path": self.PATH, "asset": self.asset}, no_csrf))[0], 400)
            await self.req("POST", "/api/admin/v1/assistant/settings", {"enabled": False}, self.admin)
            _, options = await self.req("GET", "/api/user/v1/subtitles/options", headers=self.user)
            self.assertEqual((options["available"], options["models"]), (False, []))
            self.assertEqual((await self.start())[0], 403)
        self.run_async(run())


# ---- 助手的字幕翻译工具（docs/assistant-design.md §61）：挑选字幕、跳过已有中文、确认后入队、进度与作用域 ----

class SubtitleToolTests(AssistantCase):
    async def ready(self, translator=None):
        await self.setup_assistant()
        self.scope = Scope(self.alice.bucket_id)
        self.user = await self.client.login("user", "alice@example.com", "alice password")
        scripted, self.translator = self.model, translator or Translator()

        async def chat(endpoint, model, system, messages, tools, **kwargs):
            # 翻译任务不带工具且正文是 JSON；其余是对话。
            target = self.translator if "字幕" in system and "文件助手" not in system else scripted
            return await target(endpoint, model, system, messages, tools, **kwargs)
        self.service.chat = chat
        return self.user, await self.start_conversation(self.user)

    async def video(self, key, *subtitles):
        await self.put(key, b"video " + key.encode())
        records = self.app.objects.file_metadata
        for language, text in subtitles:
            info = self.app.objects.head_object(self.scope, key)
            staged = await records.stage_text(self.scope, info, "subtitle", text, language=language, title=language or "未知")
            records.commit_edit(self.scope, info, records.row(info.metadata_id)["revision"], {}, [staged])

    async def tools(self, user, conversation, *calls):
        self.model.replies = [*calls, answer("好")]
        await self.send(user, conversation, "把这部剧的字幕都翻译成中文")
        return [m for m in await self.messages(user, conversation) if m["role"] == "tool"][-len(calls):]

    def test_batch_picks_foreign_subtitles_confirms_then_translates(self):
        async def run():
            user, conversation = await self.ready()
            await self.video("剧/S1/1.mkv", ("ja", srt(5)), ("en", srt(6)))
            await self.video("剧/S1/2.mkv", ("zh-CN", srt(5)), ("en", srt(5)))
            await self.video("剧/S1/3.mkv", (None, "1\n00:00:01,000 --> 00:00:02,000\n你好，世界\n"))
            await self.video("剧/S2/4.mkv", (None, srt(5)))
            await self.video("剧/S2/5.mkv")
            [tool] = await self.tools(user, conversation, call("propose_translate_subtitles", paths=["/剧/"], terms="Tom=汤姆"))
            self.assertEqual(tool["status"], "ok", tool)
            self.assertEqual(tool["result"]["count"], 2)
            self.assertIn("（en，6 条）", tool["result"]["samples"][0], "多条外文字幕时优先英文")
            skipped = {item["path"]: item["reason"] for item in self.service.trace.action_payload(
                self.service.trace.action(self.alice.id, tool["result"]["action_id"]))["skipped"]}
            self.assertEqual(skipped, {"/剧/S1/2.mkv": "已有中文字幕", "/剧/S1/3.mkv": "已有中文字幕", "/剧/S2/5.mkv": "没有保存的字幕"})
            self.assertEqual(self.service.subtitles.user_jobs(self.alice.id), [], "确认前不创建任务")
            status, data = await self.req("POST", f"/api/user/v1/assistant/actions/{tool['result']['action_id']}/confirm", {}, user)
            self.assertIn(status, (200, 202), data)
            for _ in range(100):
                jobs = self.service.subtitles.user_jobs(self.alice.id)
                if len(jobs) == 2:
                    break
                await asyncio.sleep(.02)
            self.assertEqual({job["path"] for job in jobs}, {"剧/S1/1.mkv", "剧/S2/4.mkv"})
            for job in jobs:
                await self.service.subtitles.run(job["id"])
            [listed] = await self.tools(user, conversation, call("list_subtitle_jobs", path="/剧/S1/"))
            self.assertEqual([(job["path"], job["status"], job["percent"]) for job in listed["result"]["jobs"]], [("/剧/S1/1.mkv", "completed", 100)])
            self.assertTrue(any("Tom=汤姆" in item["system"] for item in self.translator.calls))
            [again] = await self.tools(user, conversation, call("propose_translate_subtitles", paths=["/剧/S1/1.mkv"]))
            self.assertEqual(again["status"], "error")
            self.assertIn("已有中文字幕", str(again), "译文已存在时不重复翻译")
        self.run_async(run())

    def test_videos_are_found_behind_many_other_files_and_large_folders_continue(self):
        async def run():
            user, conversation = await self.ready()
            await self.video("大/zz.mkv", ("en", srt(3)))
            row = dict(self.app.metadata.db.execute("SELECT * FROM objects WHERE key='大/zz.mkv'").fetchone())

            def add(keys, content_type):
                with self.app.metadata.transaction() as db:
                    db.executemany(f"INSERT INTO objects({','.join(row)}) VALUES({','.join('?' * len(row))})",
                                   [tuple({**row, "key": key, "content_type": content_type, "metadata_id": None}.values()) for key in keys])
            add((f"大/{i:05d}.jpg" for i in range(5001)), "image/jpeg")
            [tool] = await self.tools(user, conversation, call("propose_translate_subtitles", paths=["/大/"]))
            self.assertEqual((tool["status"], tool["result"]["count"]), ("ok", 1), tool)
            add((f"大/a{i:03d}.mkv" for i in range(500)), "video/x-matroska")
            [tool] = await self.tools(user, conversation, call("propose_translate_subtitles", paths=["/大/"]))
            self.assertEqual(tool["status"], "error")
            self.assertIn('after="/大/a499.mkv"', str(tool), "前 500 部都没有字幕时说明从哪里继续")
            [tool] = await self.tools(user, conversation, call("propose_translate_subtitles", paths=["/大/"], after="/大/a499.mkv"))
            self.assertEqual(tool["result"]["count"], 1)
        self.run_async(run())

    def test_stopped_job_resumes_and_scope_is_respected(self):
        async def run():
            user, conversation = await self.ready()
            await self.video("剧/1.mkv", ("en", srt(5)))
            await self.video("其他/2.mkv", ("en", srt(5)))
            asset = self.app.objects.file_metadata.assets(self.app.objects.head_object(self.scope, "剧/1.mkv").metadata_id, "subtitle")[0]["id"]
            first = await self.service.subtitles.create(self.alice.id, self.scope, "剧/1.mkv", {"asset": asset})
            self.service.subtitles._update(first["id"], status="failed", error="今日额度已用完")
            again = await self.service.subtitles.create(self.alice.id, self.scope, "剧/1.mkv", {"asset": asset}, resume=True)
            self.assertEqual((again["id"], again["status"]), (first["id"], "queued"), "从断点继续，不新建任务")
            with self.assertRaises(ValueError):
                await self.service.subtitles.create(self.alice.id, self.scope, "剧/1.mkv", {"asset": asset}, resume=True)
            narrow = await self.start_conversation(user, location="/其他/")
            tools = await self.tools(user, narrow, call("list_subtitle_jobs"), call("propose_translate_subtitles", paths=["/剧/1.mkv"]))
            self.assertEqual(tools[0]["result"]["jobs"], [], "作用域外的任务不列出")
            self.assertEqual(tools[1]["status"], "error")
        self.run_async(run())
