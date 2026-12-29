"""文件元信息与按封面整理：解析、未知状态、分页、权限以及查询后移入回收站。"""

import json
from unittest import mock

from tests.test_assistant import AssistantCase, answer, call
from tests.test_assistant_actions import ActionHelpers
from tests.test_media_tags import id3, mpeg_frames
from tgdrive.assistant.tools import ToolContext, ToolError, get_file_info, list_folder, search_files
from tgdrive.errors import NotFoundError
from tgdrive.objects import PRIVATE_PREFIX, Scope

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64


def song():
    return id3([("TIT2", b"\x03" + "晴天".encode()), ("TPE1", b"\x03" + "周杰伦".encode()),
                ("TALB", b"\x03" + "叶惠美".encode()), ("USLT", b"\x03chi\x00" + "歌词".encode()),
                ("APIC", b"\x03image/png\x00\x03\x00" + PNG)]) + mpeg_frames(20)


class FileInfoTests(AssistantCase):
    def test_exact_paths_and_long_filename_alternatives(self):
        async def run():
            ctx = self.context("图片/")
            names = [f"{i:012x}" for i in range(10)]
            paths = [f"/图片/AI图片/{name}.png" for name in names]
            for path in paths + ["/图片/另一个目录/000000000000.png", "/图片/AI图片/000000000000xpng"]:
                await self.put(path[1:], PNG)
            pattern = "^(" + "|".join(names) + r")\.png$"
            found = await search_files(ctx, {"path": "/图片/AI图片/", "regex": pattern})
            self.assertEqual([item["path"] for item in found.result["files"]], paths)
            args = {"paths": paths + paths[:1], "limit": 6}
            first = (await search_files(ctx, args)).result
            second = (await search_files(ctx, {**args, "cursor": first["next_cursor"]})).result
            self.assertEqual([item["path"] for item in first["files"] + second["files"]], paths)
            self.assertIsNone(second["next_cursor"])
            for invalid in ([], ["/图片/"], ["/其他/a.png"], paths * 3, [""]):
                with self.assertRaises(ToolError):
                    await search_files(ctx, {"paths": invalid})
            with self.assertRaisesRegex(ToolError, "paths"):
                await search_files(ctx, {"regex": pattern.replace("000000000000", ".*")})
        self.run_async(run())

    def tearDown(self):
        super().tearDown()

    def context(self, root="", **extra):
        return ToolContext(self.alice.id, self.alice.bucket_id, root, self.app.objects, None, "files", root,
                           {}, {}, media=self.app.media, read_only=True, **extra)

    def test_media_tags_cover_and_registered_resource_references(self):
        async def run():
            await self.put("音乐/晴天.mp3", song())
            await self.put("音乐/晴天.lrc", b"[00:01.00]lyrics")
            await self.put("音乐/晴天.zh.srt", b"subtitle")
            await self.put("音乐/晴天.other-song.srt", b"unrelated")
            taint = mock.Mock()
            with mock.patch.object(self.app.media.http, "request", new_callable=mock.AsyncMock) as request:
                info = (await get_file_info(self.context(taint=taint), {"path": "/音乐/晴天.mp3"})).result
            self.assertEqual((info["name"], info["file_kind"], info["has_cover"]), ("晴天.mp3", "audio", False))
            media = info["media"]
            self.assertEqual((media["status"], media["title"], media["artist"], media["album"]),
                             ("ready", "晴天", "周杰伦", "叶惠美"))
            self.assertGreater(media["duration"], 0)
            self.assertTrue(media["embedded_cover"])
            self.assertEqual(media["embedded_lyrics"], {"present": True, "synced": False})
            self.assertEqual(media["lyrics_files"], [], "首次解析不另存内置歌词，播放时直接回退读取")
            self.assertEqual(media["subtitle_files"], [], "同目录文件不会自动登记为元数据")
            self.assertNotIn("text", media["embedded_lyrics"])
            request.assert_not_called()
            taint.assert_called_once_with("读取过文件元数据")
        self.run_async(run())

    async def photos(self):
        for name in ("a", "b", "c", "d"):
            await self.put(f"照片/{name}.jpg", name.encode())
        scope = Scope(self.alice.bucket_id)
        await self.app.objects.set_thumbnail(scope, "照片/a.jpg", PNG, "thumb")
        await self.app.objects.set_thumbnail(scope, "照片/d.jpg", PNG, "grid")
        await self.app.objects.set_thumbnail(scope, "照片/b.jpg", None, "none")
        self.app.objects.set_media_size(scope, "照片/a.jpg", self.app.objects.head_object(scope, "照片/a.jpg").etag, 320, 240)

    def test_cover_filters_page_without_reading_contents(self):
        async def run():
            await self.photos()
            ctx = self.context("照片/")
            with mock.patch.object(self.app.engine, "stream", side_effect=AssertionError("索引查询不应读取内容")):
                detail = (await get_file_info(ctx, {"path": "a.jpg", "include_media": False})).result
                self.assertTrue(detail["has_cover"])
                self.assertTrue(detail["has_thumbnail"])
                partial = (await get_file_info(ctx, {"path": "d.jpg", "include_media": False})).result
                self.assertFalse(partial["has_cover"], "小图最后写，只有网格图说明没有保存完")
                self.assertEqual(detail["dimensions"], {"width": 320, "height": 240})
                self.assertEqual(detail["media"]["status"], "not_requested")
                first = (await search_files(ctx, {"kind": "image", "has_cover": False, "limit": 1})).result
                second = (await search_files(ctx, {"has_cover": False, "limit": 1, "cursor": first["next_cursor"]})).result
                third = (await search_files(ctx, {"has_cover": False, "limit": 1, "cursor": second["next_cursor"]})).result
                self.assertEqual([page["files"][0]["name"] for page in (first, second, third)], ["b.jpg", "c.jpg", "d.jpg"])
                self.assertIsNone(third["next_cursor"])
                self.assertEqual(first["files"][0]["thumbnail_status"], "unavailable")
                first = (await list_folder(ctx, {"has_cover": False, "limit": 2})).result
                second = (await list_folder(ctx, {"has_cover": False, "limit": 2, "cursor": first["next_cursor"]})).result
                self.assertEqual([item["name"] for page in (first, second) for item in page["files"]], ["b.jpg", "c.jpg", "d.jpg"])
                present = (await search_files(ctx, {"has_cover": True})).result
                self.assertEqual([item["name"] for item in present["files"]], ["a.jpg"])
                # 不存在的目录与空目录区分开，并提示按名称查找（模型常凭名称猜路径）。
                missing = (await list_folder(ctx, {"path": "不存在的相册"})).result
                self.assertIs(missing["exists"], False)
                self.assertIn("search_files", missing["note"])
                self.assertNotIn("exists", (await list_folder(ctx, {})).result)
        self.run_async(run())

    def test_legacy_cover_counts_and_none_does_not(self):
        async def run():
            await self.photos()
            blob = self.app.objects.head_object(Scope(self.alice.bucket_id), "照片/c.jpg").blob_uuid
            with self.app.metadata.transaction() as db:
                db.execute("INSERT INTO thumbnail_legacy(blob_uuid,data) VALUES(?,?)", (blob, PNG))
            found = (await search_files(self.context("照片/"), {"has_cover": True})).result["files"]
            self.assertEqual([item["name"] for item in found], ["a.jpg", "c.jpg"])
        self.run_async(run())

    def test_scope_and_private_area_are_preserved(self):
        async def run():
            await self.put("许可/a.jpg", b"a")
            await self.put("别处/b.jpg", b"b")
            await self.put(PRIVATE_PREFIX + "音乐/晴天.mp3", song())
            bob = self.app.accounts.create_user("bob@example.com", "bob password")
            await self.app.objects.put_object(Scope(bob.bucket_id), "许可/bob.jpg", PNG)
            ctx = self.context("许可/")
            found = (await search_files(ctx, {"has_cover": False})).result["files"]
            self.assertEqual([item["path"] for item in found], ["/许可/a.jpg"])
            with self.assertRaises(ToolError):
                await get_file_info(ctx, {"path": "/别处/b.jpg"})
            with self.assertRaises(ToolError):
                await search_files(ctx, {"path": "/.tgdrive/private/", "has_cover": False})
            ctx = self.context(PRIVATE_PREFIX, base=PRIVATE_PREFIX, authorize=lambda: None)
            found = (await search_files(ctx, {"has_cover": False})).result["files"]
            self.assertEqual([item["path"] for item in found], ["私密:/音乐/晴天.mp3"])
            exact = await search_files(ctx, {"paths": ["/音乐/晴天.mp3"]})
            self.assertEqual(exact.result["files"], found)
            info = (await get_file_info(ctx, {"path": "/音乐/晴天.mp3"})).result
            self.assertEqual(info["media"]["artist"], "周杰伦")
            self.assertNotIn(".tgdrive", json.dumps(info, ensure_ascii=False))
        self.run_async(run())

    def test_failed_unsupported_and_disabled_embedded_metadata_stay_unknown(self):
        async def run():
            await self.put("song.mp3", song())
            ctx = self.context()
            for response, status in ((OSError("temporary"), "unavailable"), ({"container": None}, "unsupported"),
                                     ({"container": "mp3", "embedded": False}, "ready")):
                options = {"side_effect": response} if isinstance(response, Exception) else {"return_value": response}
                with mock.patch.object(self.app.media, "info", new=mock.AsyncMock(**options)):
                    info = (await get_file_info(ctx, {"path": "song.mp3"})).result
                self.assertEqual(info["media"]["status"], status)
                self.assertIsNone(info["media"]["embedded_cover"])
                self.assertIsNone(info["media"]["embedded_lyrics"])
            for tool, args in ((search_files, {"has_cover": "false"}), (list_folder, {"has_cover": 0}),
                               (get_file_info, {"path": "song.mp3", "include_media": "false"})):
                with self.assertRaises(ToolError):
                    await tool(ctx, args)
        self.run_async(run())

    def test_version_and_authorization_rechecked_after_media_read(self):
        async def run():
            key = PRIVATE_PREFIX + "song.mp3"
            await self.put(key, song())
            allowed = True

            def authorize():
                if not allowed:
                    raise PermissionError("已锁定")

            ctx = self.context(PRIVATE_PREFIX, base=PRIVATE_PREFIX, authorize=authorize)
            original = self.app.media.info

            async def revoke(*args):
                nonlocal allowed
                info = await original(*args)
                allowed = False
                return info

            with mock.patch.object(self.app.media, "info", side_effect=revoke):
                with self.assertRaises(PermissionError):
                    await get_file_info(ctx, {"path": "/song.mp3"})
            allowed = True

            async def replace(*args):
                info = await original(*args)
                await self.put(key, id3([("TIT2", b"\x03changed")]) + mpeg_frames(10))
                return info

            with mock.patch.object(self.app.media, "info", side_effect=replace):
                with self.assertRaisesRegex(ToolError, "文件内容已变化"):
                    await get_file_info(ctx, {"path": "/song.mp3"})
        self.run_async(run())


class FileInfoFlowTests(ActionHelpers, AssistantCase):
    def test_rename_only_referenced_images(self):
        async def run():
            await self.setup_assistant()
            paths = ["/图片/AI图片/a[1].png", "/图片/AI图片/b+2.png"]
            other = "图片/AI图片/子目录/a[1].png"
            for path in paths + ["/" + other]:
                await self.put(path[1:], PNG)
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user, "图片/")
            mapping = [{"from": path, "to": f"新图{i}.png"} for i, path in enumerate(paths)]
            self.model.replies = [call("search_files", paths=paths), call("propose_rename", mapping=mapping), answer("等待确认。")]
            await self.send(user, conversation, "这几个也改名", mentions=paths)
            tools = await self.tool_results(user, conversation)
            self.assertIn("search_files(paths=", self.model.calls[0]["system"])
            self.assertEqual([item["path"] for item in tools[0]["result"]["files"]], paths)
            status, done = await self.confirm(user, tools[1]["result"]["action_id"])
            self.assertEqual((status, done["result"]["ok"]), (200, 2))
            for key in (other, "图片/AI图片/新图0.png", "图片/AI图片/新图1.png"):
                self.assertIsNotNone(self.app.objects.head_object(Scope(self.alice.bucket_id), key))
        self.run_async(run())

    def tearDown(self):
        super().tearDown()

    def test_find_without_cover_then_confirm_trash(self):
        async def run():
            await self.setup_assistant()
            for name in ("covered", "missing", "failed"):
                await self.put(f"照片/{name}.jpg", name.encode())
            scope = Scope(self.alice.bucket_id)
            await self.app.objects.set_thumbnail(scope, "照片/covered.jpg", PNG, "thumb")
            await self.app.objects.set_thumbnail(scope, "照片/failed.jpg", None, "none")
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user, "照片/")
            self.model.replies = [call("search_files", kind="image", has_cover=False),
                                  call("get_file_info", path="/照片/missing.jpg", include_media=False),
                                  call("propose_trash", paths=["/照片/failed.jpg", "/照片/missing.jpg"]), answer("等待确认。")]
            status, _ = await self.send(user, conversation, "删除这个文件夹里没有封面的图片")
            self.assertEqual(status, 201)
            tools = await self.tool_results(user, conversation)
            self.assertTrue(all(item["status"] == "ok" for item in tools), tools)
            self.assertEqual([item["name"] for item in tools[0]["result"]["files"]], ["failed.jpg", "missing.jpg"])
            self.assertFalse(tools[1]["result"]["has_cover"])
            action_id = tools[2]["result"]["action_id"]
            self.assertIsNotNone(self.app.objects.head_object(scope, "照片/missing.jpg"))
            status, done = await self.confirm(user, action_id)
            self.assertEqual((status, done["status"], done["result"]["ok"]), (200, "done", 2))
            for name in ("missing", "failed"):
                with self.assertRaises(NotFoundError):
                    self.app.objects.head_object(scope, f"照片/{name}.jpg")
            self.assertIsNotNone(self.app.objects.head_object(scope, "照片/covered.jpg"))
        self.run_async(run())

    def test_match_filters_by_size_and_modified_time(self):
        """批量操作的 match 支持大小与修改时间条件，按条件删除时不必由模型逐个抄路径。"""
        from tgdrive.assistant.write_tools import _match_rows
        async def run():
            for name, size in (("old-big", 300), ("new-big", 300), ("old-small", 10)):
                await self.put(f"下载/{name}.bin", b"x" * size)
            with self.app.metadata.transaction() as db:
                db.execute("UPDATE objects SET modified_at=? WHERE key IN ('下载/old-big.bin','下载/old-small.bin')", (1_700_000_000,))
            ctx = FileInfoTests.context(self)
            rows = _match_rows(ctx, {"path": "/下载/", "size_min": 100, "modified_before": "2024-01-01"}, limit=100)()
            self.assertEqual([row["key"] for row in rows], ["下载/old-big.bin"])
            with self.assertRaises(ToolError):
                _match_rows(ctx, {"path": "/下载/", "type": "folder", "size_min": 1}, limit=100)
        self.run_async(run())

    def test_times_use_the_users_timezone(self):
        """服务器在 UTC、用户在东八区时，列表、按时间筛选、按月统计和按月归类都按用户的日期。"""
        from tgdrive.assistant.tools import TOOLS
        from tgdrive.assistant.write_tools import _match_rows
        async def run():
            await self.put("下载/a.bin", b"x")
            with self.app.metadata.transaction() as db:
                db.execute("UPDATE objects SET modified_at=? WHERE key='下载/a.bin'", (1_767_198_000,))  # 2025-12-31 16:20 UTC
            ctx = FileInfoTests.context(self)
            for zone, day, month in (("Asia/Shanghai", "2026-01-01T00:20:00", "2026-01"), ("America/New_York", "2025-12-31T11:20:00", "2025-12")):
                ctx.environment = {"timezone": zone}
                listed = (await TOOLS["list_folder"].handler(ctx, {"path": "/下载/"}))
                self.assertIn(day, str(listed))
                grouped = (await TOOLS["storage_stats"].handler(ctx, {"path": "/下载/", "group_by": "month"}))
                self.assertIn(month, str(grouped))
                rows = _match_rows(ctx, {"path": "/下载/", "modified_after": "2026-01-01"}, limit=10)()
                self.assertEqual(len(rows), 1 if zone == "Asia/Shanghai" else 0)
            ctx.environment = {"timezone": "America/New_York"}
            self.assertEqual(len(_match_rows(ctx, {"path": "/下载/", "modified_after": "2026-01-01T00:00:00+08:00"}, limit=10)()), 1)
        self.run_async(run())

    def test_rename_rule_restarts_numbering_per_group(self):
        """restart_by：按日期等分组各自编号（评测中「按拍摄日期 + 当天序号」改名时规则模式做不到，模型只能逐个映射）。"""
        async def run():
            await self.setup_assistant()
            for name in ("IMG_20250301_0001", "IMG_20250301_0002", "IMG_20250302_0003"):
                await self.put(f"相册/{name}.jpg", name.encode())
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user, "相册/")
            self.model.replies = [call("propose_rename", match={"path": "/相册/", "regex": r"IMG_(\d{4})(\d{2})(\d{2})_"},
                                       template="{1}-{2}-{3}_{n:03}{ext}", restart_by="{1}{2}{3}"), answer("等待确认。")]
            status, _ = await self.send(user, conversation, "按日期改名")
            self.assertEqual(status, 201)
            tools = await self.tool_results(user, conversation)
            self.assertEqual(tools[0]["status"], "ok", tools)
            samples = " ".join(tools[0]["result"]["samples"])
            for name in ("2025-03-01_001.jpg", "2025-03-01_002.jpg", "2025-03-02_001.jpg"):
                self.assertIn(name, samples)
        self.run_async(run())

    def test_rename_rule_refuses_to_drop_extensions_unless_asked(self):
        async def run():
            await self.setup_assistant()
            await self.put("日志/server-0001.log", b"x")
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user, "日志/")
            self.model.replies = [call("propose_rename", match={"path": "/日志/"}, template="app-{stem}"),
                                  call("propose_rename", match={"path": "/日志/"}, template="app-{stem}", drop_ext=True), answer("好。")]
            await self.send(user, conversation, "改名")
            tools = await self.tool_results(user, conversation)
            self.assertEqual(tools[0]["status"], "error")
            self.assertIn("{ext}", tools[0]["result"]["error"])
            self.assertEqual(tools[1]["status"], "ok")
        self.run_async(run())
