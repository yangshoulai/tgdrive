import asyncio
import base64
import io
import json
import struct
import tempfile
import unittest
import zipfile
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

from tests.support import Client, FakeHttp, id3, mpeg_frames, song
from tgdrive.app import create_app
from tgdrive.media import query as media_query
from tgdrive.media import tags as media_tags
from tgdrive.media import text as media_text
from tgdrive.media.providers import registry
from tgdrive.media.providers.base import MediaQuery, ProviderContext, ProviderError, score, similarity
from tgdrive.objects import PRIVATE_PREFIX, Scope

# ---- media_tags ----

def parse_tags(data: bytes, budget: int = media_tags.READ_BUDGET):
    reads = []

    async def read(start, end):
        reads.append((start, end))
        return data[start:end]

    result = asyncio.run(media_tags.parse(read, len(data), budget=budget))
    return result, reads


def xing_frame(frames: int) -> bytes:
    body = bytearray(b"\xff\xfb\x90\x00" + b"\x00" * 413)
    body[36:48] = b"Xing" + struct.pack(">II", 1, frames)
    return bytes(body)


def box(kind: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", len(payload) + 8) + kind + payload


def ebml(element: int, payload: bytes) -> bytes:
    element_bytes = element.to_bytes((element.bit_length() + 7) // 8, "big")
    return element_bytes + bytes((0x01,)) + len(payload).to_bytes(7, "big") + payload


class Id3Tests(unittest.TestCase):
    def test_mislabeled_utf8_is_not_decoded_as_gbk(self):
        result, _ = parse_tags(id3([("TIT2", b"\x00" + "中文歌名".encode("utf-8"))]) + mpeg_frames())
        self.assertEqual(result.title, "中文歌名")

    def test_text_frames_lyrics_and_duration(self):
        lyrics = "[00:01.00]第一句\n[00:05.20]第二句"
        tag = id3([
            ("TIT2", b"\x03" + "晴天".encode()),
            ("TPE1", b"\x01" + "周杰伦".encode("utf-16")),
            ("TALB", b"\x00" + "叶惠美".encode("gb18030")),
            ("TRCK", b"\x00" + b"3/11"),
            ("TYER", b"\x00" + b"2003"),
            ("TCON", b"\x00" + b"(13)"),
            ("USLT", b"\x03" + b"chi" + b"\x00" + lyrics.encode()),
            ("TXXX", b"\x00" + b"MusicBrainz Album Id\x00" + b"abc-123"),
        ])
        result, _ = parse_tags(tag + xing_frame(1000) + mpeg_frames())
        self.assertEqual((result.container, result.title, result.artist, result.album), ("mp3", "晴天", "周杰伦", "叶惠美"))
        self.assertEqual((result.track, result.year, result.genre), ("3/11", "2003", "Pop"))
        self.assertAlmostEqual(result.duration, 1000 * 1152 / 44100, places=3)
        self.assertEqual(result.extra["musicbrainz_release"], "abc-123")
        best = result.best_lyrics()
        self.assertTrue(best.synced)
        self.assertEqual(best.language, "chi")
        self.assertIn("第二句", best.text)

    def test_sylt_becomes_lrc(self):
        body = b"\x03" + b"eng" + b"\x02" + b"\x01" + b"\x00" + b"Hello\x00" + struct.pack(">I", 1500) + b"World\x00" + struct.pack(">I", 62000)
        result, _ = parse_tags(id3([("SYLT", body)], version=4) + mpeg_frames())
        best = result.best_lyrics()
        self.assertTrue(best.synced)
        self.assertEqual(best.text, "[00:01.50]Hello\n[01:02.00]World")

    def test_large_picture_is_skipped_not_read(self):
        picture = b"\x00" + b"image/jpeg\x00" + b"\x03" + b"\x00" + b"\xff\xd8" + b"\x00" * (8 * 1024 * 1024)
        tag = id3([("APIC", picture), ("TIT2", b"\x03Song")])
        result, reads = parse_tags(tag + mpeg_frames())
        self.assertEqual(result.title, "Song")
        cover = result.cover()
        self.assertEqual(cover.mime, "image/jpeg")
        data = (tag + mpeg_frames())[cover.offset:cover.offset + cover.length]
        self.assertTrue(data.startswith(b"\xff\xd8"))
        self.assertLess(sum(end - start for start, end in reads), 1024 * 1024)

    def test_cbr_estimate_and_id3v1(self):
        frames = mpeg_frames(100)
        v1 = b"TAG" + b"Title".ljust(30, b"\x00") + b"Artist".ljust(30, b"\x00") + b"Album".ljust(30, b"\x00") + b"1999" + b"\x00" * 28 + b"\x00\x05" + bytes((17,))
        result, _ = parse_tags(frames + v1)
        self.assertEqual((result.title, result.artist, result.album, result.year, result.track, result.genre),
                         ("Title", "Artist", "Album", "1999", "5", "Rock"))
        self.assertAlmostEqual(result.duration, (len(frames) + 128) * 8 / 128000, places=2)


class FlacOggTests(unittest.TestCase):
    def vorbis(self, entries):
        vendor = b"test"
        body = struct.pack("<I", len(vendor)) + vendor + struct.pack("<I", len(entries))
        for entry in entries:
            raw = entry.encode()
            body += struct.pack("<I", len(raw)) + raw
        return body

    def test_flac(self):
        rate, total = 44100, 44100 * 200
        packed = rate << 44 | 1 << 41 | 15 << 36 | total
        info = b"\x00" * 10 + packed.to_bytes(8, "big")
        comment = self.vorbis(["TITLE=夜曲", "ARTIST=周杰伦", "LYRICS=[00:01.00]a\n[00:02.00]b", "MUSICBRAINZ_TRACKID=rec-1"])
        picture_data = b"\x89PNG" + b"\x00" * 20
        picture = struct.pack(">II", 3, 9) + b"image/png" + struct.pack(">I", 0) + b"\x00" * 16 + struct.pack(">I", len(picture_data)) + picture_data
        blocks = (b"\x00" + len(info).to_bytes(3, "big") + info + b"\x04" + len(comment).to_bytes(3, "big") + comment
                  + b"\x86" + len(picture).to_bytes(3, "big") + picture)
        data = b"fLaC" + blocks + b"\x00" * 100
        result, _ = parse_tags(data)
        self.assertEqual((result.container, result.title, result.artist), ("flac", "夜曲", "周杰伦"))
        self.assertAlmostEqual(result.duration, 200)
        self.assertTrue(result.best_lyrics().synced)
        self.assertEqual(result.extra["musicbrainz_recording"], "rec-1")
        cover = result.cover()
        self.assertEqual(data[cover.offset:cover.offset + cover.length], picture_data)

    def page(self, packet: bytes, granule: int = 0, flags: int = 0) -> bytes:
        lacing = bytes([255] * (len(packet) // 255) + [len(packet) % 255])
        return b"OggS" + bytes((0, flags)) + struct.pack("<qIII", granule, 1, 0, 0) + bytes((len(lacing),)) + lacing + packet

    def test_opus(self):
        head = b"OpusHead" + bytes((1, 2)) + struct.pack("<HIh", 312, 48000, 0) + b"\x00"
        picture_data = b"\xff\xd8\xff" + b"\x00" * 10
        picture = struct.pack(">II", 3, 10) + b"image/jpeg" + struct.pack(">I", 0) + b"\x00" * 16 + struct.pack(">I", len(picture_data)) + picture_data
        tags = b"OpusTags" + self.vorbis(["title=Track", "artist=Band", "METADATA_BLOCK_PICTURE=" + base64.b64encode(picture).decode()])
        data = self.page(head, flags=2) + self.page(tags) + self.page(b"\x00" * 50, granule=48000 * 30 + 312, flags=4)
        result, _ = parse_tags(data)
        self.assertEqual((result.container, result.title, result.artist), ("opus", "Track", "Band"))
        self.assertAlmostEqual(result.duration, 30)
        self.assertEqual(result.cover().data, picture_data)


class Mp4Tests(unittest.TestCase):
    def ilst_item(self, kind: bytes, value: bytes, data_type: int = 1) -> bytes:
        return box(kind, box(b"data", struct.pack(">II", data_type, 0) + value))

    def track(self, handler: bytes, codec: bytes, language: str = "chi") -> bytes:
        packed = sum((ord(letter) - 0x60) << shift for letter, shift in zip(language, (10, 5, 0)))
        mdhd = box(b"mdhd", b"\x00" * 4 + b"\x00" * 8 + struct.pack(">II", 1000, 0) + struct.pack(">HH", packed, 0))
        hdlr = box(b"hdlr", b"\x00" * 8 + handler + b"\x00" * 12)
        stsd = box(b"stsd", b"\x00" * 4 + struct.pack(">I", 1) + box(codec, b"\x00" * 8))
        return box(b"trak", box(b"tkhd", b"\x00\x00\x00\x01" + b"\x00" * 80) + box(b"mdia", mdhd + hdlr + box(b"minf", box(b"stbl", stsd))))

    def test_moov_at_end(self):
        mvhd = box(b"mvhd", b"\x00" * 4 + b"\x00" * 8 + struct.pack(">II", 1000, 125500) + b"\x00" * 80)
        cover = b"\xff\xd8\xff\xe0" + b"\x00" * 32
        ilst = box(b"ilst", self.ilst_item(b"\xa9nam", "七里香".encode()) + self.ilst_item(b"\xa9ART", b"Jay")
                   + self.ilst_item(b"trkn", struct.pack(">HHHH", 0, 7, 10, 0), 0) + self.ilst_item(b"\xa9day", b"2004-08-03")
                   + self.ilst_item(b"\xa9lyr", b"plain lyric line") + self.ilst_item(b"covr", cover, 13))
        meta = box(b"meta", b"\x00" * 4 + box(b"hdlr", b"\x00" * 8 + b"mdir" + b"\x00" * 12) + ilst)
        moov = box(b"moov", mvhd + self.track(b"vide", b"avc1", "und") + self.track(b"sbtl", b"tx3g") + self.track(b"text", b"tx3g", "eng") + box(b"udta", meta))
        data = box(b"ftyp", b"M4A " + b"\x00" * 4) + box(b"mdat", b"\x00" * (3 * 1024 * 1024)) + moov
        result, reads = parse_tags(data)
        self.assertEqual((result.title, result.artist, result.track, result.year), ("七里香", "Jay", "7/10", "2004"))
        self.assertAlmostEqual(result.duration, 125.5)
        self.assertFalse(result.best_lyrics().synced)
        found = result.cover()
        self.assertEqual(data[found.offset:found.offset + found.length], cover)
        self.assertEqual([(item.index, item.codec, item.language, item.text) for item in result.subtitles],
                         [(0, "tx3g", "chi", True), (1, "tx3g", "eng", True)])
        self.assertLess(sum(end - start for start, end in reads), 512 * 1024)


class MatroskaTests(unittest.TestCase):
    def test_tracks_and_info(self):
        info = ebml(0x1549A966, ebml(0x2AD7B1, (1_000_000).to_bytes(3, "big")) + ebml(0x4489, struct.pack(">d", 90_000.0)) + ebml(0x7BA9, "电影".encode()))
        video = ebml(0xAE, ebml(0xD7, b"\x01") + ebml(0x83, b"\x01") + ebml(0x86, b"V_MPEG4/ISO/AVC"))
        sub1 = ebml(0xAE, ebml(0xD7, b"\x02") + ebml(0x83, b"\x11") + ebml(0x86, b"S_TEXT/UTF8") + ebml(0x22B59C, b"chi") + ebml(0x536E, "简体".encode()))
        sub2 = ebml(0xAE, ebml(0xD7, b"\x03") + ebml(0x83, b"\x11") + ebml(0x86, b"S_HDMV/PGS") + ebml(0x22B59C, b"eng") + ebml(0x88, b"\x00"))
        tracks = ebml(0x1654AE6B, video + sub1 + sub2)
        cluster = ebml(0x1F43B675, b"\x00" * 4096)
        segment = ebml(0x18538067, info + tracks + cluster)
        data = ebml(0x1A45DFA3, b"\x42\x82\x84webm") + segment
        result, _ = parse_tags(data)
        self.assertEqual(result.container, "matroska")
        self.assertEqual(result.title, "电影")
        self.assertAlmostEqual(result.duration, 90)
        self.assertEqual([(item.index, item.codec, item.language, item.title, item.default, item.text) for item in result.subtitles],
                         [(0, "S_TEXT/UTF8", "chi", "简体", True, True), (1, "S_HDMV/PGS", "eng", None, False, False)])


class RobustnessTests(unittest.TestCase):
    def test_unknown_and_truncated(self):
        self.assertIsNone(parse_tags(b"plain text file content")[0])
        result, _ = parse_tags(id3([("TIT2", b"\x03Name")])[:-2])
        self.assertEqual(result.container, "mp3")

    def test_budget_returns_partial(self):
        tag = id3([("TIT2", b"\x03Name")] + [("TXXX", b"\x00x\x00" + b"y" * 200_000)] * 3)
        result, reads = parse_tags(tag + mpeg_frames(), budget=300_000)
        self.assertEqual(result.title, "Name")
        self.assertLessEqual(sum(end - start for start, end in reads), 300_000)


class LyricsNulTests(unittest.TestCase):
    def test_nul_in_lyrics_becomes_line_break(self):
        for body in (b"\x03chi\x00" + "[00:01.00]你好\0[00:02.00]世界\0".encode(), b"\x01chi\xff\xfe\x00\x00" + "[00:01.00]你好\0[00:02.00]世界\0".encode("utf-16")):
            tags, _ = parse_tags(id3([("USLT", body)]) + mpeg_frames())
            self.assertEqual(tags.best_lyrics().text, "[00:01.00]你好\n[00:02.00]世界")


# ---- 各媒体信息提供者的请求参数与响应解析（样例按各接口的返回格式构造，不连接网络），以及歌词／字幕文本规范化 ----

class Http:
    def __init__(self, routes):
        self.routes, self.calls = routes, []

    async def request(self, provider, method, url, headers, body, limit):
        self.calls.append((method, url, headers, body))
        parts = urlsplit(url)
        response = self.routes.get(f"{parts.scheme}://{parts.netloc}{parts.path}")
        if response is None:
            return 404, {}, b"{}"
        status, payload = response(url, body) if callable(response) else response
        return status, {}, payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode()


def provider_ctx(provider_id, routes, config=None):
    provider = registry()[provider_id]
    http = Http(routes)
    return provider, ProviderContext(provider, config or {}, http), http


def wait_for(coroutine):
    return asyncio.run(coroutine)


def params(url):
    return {key: values[0] for key, values in parse_qs(urlsplit(url).query).items()}


AUDIO = MediaQuery("audio", name="晴天", title="晴天", artist="周杰伦", duration=269)
VIDEO = MediaQuery("video", name="Inception.2010.1080p.BluRay.x264", title="Inception", year="2010", size=1 << 30)


class LyricsProviderTests(unittest.TestCase):
    def test_netease_merges_translation(self):
        provider, ctx, http = provider_ctx("netease", {
            "https://music.163.com/api/cloudsearch/pc": (200, {"code": 200, "result": {"songs": [
                {"id": 186016, "name": "晴天", "ar": [{"name": "周杰伦"}], "al": {"name": "叶惠美", "picUrl": "https://p1.music.126.net/a.jpg"}, "dt": 269000}]}}),
            "https://music.163.com/api/song/lyric": (200, {"lrc": {"lyric": "[00:01.00]Hello\n[00:02.50]World"},
                                                          "tlyric": {"lyric": "[00:01.00]你好\n[00:02.50]世界"}}),
        })
        results = wait_for(provider.search(AUDIO, "lyrics", ctx))
        self.assertEqual((results[0].title, results[0].duration, results[0].ref["id"]), ("晴天", 269, 186016))
        self.assertEqual(params(http.calls[0][1])["s"], "晴天 周杰伦")
        self.assertEqual(http.calls[0][2]["Referer"], "https://music.163.com/")
        fetched = wait_for(provider.fetch(results[0].ref, "lyrics", ctx))
        self.assertEqual(fetched.text, "[00:01.00]Hello\n[00:01.00]你好\n[00:02.50]World\n[00:02.50]世界\n")
        covers = wait_for(provider.search(AUDIO, "cover", ctx))
        self.assertEqual(covers[0].ref["url"], "https://p1.music.126.net/a.jpg?param=1200y1200")

    def test_netease_without_lyrics(self):
        provider, ctx, _ = provider_ctx("netease", {"https://music.163.com/api/song/lyric": (200, {"nolyric": True})})
        with self.assertRaises(ProviderError):
            wait_for(provider.fetch({"id": 1}, "lyrics", ctx))

    def test_qqmusic_decodes_base64(self):
        lyric = base64.b64encode("[00:01.00]故事的小黄花&#32;\n[00:02.00]第二句".encode()).decode()
        provider, ctx, http = provider_ctx("qqmusic", {
            "https://c.y.qq.com/soso/fcgi-bin/client_search_cp": (200, {"data": {"song": {"list": [
                {"mid": "0039MnYb0qxYhV", "title": "晴天", "singer": [{"name": "周杰伦"}], "album": {"mid": "000MkMni19ClKG", "name": "叶惠美"}, "interval": 269}]}}}),
            "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg": (200, {"retcode": 0, "lyric": lyric, "trans": ""}),
        })
        results = wait_for(provider.search(AUDIO, "lyrics", ctx))
        self.assertEqual(results[0].ref["mid"], "0039MnYb0qxYhV")
        self.assertIn("故事的小黄花 ", wait_for(provider.fetch(results[0].ref, "lyrics", ctx)).text)
        covers = wait_for(provider.search(AUDIO, "cover", ctx))
        self.assertEqual(covers[0].ref["url"], "https://y.gtimg.cn/music/photo_new/T002R800x800M000000MkMni19ClKG.jpg")

    def test_kugou_two_steps(self):
        provider, ctx, http = provider_ctx("kugou", {
            "https://krcs.kugou.com/search": (200, {"status": 200, "candidates": [{"id": "123", "accesskey": "ABC", "song": "晴天", "singer": "周杰伦", "duration": 269000}]}),
            "https://lyrics.kugou.com/download": (200, {"status": 200, "content": base64.b64encode("﻿[00:01.00]a\n[00:02.00]b".encode()).decode()}),
        })
        results = wait_for(provider.search(AUDIO, "lyrics", ctx))
        self.assertEqual(params(http.calls[0][1])["duration"], "269000")
        self.assertEqual(params(http.calls[0][1])["keyword"], "周杰伦 - 晴天")
        self.assertEqual(wait_for(provider.fetch(results[0].ref, "lyrics", ctx)).text, "[00:01.00]a\n[00:02.00]b\n")

    def test_lrclib_keyword_search_without_artist(self):
        provider, ctx, http = provider_ctx("lrclib", {"https://lrclib.net/api/search": (200, [
            {"id": 1, "trackName": "A", "artistName": "B", "instrumental": True},
            {"id": 2, "trackName": "Song", "artistName": "B", "plainLyrics": "line one\nline two"}])})
        results = wait_for(provider.search(MediaQuery("audio", name="Song B", title="Song B"), "lyrics", ctx))
        self.assertEqual(params(http.calls[0][1]), {"q": "Song B"})
        self.assertEqual(len(results), 1)
        self.assertFalse(results[0].synced)
        self.assertEqual(results[0].preview, "line one\nline two")


class CoverProviderTests(unittest.TestCase):
    def test_itunes_sizes_and_country(self):
        provider, ctx, http = provider_ctx("itunes", {"https://itunes.apple.com/search": (200, {"results": [
            {"trackName": "晴天", "artistName": "周杰伦", "collectionName": "叶惠美", "artworkUrl100": "https://is1-ssl.mzstatic.com/x/100x100bb.jpg"},
            {"trackName": "晴天", "artistName": "周杰伦", "collectionName": "叶惠美", "artworkUrl100": "https://is1-ssl.mzstatic.com/x/100x100bb.jpg"}]})},
            {"country": "hk"})
        results = wait_for(provider.search(AUDIO, "cover", ctx))
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0].ref["url"], "https://is1-ssl.mzstatic.com/x/1200x1200bb.jpg")
        self.assertEqual(params(http.calls[0][1])["country"], "HK")

    def test_musicbrainz_uses_release_id_from_tags(self):
        provider, ctx, http = provider_ctx("musicbrainz", {})
        query = MediaQuery("audio", title="Yesterday", extra={"musicbrainz_release": "abcd-1234"})
        results = wait_for(provider.search(query, "cover", ctx))
        self.assertTrue(results[0].hash_match)
        self.assertEqual(results[0].ref["url"], "https://coverartarchive.org/release/abcd-1234/front-1200")
        self.assertEqual(http.calls, [])

    def test_musicbrainz_search_groups_by_release_group(self):
        provider, ctx, http = provider_ctx("musicbrainz", {"https://musicbrainz.org/ws/2/recording": (200, {"recordings": [
            {"title": "Yesterday", "length": 125000, "artist-credit": [{"name": "The Beatles"}], "releases": [
                {"title": "Help!", "date": "1965", "release-group": {"id": "rg1"}}, {"title": "Help! (remaster)", "release-group": {"id": "rg1"}},
                {"title": "1", "date": "2000", "release-group": {"id": "rg2"}}]}]})})
        results = wait_for(provider.search(MediaQuery("audio", title="Yesterday", artist="The Beatles"), "cover", ctx))
        self.assertEqual([item.ref["url"].split("/")[-2] for item in results], ["rg1", "rg2"])
        self.assertIn('artist:"The Beatles"', params(http.calls[0][1])["query"])

    def test_tmdb_episode_still_and_auth(self):
        provider, ctx, http = provider_ctx("tmdb", {
            "https://api.themoviedb.org/3/search/tv": (200, {"results": [{"id": 1399, "name": "权力的游戏", "first_air_date": "2011-04-17",
                                                                         "poster_path": "/p.jpg", "backdrop_path": "/b.jpg"}]}),
            "https://api.themoviedb.org/3/tv/1399/season/1/episode/2": (200, {"name": "国王大道", "still_path": "/s.jpg"}),
        }, {"token": "eyJhbGciOiJIUzI1NiJ9.long-token"})
        query = MediaQuery("video", name="Game.of.Thrones.S01E02", title="Game of Thrones", season=1, episode=2)
        results = wait_for(provider.search(query, "cover", ctx))
        self.assertEqual([item.ref["url"] for item in results], ["https://image.tmdb.org/t/p/w1280/s.jpg", "https://image.tmdb.org/t/p/w780/p.jpg",
                                                                 "https://image.tmdb.org/t/p/w1280/b.jpg"])
        self.assertEqual(http.calls[0][2]["Authorization"], "Bearer eyJhbGciOiJIUzI1NiJ9.long-token")
        _, ctx, http = provider_ctx("tmdb", {"https://api.themoviedb.org/3/search/movie": (200, {"results": []}),
                                             "https://api.themoviedb.org/3/search/tv": (200, {"results": []})}, {"token": "0123456789abcdef0123456789abcdef"})
        wait_for(provider.search(VIDEO, "cover", ctx))
        self.assertEqual(params(http.calls[0][1])["api_key"], "0123456789abcdef0123456789abcdef")
        _, ctx, _ = provider_ctx("tmdb", {"https://api.themoviedb.org/3/search/movie": (401, {"success": False, "status_code": 7})}, {"token": "bad"})
        with self.assertRaises(ProviderError) as caught:
            wait_for(provider.search(VIDEO, "cover", ctx))
        self.assertIn("令牌", str(caught.exception))


class VideoCoverProviderTests(unittest.TestCase):
    def test_title_variants(self):
        query = MediaQuery("video", title="盗梦空间 Inception")
        self.assertEqual(query.titles(), ["Inception", "盗梦空间", "盗梦空间 Inception"])
        self.assertEqual(query.titles("cjk")[0], "盗梦空间")
        self.assertEqual(MediaQuery("video", title="1917").titles(), ["1917"])

    def test_douban_tries_chinese_title_and_sizes_posters(self):
        seen = []
        def suggest(url, body):
            seen.append(params(url)["q"])
            if params(url)["q"] != "盗梦空间":
                return 200, []
            return 200, [{"title": "盗梦空间", "sub_title": "Inception", "year": "2010", "type": "movie",
                          "img": "https://img9.doubanio.com/view/photo/s_ratio_poster/public/p513344864.jpg"}]
        provider, ctx, http = provider_ctx("douban", {"https://movie.douban.com/j/subject_suggest": suggest})
        results = wait_for(provider.search(MediaQuery("video", title="盗梦空间 Inception"), "cover", ctx))
        self.assertEqual(seen, ["盗梦空间"])
        self.assertEqual(results[0].ref["url"], "https://img9.doubanio.com/view/photo/l_ratio_poster/public/p513344864.jpg")
        self.assertEqual(results[0].ref["preview_headers"]["Referer"], "https://movie.douban.com/")
        self.assertEqual(results[0].subtitle, "Inception · 2010")

    def test_tvmaze_only_for_series_and_adds_episode_still(self):
        provider, ctx, http = provider_ctx("tvmaze", {
            "https://api.tvmaze.com/search/shows": (200, [{"show": {"id": 82, "name": "Game of Thrones", "premiered": "2011-04-17",
                                                                   "image": {"medium": "https://static.tvmaze.com/m.jpg", "original": "https://static.tvmaze.com/o.jpg"}}}]),
            "https://api.tvmaze.com/shows/82/episodebynumber": (200, {"name": "The Kingsroad", "image": {"medium": "https://static.tvmaze.com/e-m.jpg", "original": "https://static.tvmaze.com/e.jpg"}}),
        })
        self.assertEqual(wait_for(provider.search(MediaQuery("video", title="Inception"), "cover", ctx)), [])
        self.assertEqual(http.calls, [])
        results = wait_for(provider.search(MediaQuery("video", title="Game of Thrones", season=1, episode=2), "cover", ctx))
        self.assertEqual([item.ref["url"] for item in results], ["https://static.tvmaze.com/e.jpg", "https://static.tvmaze.com/o.jpg"])
        self.assertEqual(results[0].subtitle, "S01E02 The Kingsroad")

    def test_bangumi_https_images(self):
        provider, ctx, http = provider_ctx("bangumi", {"https://api.bgm.tv/search/subject/%E8%BF%9B%E5%87%BB%E7%9A%84%E5%B7%A8%E4%BA%BA": (200, {"list": [
            {"name": "進撃の巨人", "name_cn": "进击的巨人", "air_date": "2013-04-06",
             "images": {"large": "http://lain.bgm.tv/pic/cover/l/a.jpg", "common": "http://lain.bgm.tv/pic/cover/c/a.jpg"}}]})})
        results = wait_for(provider.search(MediaQuery("video", title="进击的巨人"), "cover", ctx))
        self.assertEqual((results[0].title, results[0].ref["url"]), ("进击的巨人", "https://lain.bgm.tv/pic/cover/l/a.jpg"))


class SubtitleProviderTests(unittest.TestCase):
    def test_opensubtitles_hash_login_and_download(self):
        def download(url, body):
            self.assertEqual(json.loads(body), {"file_id": 99})
            return 200, {"link": "https://dl.opensubtitles.org/file/99", "remaining": 4}
        provider, ctx, http = provider_ctx("opensubtitles", {
            "https://api.opensubtitles.com/api/v1/subtitles": (200, {"data": [{"attributes": {
                "language": "zh-cn", "release": "Inception.2010.1080p.BluRay.x264", "download_count": 1200, "moviehash_match": True,
                "files": [{"file_id": 99, "file_name": "Inception.srt"}], "feature_details": {"title": "Inception", "year": 2010}}}]}),
            "https://api.opensubtitles.com/api/v1/login": (200, {"token": "jwt", "base_url": "vip-api.opensubtitles.com"}),
            "https://vip-api.opensubtitles.com/api/v1/download": download,
            "https://dl.opensubtitles.org/file/99": (200, "1\n00:00:01,000 --> 00:00:02,000\n你好\n".encode("gb18030")),
        }, {"api_key": "key", "username": "u", "password": "p"})
        query = MediaQuery("video", name=VIDEO.name, title="Inception", year="2010", moviehash="8e245d9679d31e12")
        results = wait_for(provider.search(query, "subtitle", ctx))
        sent = params(http.calls[0][1])
        self.assertEqual(sent["moviehash"], "8e245d9679d31e12")
        self.assertEqual(list(sent), sorted(sent))
        self.assertEqual(sent["query"], "inception")
        self.assertTrue(results[0].hash_match)
        self.assertEqual(http.calls[0][2]["Api-Key"], "key")
        fetched = wait_for(provider.fetch(results[0].ref, "subtitle", ctx))
        self.assertEqual((fetched.format, fetched.text), ("srt", "1\n00:00:01,000 --> 00:00:02,000\n你好\n"))
        download_call = next(call for call in http.calls if call[1].endswith("/download"))
        self.assertEqual(download_call[2]["Authorization"], "Bearer jwt")

    def test_assrt_picks_simplified_file_from_archive(self):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as handle:
            handle.writestr("Inception.cht.srt", "1\n00:00:01,000 --> 00:00:02,000\n繁體\n")
            handle.writestr("Inception.chs.ass", "[Script Info]\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
                                                 "Dialogue: 0,0:00:01.50,0:00:03.00,Default,,0,0,0,,{\\an8}你好\\N世界\n")
        provider, ctx, http = provider_ctx("assrt", {
            "https://api.assrt.net/v1/sub/search": (200, {"status": 0, "sub": {"subs": [{"id": 5, "native_name": "盗梦空间", "videoname": "Inception.2010",
                                                                                        "lang": {"desc": "简体", "langlist": {"langchs": True}}}]}}),
            "https://api.assrt.net/v1/sub/detail": (200, {"status": 0, "sub": {"subs": [{"url": "https://file.assrt.net/5.zip", "filename": "5.zip"}]}}),
            "https://file.assrt.net/5.zip": (200, archive.getvalue()),
        }, {"token": "t"})
        results = wait_for(provider.search(VIDEO, "subtitle", ctx))
        self.assertEqual((results[0].title, results[0].language), ("盗梦空间", "zh-CN"))
        self.assertEqual(params(http.calls[0][1])["is_file"], "1")
        fetched = wait_for(provider.fetch(results[0].ref, "subtitle", ctx))
        self.assertEqual(fetched.name, "Inception.chs.ass")
        self.assertEqual(fetched.text, "1\n00:00:01,500 --> 00:00:03,000\n你好\n世界\n")

    def test_assrt_token_error(self):
        provider, ctx, _ = provider_ctx("assrt", {"https://api.assrt.net/v1/sub/search": (200, {"status": 101})}, {"token": "t"})
        with self.assertRaises(ProviderError) as caught:
            wait_for(provider.search(VIDEO, "subtitle", ctx))
        self.assertIn("Token", str(caught.exception))


class TextTests(unittest.TestCase):
    def test_decode_and_detect(self):
        self.assertEqual(media_text.decode("中文".encode("gb18030")), "中文")
        self.assertEqual(media_text.decode("﻿a".encode("utf-8")), "a")
        self.assertEqual(media_text.decode("字幕".encode("utf-16")), "字幕")
        self.assertEqual(media_text.detect("WEBVTT\n\n00:01.000 --> 00:02.000\nx"), "vtt")
        self.assertEqual(media_text.detect("1\n00:00:01,000 --> 00:00:02,000\nx"), "srt")
        self.assertEqual(media_text.detect("[00:01.00]a\n[00:02.00]b"), "lrc")
        self.assertIsNone(media_text.detect("just text"))

    def test_rejects_rar_and_unknown(self):
        with self.assertRaises(ProviderError):
            media_text.normalize_subtitle(b"Rar!\x1a\x07\x00rest")
        with self.assertRaises(ProviderError):
            media_text.normalize_subtitle(b"<html>login</html>")

    def test_preview_skips_metadata(self):
        self.assertEqual(media_text.preview("[ti:晴天]\n[ar:周杰伦]\n[00:01.00]第一句\n[00:02.00]第二句", 1), "第一句")


class QueryTests(unittest.TestCase):
    def test_video_names(self):
        self.assertEqual(media_query.video_from_name("Inception.2010.1080p.BluRay.x264-SPARKS.mkv"), ("Inception", "2010", None, None))
        self.assertEqual(media_query.video_from_name("[字幕组] Game.of.Thrones.S01E02.720p.mkv"), ("Game of Thrones", "", 1, 2))
        self.assertEqual(media_query.video_from_name("1917.2019.2160p.mkv"), ("1917", "2019", None, None))
        self.assertEqual(media_query.video_from_name("流浪地球 第03集.mp4")[3], 3)

    def test_audio_names_and_tags(self):
        self.assertEqual(media_query.audio_from_name("03. 晴天 - 周杰伦.flac"), ("晴天", "周杰伦"))
        query = media_query.build("audio", "a/03. 晴天 - 周杰伦.flac", 10, {"title": "晴天", "artist": "Jay Chou", "duration": 269.5})
        self.assertEqual((query.title, query.artist, query.duration), ("晴天", "Jay Chou", 269.5))
        query = media_query.build("audio", "a/x.mp3", 10, {}, {"title": "  新歌名 ", "season": "bad", "languages": ["en", "../x"]})
        self.assertEqual((query.title, query.languages), ("新歌名", ("en",)))

    def test_score(self):
        query = MediaQuery("audio", title="晴天", artist="周杰伦", duration=269)
        from tgdrive.media.providers.base import Candidate
        exact = Candidate("lyrics", "晴天", {}, duration=270)
        other = Candidate("lyrics", "晴天 (Live)", {}, duration=300)
        self.assertGreater(score(query, exact, artist="周杰伦"), score(query, other, artist="其他"))
        self.assertEqual(similarity("Ｈｅｌｌｏ， World", "hello world"), 1.0)


class RegistryTests(unittest.TestCase):
    def test_descriptions_are_complete(self):
        for provider in registry().values():
            described = provider.describe()
            self.assertTrue(described["name"] and described["description"], provider.id)
            self.assertTrue(described["capabilities"] and described["media"], provider.id)
            if any(field["required"] for field in described["fields"]):
                self.assertTrue(described["guide"], provider.id)
            if not provider.official:
                self.assertTrue(provider.notice, provider.id)


# ---- 媒体元数据服务：文件信息记录、提供者配置与密钥加密、在线查找候选的令牌绑定、歌词／字幕保存与私密空间授权 ----

class MediaServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.bob = self.app.accounts.create_user("bob@example.com", "bob password")
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.http = FakeHttp()
        self.app.media.http = self.http
        self.auth = self.wait(self.client.login("user", "alice@example.com", "alice password"))
        self.admin = self.wait(self.client.login("admin", "admin@example.com", "admin password"))

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def wait(self, coroutine):
        return asyncio.run(coroutine)

    def call(self, method, path, body=None, auth=None):
        data = b"" if body is None else json.dumps(body, ensure_ascii=False).encode()
        status, headers, raw = self.wait(self.client.request(method, path, data, auth if auth is not None else self.auth))
        try:
            return status, json.loads(raw), headers
        except ValueError:
            return status, raw, headers

    def put(self, key, data, content_type="audio/mpeg"):
        return self.wait(self.app.objects.put_object(self.scope, key, data, len(data), content_type))

    def enable(self, **providers):
        status, body, _ = self.call("POST", "/api/admin/v1/media/providers",
                                    {"providers": {key: {"enabled": value} for key, value in providers.items()}}, self.admin)
        self.assertEqual(status, 200, body)
        return body

    # ---------- 文件元数据 ----------

    def test_info_records_tags_per_content_and_serves_embedded_lyrics(self):
        info = self.put("音乐/晴天.mp3", song())
        status, body, _ = self.call("GET", "/api/user/v1/media/info?path=" + quote("音乐/晴天.mp3"))
        self.assertEqual(status, 200, body)
        # 首次解析只记字段，不把内置歌词另存为资源；没有保存的歌词时给出内置歌词作为回退。
        self.assertEqual((body["kind"], body["title"], body["artist"], body["lyrics"], body["embedded_lyrics"]["synced"]), ("audio", "晴天", "周杰伦", None, True))
        self.assertGreater(body["duration"], 0)
        self.assertEqual(body["providers"]["lyrics"], [{"id": "lrclib", "name": "LRCLIB"}])
        row = self.app.metadata.db.execute("SELECT title, lyrics FROM media_info WHERE blob_uuid=?", (info.blob_uuid,)).fetchone()
        self.assertEqual((row["title"], row["lyrics"]), ("晴天", 2))
        status, text, headers = self.call("GET", f"/api/user/v1/media/lyrics?path={quote('音乐/晴天.mp3')}&etag={info.etag}")
        self.assertEqual(status, 200)
        self.assertIn("故事的小黄花", text.decode())
        self.assertEqual(headers["cache-control"], "no-store")
        status, _, _ = self.call("GET", f"/api/user/v1/media/lyrics?path={quote('音乐/晴天.mp3')}&etag=stale")
        self.assertEqual(status, 400)
        # 只有音视频有媒体信息；别人的文件读不到。
        self.put("文档/a.txt", b"hello", "text/plain")
        self.assertEqual(self.call("GET", "/api/user/v1/media/info?path=" + quote("文档/a.txt"))[0], 400)
        bob = self.wait(self.client.login("user", "bob@example.com", "bob password"))
        self.assertEqual(self.call("GET", "/api/user/v1/media/info?path=" + quote("音乐/晴天.mp3"), auth=bob)[0], 404)

    def test_disabling_lookup_provider_keeps_initialized_metadata(self):
        self.put("音乐/晴天.mp3", song())
        self.enable(embedded=False)
        status, body, _ = self.call("GET", "/api/user/v1/media/info?path=" + quote("音乐/晴天.mp3"))
        self.assertEqual(status, 200)
        self.assertEqual((body["title"], body["embedded_lyrics"]["synced"], body["embedded"]), ("晴天", True, True))
        # 关闭在线「内置数据」来源不影响播放回退读取文件自带的歌词。
        info = self.app.objects.head_object(self.scope, "音乐/晴天.mp3")
        status, text, _ = self.call("GET", f"/api/user/v1/media/lyrics?path={quote('音乐/晴天.mp3')}&etag={info.etag}")
        self.assertEqual(status, 200)
        self.assertIn("故事的小黄花", text.decode())

    # ---------- 配置 ----------

    def test_provider_settings_require_admin_and_encrypt_secrets(self):
        self.assertEqual(self.call("GET", "/api/admin/v1/media/providers", auth=self.auth)[0], 403)
        status, body, _ = self.call("POST", "/api/admin/v1/media/providers", {"providers": {"tmdb": {"enabled": True}}}, self.admin)
        self.assertEqual(status, 400)
        self.assertIn("API 读访问令牌", body["error"]["message"])
        body = self.enable()
        status, body, _ = self.call("POST", "/api/admin/v1/media/providers",
                                    {"providers": {"tmdb": {"enabled": True, "config": {"token": "secret-token-value", "language": "zh-TW"}}}}, self.admin)
        self.assertEqual(status, 200, body)
        tmdb = next(item for item in body["providers"] if item["id"] == "tmdb")
        self.assertEqual((tmdb["enabled"], tmdb["secrets"], tmdb["config"], tmdb["missing"]), (True, {"token": True}, {"language": "zh-TW"}, []))
        self.assertNotIn("secret-token-value", json.dumps(body))
        stored = self.app.metadata.db.execute("SELECT value FROM settings WHERE key='media.secret.tmdb.token'").fetchone()["value"]
        self.assertNotIn("secret-token-value", stored)
        self.app.keystore.rotate("encryption passphrase", "another encryption passphrase")
        self.assertEqual(self.app.media.config_of(self.app.media.providers["tmdb"])["token"], "secret-token-value")
        audit = self.app.metadata.db.execute("SELECT detail FROM audit_log WHERE action='media.providers.update' ORDER BY id DESC LIMIT 1").fetchone()
        self.assertNotIn("secret-token-value", audit["detail"])
        # 清除必填密钥时不能保持启用。
        status, body, _ = self.call("POST", "/api/admin/v1/media/providers", {"providers": {"tmdb": {"clear": ["token"]}}}, self.admin)
        self.assertEqual(status, 400)
        status, body, _ = self.call("POST", "/api/admin/v1/media/providers", {"providers": {"tmdb": {"enabled": False, "clear": ["token"]}}}, self.admin)
        self.assertEqual(status, 200)
        self.assertEqual(next(item for item in body["providers"] if item["id"] == "tmdb")["secrets"], {"token": False})

    def test_provider_test_reports_errors_without_raising(self):
        self.http.add("https://lrclib.net/api/search", (200, []))
        status, body, _ = self.call("POST", "/api/admin/v1/media/providers/lrclib/test", {}, self.admin)
        self.assertEqual((status, body["ok"]), (200, True))
        self.http.add("https://lrclib.net/api/search", ProviderError("连接 lrclib.net 超时"))
        status, body, _ = self.call("POST", "/api/admin/v1/media/providers/lrclib/test", {}, self.admin)
        self.assertEqual((status, body), (200, {"ok": False, "message": "连接 lrclib.net 超时"}))
        status, body, _ = self.call("POST", "/api/admin/v1/media/providers/tmdb/test", {}, self.admin)
        self.assertFalse(body["ok"])

    # ---------- 查找、读取与保存 ----------

    def lrclib(self):
        self.http.add("https://lrclib.net/api/search", (200, [
            {"id": 7, "trackName": "晴天", "artistName": "周杰伦", "albumName": "叶惠美", "duration": 269.0,
             "syncedLyrics": "[00:29.00]故事的小黄花\n[00:32.00]从出生那年就飘着", "plainLyrics": "故事的小黄花"},
            {"id": 8, "trackName": "晴天 (Live)", "artistName": "其他人", "duration": 100.0, "plainLyrics": "别的歌词"},
        ]))

    def test_lookup_save_and_conflict(self):
        self.lrclib()
        self.http.add("https://music.163.com/api/cloudsearch/pc", ProviderError("接口暂时不可用（HTTP 503）"))
        self.enable(netease=True)
        self.put("音乐/晴天.mp3", id3([("TIT2", b"\x03\xe6\x99\xb4\xe5\xa4\xa9"), ("TPE1", "周杰伦".encode("utf-16").join((b"\x01", b"")))]) + mpeg_frames(20))
        status, body, _ = self.call("POST", "/api/user/v1/media/lookup", {"path": "音乐/晴天.mp3", "want": "lyrics"})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["query"]["title"], "晴天")
        statuses = {item["id"]: item for item in body["providers"]}
        self.assertEqual(statuses["lrclib"]["count"], 2)
        self.assertEqual(statuses["netease"]["error"], "接口暂时不可用（HTTP 503）")
        first = body["candidates"][0]
        self.assertEqual((first["provider"], first["title"], first["synced"]), ("lrclib", "晴天", True))
        self.assertGreater(first["score"], body["candidates"][1]["score"])
        self.assertNotIn("text", first)
        # 发出的查询只含歌名与歌手。
        sent = next(url for provider, _, url, _, _ in self.http.calls if provider == "lrclib")
        self.assertIn("track_name=", sent)
        self.assertIn("artist_name=", sent)

        status, fetched, _ = self.call("POST", "/api/user/v1/media/fetch", {"path": "音乐/晴天.mp3", "token": first["token"]})
        self.assertEqual((status, fetched["format"]), (200, "lrc"))
        status, saved, _ = self.call("POST", "/api/user/v1/media/save", {"path": "音乐/晴天.mp3", "token": first["token"], "overwrite": True})
        self.assertEqual(status, 201, saved)
        self.assertTrue(saved["path"].startswith("metadata:"))
        self.assertFalse(saved["replaced"])
        status, assets, _ = self.call("GET", "/api/user/v1/preview-assets?path=" + quote("音乐/晴天.mp3"))
        self.assertEqual([item["kind"] for item in assets], ["lyrics"])
        status, body, _ = self.call("POST", "/api/user/v1/media/save", {"path": "音乐/晴天.mp3", "token": first["token"]})
        self.assertEqual((status, body["error"]["code"]), (409, "asset_exists"))
        status, saved, _ = self.call("POST", "/api/user/v1/media/save", {"path": "音乐/晴天.mp3", "token": first["token"], "overwrite": True})
        self.assertEqual((status, saved["replaced"]), (201, True))
        audit = self.app.metadata.db.execute("SELECT detail FROM audit_log WHERE action='media.save' ORDER BY id DESC LIMIT 1").fetchone()
        self.assertEqual(json.loads(audit["detail"]), {"provider": "lrclib", "format": "lrc", "replaced": True})
        status, body, _ = self.call("POST", "/api/user/v1/media/save", {"path": "音乐/晴天.mp3", "token": first["token"], "language": "../x"})
        self.assertEqual(status, 400)

    def test_tokens_are_bound_to_owner_and_version(self):
        self.lrclib()
        self.put("音乐/晴天.mp3", song())
        status, body, _ = self.call("POST", "/api/user/v1/media/lookup", {"path": "音乐/晴天.mp3", "want": "lyrics"})
        token = next(item["token"] for item in body["candidates"] if item["provider"] == "lrclib")
        bob_scope = Scope(self.bob.bucket_id)
        self.wait(self.app.objects.put_object(bob_scope, "音乐/晴天.mp3", song(), len(song()), "audio/mpeg"))
        bob = self.wait(self.client.login("user", "bob@example.com", "bob password"))
        status, body, _ = self.call("POST", "/api/user/v1/media/save", {"path": "音乐/晴天.mp3", "token": token}, bob)
        self.assertEqual(status, 400)
        self.put("音乐/晴天.mp3", song(title="晴天（新版）"))
        status, body, _ = self.call("POST", "/api/user/v1/media/save", {"path": "音乐/晴天.mp3", "token": token})
        self.assertEqual(status, 400)
        self.assertIn("文件已变化", body["error"]["message"])
        status, body, _ = self.call("POST", "/api/user/v1/media/fetch", {"path": "音乐/晴天.mp3", "token": "made-up"})
        self.assertEqual(status, 400)

    def test_cover_candidates_and_preview_via_server(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
        self.http.add("https://itunes.apple.com/search", (200, {"results": [
            {"trackName": "晴天", "artistName": "周杰伦", "collectionName": "叶惠美", "releaseDate": "2003-07-31T07:00:00Z",
             "artworkUrl100": "https://is1.mzstatic.com/image/thumb/a/100x100bb.jpg", "trackTimeMillis": 269000}]}))
        self.http.add("https://is1.mzstatic.com/image/thumb/a/240x240bb.jpg", (200, png))
        self.http.add("https://is1.mzstatic.com/image/thumb/a/1200x1200bb.jpg", (200, b"not an image"))
        self.enable(musicbrainz=False)
        self.put("音乐/晴天.mp3", song())
        status, body, _ = self.call("POST", "/api/user/v1/media/lookup", {"path": "音乐/晴天.mp3", "want": "cover"})
        self.assertEqual(status, 200, body)
        candidate = next(item for item in body["candidates"] if item["provider"] == "itunes")
        self.assertTrue(candidate["has_preview_image"])
        status, data, headers = self.call("GET", f"/api/user/v1/media/preview?path={quote('音乐/晴天.mp3')}&token={candidate['token']}")
        self.assertEqual((status, headers["content-type"]), (200, "image/png"))
        self.assertEqual(data, png)
        status, body, _ = self.call("POST", "/api/user/v1/media/fetch", {"path": "音乐/晴天.mp3", "token": candidate["token"]})
        self.assertEqual(status, 400)
        self.assertIn("不是受支持的图片", body["error"]["message"])
        status, body, _ = self.call("POST", "/api/user/v1/media/save", {"path": "音乐/晴天.mp3", "token": candidate["token"]})
        self.assertEqual(status, 400)

    def test_video_cover_filters_unrelated_results(self):
        self.http.add("https://movie.douban.com/j/subject_suggest", (200, [
            {"title": "盗梦空间", "sub_title": "Inception", "year": "2010", "type": "movie", "img": "https://img9.doubanio.com/view/photo/s_ratio_poster/public/a.jpg"},
            {"title": "完全无关的片子", "sub_title": "", "year": "1999", "type": "movie", "img": "https://img9.doubanio.com/view/photo/s_ratio_poster/public/b.jpg"}]))
        data = b"\x00\x00\x00\x18ftypisom" + b"\x00" * 64
        self.put("视频/盗梦空间.Inception.2010.1080p.mp4", data, "video/mp4")
        status, body, _ = self.call("POST", "/api/user/v1/media/lookup", {"path": "视频/盗梦空间.Inception.2010.1080p.mp4", "want": "cover", "providers": ["douban"]})
        self.assertEqual(status, 200, body)
        self.assertEqual([item["title"] for item in body["candidates"]], ["盗梦空间"])
        self.assertEqual(body["providers"], [{"id": "douban", "name": "豆瓣电影", "official": False, "count": 1, "error": None}])

    def test_embedded_cover_endpoint(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 40
        picture = b"\x00image/png\x00\x03\x00" + png
        info = self.put("音乐/有封面.mp3", id3([("APIC", picture), ("TIT2", b"\x03Song")]) + mpeg_frames(4))
        status, data, headers = self.call("GET", f"/api/user/v1/media/cover?path={quote('音乐/有封面.mp3')}&etag={info.etag}")
        self.assertEqual((status, headers["content-type"], data), (200, "image/png", png))
        info = self.put("音乐/无封面.mp3", song())
        self.assertEqual(self.call("GET", f"/api/user/v1/media/cover?path={quote('音乐/无封面.mp3')}&etag={info.etag}")[0], 404)

    def test_commit_records_metadata_in_background(self):
        async def scenario():
            self.app.media.COMMIT_DELAY = 0
            self.app.media.start()
            data = song(title="后台记录")
            info = await self.app.objects.put_object(self.scope, "音乐/后台.mp3", data, len(data), "audio/mpeg")
            for _ in range(50):
                row = self.app.metadata.db.execute("SELECT title FROM media_info WHERE blob_uuid=?", (info.blob_uuid,)).fetchone()
                if row:
                    break
                await asyncio.sleep(0.02)
            await self.app.media.stop()
            return row
        row = self.wait(scenario())
        self.assertEqual(row["title"], "后台记录")

    def test_locked_system_does_not_postpone_pending_metadata(self):
        async def scenario():
            data = song(title="锁定后")
            info = await self.app.objects.put_object(self.scope, "音乐/锁定后.mp3", data, len(data), "audio/mpeg")
            kek = self.app.keystore._kek
            self.app.keystore.lock()
            self.app.media.start()
            await asyncio.sleep(0.1)
            row = self.app.metadata.db.execute("SELECT state,retry_at FROM file_metadata WHERE id=?", (info.metadata_id,)).fetchone()
            self.app.keystore._kek = kek
            await self.app.media.stop()
            return row
        row = self.wait(scenario())
        # 锁定期间不碰待解析的记录：不能被记成「稍后重试」并推迟。
        self.assertEqual((row["state"], row["retry_at"]), ("pending", 0))

    def test_lookup_rate_limit(self):
        self.lrclib()
        self.put("音乐/晴天.mp3", song())
        self.app.media.LOOKUP_PER_MINUTE = 2
        for _ in range(2):
            self.assertEqual(self.call("POST", "/api/user/v1/media/lookup", {"path": "音乐/晴天.mp3", "want": "lyrics"})[0], 200)
        status, body, _ = self.call("POST", "/api/user/v1/media/lookup", {"path": "音乐/晴天.mp3", "want": "lyrics"})
        self.assertEqual(status, 400)
        self.assertIn("太频繁", body["error"]["message"])

    def test_subtitle_needs_video(self):
        self.put("音乐/晴天.mp3", song())
        status, _, _ = self.call("POST", "/api/user/v1/media/lookup", {"path": "音乐/晴天.mp3", "want": "subtitle"})
        self.assertEqual(status, 400)

    # ---------- 私密空间 ----------

    def test_private_space_requires_unlock(self):
        self.lrclib()
        data = song()
        self.wait(self.app.objects.put_object(Scope(self.alice.bucket_id, private_access=True), PRIVATE_PREFIX + "音乐/晴天.mp3", data, len(data), "audio/mpeg"))
        path = quote(PRIVATE_PREFIX + "音乐/晴天.mp3")
        status, body, _ = self.call("GET", f"/api/user/v1/private/media/info?path={path}")
        self.assertIn(status, (403, 423), body)
        status, body, _ = self.call("POST", "/api/user/v1/private/unlock", {"password": "alice password"})
        self.assertEqual(status, 200, body)
        self.auth = {**self.auth, "x-private-access": body["access"]}
        status, body, _ = self.call("GET", f"/api/user/v1/private/media/info?path={path}")
        self.assertEqual((status, body["title"]), (200, "晴天"))
        status, body, _ = self.call("POST", "/api/user/v1/private/media/lookup", {"path": PRIVATE_PREFIX + "音乐/晴天.mp3", "want": "lyrics"})
        self.assertEqual(status, 200, body)
        token = next(item["token"] for item in body["candidates"] if item["provider"] == "lrclib")
        status, saved, _ = self.call("POST", "/api/user/v1/private/media/save", {"path": PRIVATE_PREFIX + "音乐/晴天.mp3", "token": token, "overwrite": True})
        self.assertEqual(status, 201, saved)
        self.assertTrue(saved["path"].startswith("metadata:"))
        # 普通接口不能访问私密文件。
        self.assertNotEqual(self.call("GET", f"/api/user/v1/media/info?path={path}")[0], 200)


class MovieHashTests(unittest.TestCase):
    def test_matches_reference_algorithm(self):
        from tgdrive.media.service import FileAccess, MediaService
        data = bytes(range(256)) * 1024
        chunk = 65536

        class Info:
            size = len(data)

        class File:
            info = Info()

            async def read(self, start, end):
                return data[start:end]

        expected = len(data)
        for part in (data[:chunk], data[-chunk:]):
            expected += sum(struct.unpack(f"<{chunk // 8}Q", part))
        value = asyncio.run(MediaService._moviehash(None, File()))
        self.assertEqual(value, f"{expected & 0xFFFFFFFFFFFFFFFF:016x}")
        self.assertTrue(FileAccess)


class BestCoverTests(unittest.IsolatedAsyncioTestCase):
    """文件助手生成封面时的在线查找：只用替身，不访问网络或数据库。"""

    async def test_takes_first_matching_candidate_and_skips_weak_ones(self):
        from types import SimpleNamespace
        from unittest.mock import AsyncMock

        from tgdrive.media.service import MediaService
        service = MediaService.__new__(MediaService)
        info = SimpleNamespace(key="a.mp3", etag="e")
        good, weak = (SimpleNamespace(provider="itunes", ref={}, score=score, hash_match=False) for score in (0.8, 0.3))
        service.collect = AsyncMock(return_value=(info, None, [good, weak], []))
        service._fetch = AsyncMock(side_effect=[ValueError("坏图"), SimpleNamespace(data=b"jpeg")])
        scope = SimpleNamespace(bucket_id=1)
        self.assertIsNone(await service.best_cover(scope, "a.mp3"), "第一张读取失败、其余匹配度不足时不采用")
        self.assertEqual(service.collect.await_args.kwargs, {"skip": ("embedded",), "throttle": False})
        service.collect = AsyncMock(return_value=(info, None, [good], []))
        self.assertEqual(await service.best_cover(scope, "a.mp3"), b"jpeg")
