import asyncio
import io
import json
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from tests.assistant_support import DESKTOP, ActionHelpers, AssistantCase, answer, call, upload
from tests.support import id3, mpeg_frames
from tgdrive.app import create_app
from tgdrive.assistant.actions import Progress
from tgdrive.assistant.document_tools import read_document
from tgdrive.assistant.export import file_text
from tgdrive.assistant.guard import HIDDEN
from tgdrive.assistant.text_tools import propose_write_text
from tgdrive.assistant.tools import PRIVATE, TAINT_TOOLS, ToolContext, ToolError, content_budget, get_file_info, list_folder, read_text_file, search_files
from tgdrive.doctext import DocumentError, extract
from tgdrive.errors import NotFoundError
from tgdrive.objects import PRIVATE_PREFIX, Scope
from tgdrive.playlists import Playlists

# ---- 文件元信息与按封面整理：解析、未知状态、分页、权限以及查询后移入回收站 ----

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


# ---- 文件助手的新建与编辑文本文件（docs/assistant-design.md §42）：只生成待确认操作、整体改写须先完整读取、 ----

class TextToolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.proposed: list[dict] = []
        self.state: dict = {}

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def wait(self, coroutine):
        return asyncio.run(coroutine)

    def put(self, key, data, content_type="text/markdown"):
        return self.wait(self.app.objects.put_object(self.scope, key, data, len(data), content_type))

    def read(self, key):
        _, stream = self.wait(self.app.objects.get_object(self.scope, key))

        async def collect():
            return b"".join([chunk async for chunk in stream])
        return asyncio.run(collect())

    def context(self):
        async def propose(kind, payload, count):
            self.proposed.append(payload)
            return {"action_id": f"a_{len(self.proposed)}", "expires_at": time.time() + 3600}
        return ToolContext(self.alice.id, self.alice.bucket_id, "", self.app.objects, None, "files", "", {}, self.state,
                           limits={"action_items": 1000}, propose=propose)

    def tool(self, **args):
        return self.wait(propose_write_text(self.context(), args))

    def read_tool(self, path):
        return self.wait(read_text_file(self.context(), {"path": path}))

    def execute(self, payload):
        progress = Progress(total=len(payload["items"]))
        self.wait(self.app.assistant.executor.execute(user_id=self.alice.id, bucket_id=self.alice.bucket_id, payload=payload, progress=progress))
        return progress

    def test_create_only_proposes_until_confirmed(self):
        output = self.tool(path="/笔记/待办.md", content="# 待办\n\n- 买菜\n", summary="新建待办")
        payload = self.proposed[-1]
        self.assertEqual(payload["kind"], "text")
        item = payload["items"][0]
        self.assertEqual((item["path"], item["mode"], item["added"]), ("笔记/待办.md", "create", 3))
        # 新内容只在不公开的 _refs 里，条目与模型结果都不带全文。
        self.assertNotIn("买菜", str(item))
        self.assertNotIn("content", output.result)
        with self.assertRaises(Exception):
            self.app.objects.head_object(self.scope, "笔记/待办.md")
        progress = self.execute(payload)
        self.assertEqual((progress.ok, progress.skipped), (1, 0), progress.reasons)
        self.assertEqual(self.read("笔记/待办.md"), "# 待办\n\n- 买菜\n".encode())
        # 确认前已有同名文件时跳过，不覆盖。
        progress = self.execute(payload)
        self.assertEqual((progress.ok, progress.skipped), (0, 1))
        with self.assertRaises(ToolError):
            self.tool(path="/图片.png", content="x")

    def test_citation_ids_become_file_names(self):
        """引用编号只在对话里有意义，写进文件时换成文件名与位置。"""
        cite = lambda ident, path, **place: {"id": ident, "path": path, "etag": "e", **place}
        messages = [{"role": "tool", "event": {"type": "citations", "items": [
            cite("kb:00000001", "a/合同.pdf", page=3), cite("kb:00000002", "a/手册.txt", line=2), cite("kb:00000003", "a/图.png")]}}]
        for source, expected in (
                ("违约金两个月 `kb:00000001`。", "违约金两个月（合同.pdf 第 3 页）。"),
                ("甲 `kb:00000001` `kb:00000002`", "甲（合同.pdf 第 3 页；手册.txt 第 2 行）"),
                ("甲（kb:00000001、kb:00000001）", "甲（合同.pdf 第 3 页）"),
                ("1. 见 `/a/合同.pdf`。`kb:00000001`", "1. 见 `/a/合同.pdf`。（第 3 页）"),
                ("| 5 天 | `kb:00000001` |", "| 5 天 | 合同.pdf 第 3 页 |"),
                ("- `kb:00000003`", "- 图.png"), ("来源：`kb:00000002`", "来源：手册.txt 第 2 行"),
                ("乙 `kb:0000000f`。", "乙。"), ("甲 `kb:00000001`，乙 `kb:00000001`", "甲（合同.pdf 第 3 页），乙"),
                ("没有编号\n\n", "没有编号\n\n")):
            self.assertEqual(file_text(source, messages), expected)
        self.assertEqual(file_text("甲 `kb:0000000f`", messages, "甲 `kb:0000000f`"), "甲 `kb:0000000f`", "文件里原有、查不到来源的不动")
        self.assertEqual(file_text("甲 `kb:00000001`", messages, "甲 `kb:00000001`"), "甲（合同.pdf 第 3 页）", "以前写进去的编号一起换掉")
        self.assertEqual(file_text("甲 `kb:00000001`", []), "甲 `kb:00000001`", "没有查过资料的对话不动")

        def context(create=self.context):
            made = create()
            made.trace, made.conversation_id = SimpleNamespace(messages=lambda *_args, **_options: messages), "c"
            return made
        self.context = context
        self.tool(path="/笔记/出处.md", content="押金一个月 `kb:00000001`\n")
        self.execute(self.proposed[-1])
        self.assertEqual(self.read("笔记/出处.md").decode(), "押金一个月（合同.pdf 第 3 页）\n")
        self.tool(path="/笔记/出处.md", edits=[{"find": "押金一个月", "replace": "年假五天 `kb:00000002`\n押金一个月"}])
        self.execute(self.proposed[-1])
        self.assertEqual(self.read("笔记/出处.md").decode(), "年假五天（手册.txt 第 2 行）\n押金一个月（合同.pdf 第 3 页）\n")

    def test_overwrite_requires_full_read_and_keeps_bom_and_crlf(self):
        self.put("说明.md", b"\xef\xbb\xbf#  Title\r\n*  a\r\n*  b\r\n")
        with self.assertRaises(ToolError) as caught:
            self.tool(path="/说明.md", content="# Title\n\n- a\n- b\n")
        self.assertIn("read_text_file", str(caught.exception))
        self.read_tool("/说明.md")
        output = self.tool(path="/说明.md", content="# Title\n\n- a\n- b\n", summary="格式化 Markdown")
        payload = self.proposed[-1]
        self.assertEqual(payload["items"][0]["mode"], "overwrite")
        self.assertIn("+# Title", output.result["diff"])
        progress = self.execute(payload)
        self.assertEqual(progress.ok, 1, progress.reasons)
        self.assertEqual(self.read("说明.md"), b"\xef\xbb\xbf# Title\r\n\r\n- a\r\n- b\r\n")
        info = self.app.objects.head_object(self.scope, "说明.md")
        self.assertTrue(info.content_type.startswith("text/"))

    def test_edits_must_be_unique_and_version_is_checked(self):
        self.put("todo.txt", b"apple\nbanana\napple\n", "text/plain")
        with self.assertRaises(ToolError) as caught:
            self.tool(path="/todo.txt", edits=[{"find": "apple", "replace": "pear"}])
        self.assertIn("2 次", str(caught.exception))
        with self.assertRaises(ToolError):
            self.tool(path="/todo.txt", edits=[{"find": "cherry", "replace": "x"}])
        self.tool(path="/todo.txt", edits=[{"find": "apple", "replace": "pear", "all": True}, {"find": "banana\n", "replace": ""}])
        payload = self.proposed[-1]
        self.assertEqual(payload["items"][0]["mode"], "edit")
        # 确认前文件被别处修改：跳过，不覆盖。
        self.put("todo.txt", b"apple\nbanana\napple\nmore\n", "text/plain")
        progress = self.execute(payload)
        self.assertEqual((progress.ok, progress.skipped), (0, 1))
        self.assertEqual(self.read("todo.txt"), b"apple\nbanana\napple\nmore\n")
        self.tool(path="/todo.txt", edits=[{"find": "more\n", "replace": ""}])
        self.assertEqual(self.execute(self.proposed[-1]).ok, 1)
        self.assertEqual(self.read("todo.txt"), b"apple\nbanana\napple\n")

    def test_hidden_secrets_are_restored_in_order(self):
        secret_a, secret_b = "sk-" + "a" * 30, "sk-" + "b" * 30
        self.put("config.md", f"# 配置\nkey1: {secret_a}\nkey2: {secret_b}\n".encode())
        read = self.read_tool("/config.md")
        self.assertNotIn(secret_a, read.result["content"])
        self.assertEqual(read.result["content"].count(HIDDEN), 2)
        formatted = read.result["content"].replace("# 配置", "# 配置说明")
        output = self.tool(path="/config.md", content=formatted)
        self.assertNotIn(secret_a, output.result["diff"])
        self.assertEqual(self.execute(self.proposed[-1]).ok, 1)
        self.assertEqual(self.read("config.md").decode(), f"# 配置说明\nkey1: {secret_a}\nkey2: {secret_b}\n")
        # 占位被删掉或复制时拒绝，不能把密钥写丢。
        self.read_tool("/config.md")
        with self.assertRaises(ToolError):
            self.tool(path="/config.md", content="# 配置说明\nkey1: removed\n")
        with self.assertRaises(ToolError):
            self.tool(path="/config.md", edits=[{"find": f"key2: {HIDDEN}", "replace": f"key2: {HIDDEN}\nkey3: {HIDDEN}"}])

    def test_rejects_non_text_and_other_encodings(self):
        self.put("photo.jpg", b"\xff\xd8\xff\xe0" + b"\x00" * 32, "image/jpeg")
        with self.assertRaises(ToolError):
            self.tool(path="/photo.jpg", edits=[{"find": "a", "replace": "b"}])
        self.put("gbk.txt", "中文内容".encode("gb18030"), "text/plain")
        with self.assertRaises(ToolError) as caught:
            self.tool(path="/gbk.txt", edits=[{"find": "a", "replace": "b"}])
        self.assertIn("UTF-8", str(caught.exception))
        with self.assertRaises(ToolError):
            self.tool(path="/gbk.txt")


class TextCardTests(ActionHelpers, AssistantCase):
    def test_card_reads_before_and_after_then_confirm_writes(self):
        async def run():
            await self.setup_assistant()
            scope = Scope(self.alice.bucket_id)
            await self.app.objects.put_object(scope, "笔记/a.md", b"#  Title\n", 9, "text/markdown")
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user, "笔记/")
            action_id, tool = await self.propose(user, conversation, call("propose_write_text", path="/笔记/a.md",
                                                                          edits=[{"find": "#  Title", "replace": "# Title"}]))
            self.assertNotIn("_refs", str(tool["result"]))
            _, detail = await self.req("GET", f"/api/user/v1/assistant/actions/{action_id}", headers=user)
            self.assertNotIn("_refs", detail["payload"])
            self.assertEqual(detail["payload"]["samples"][0]["mode"], "edit")
            status, text = await self.req("GET", f"/api/user/v1/assistant/actions/{action_id}/text/0", headers=user)
            self.assertEqual((status, text["before"], text["after"], text["changed"]), (200, "#  Title\n", "# Title\n", False))
            status, _ = await self.req("GET", f"/api/user/v1/assistant/actions/{action_id}/text/3", headers=user)
            self.assertEqual(status, 404)
            # 新内容单独存放：payload 里没有，确认后清除。
            row = self.app.metadata.db.execute("SELECT * FROM assistant_actions WHERE id=?", (action_id,)).fetchone()
            self.assertIsNotNone(row["frozen"])
            self.assertNotIn("_frozen", self.service.trace.action_payload(row))
            status, done = await self.confirm(user, action_id)
            self.assertEqual((status, done["status"], done["result"]["ok"]), (200, "done", 1))
            _, stream = await self.app.objects.get_object(scope, "笔记/a.md")
            self.assertEqual(b"".join([chunk async for chunk in stream]), b"# Title\n")
            row = self.app.metadata.db.execute("SELECT frozen FROM assistant_actions WHERE id=?", (action_id,)).fetchone()
            self.assertIsNone(row["frozen"])
        self.run_async(run())

    def test_large_file_edit_sends_only_the_changed_part(self):
        async def run():
            await self.setup_assistant()
            scope = Scope(self.alice.bucket_id)
            lines = [f"第 {index} 行：" + "内容" * 20 for index in range(120000)]
            data = ("\n".join(lines) + "\n").encode()
            self.assertGreater(len(data), 8 * 1024 * 1024)
            await self.app.objects.put_object(scope, "笔记/big.txt", data, len(data), "text/plain")
            self.service.admin_update_tools({"propose_write_text": {"max_bytes": 16 * 1024 * 1024}})
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user, "笔记/")
            started = time.monotonic()
            action_id, tool = await self.propose(user, conversation, call("propose_write_text", path="/笔记/big.txt",
                                                                          edits=[{"find": "第 60000 行：", "replace": "第 60000 行（已改）："}]))
            self.assertLess(time.monotonic() - started, 20)
            _, detail = await self.req("GET", f"/api/user/v1/assistant/actions/{action_id}", headers=user)
            self.assertEqual((detail["payload"]["samples"][0]["added"], detail["payload"]["samples"][0]["removed"]), (1, 1))
            status, text = await self.req("GET", f"/api/user/v1/assistant/actions/{action_id}/text/0", headers=user)
            self.assertEqual(status, 200)
            self.assertEqual((text["skipped_before"], text["start"], text["truncated"]), (59997, 59998, False))
            self.assertGreater(text["skipped_after"], 50000)
            self.assertLess(len(text["before"]), 2000)
            self.assertIn("（已改）", text["after"])
        self.run_async(run())


# ---- 读取 PDF 与 Office 文档的文字（docs/assistant-design.md §52），以及读取类工具的续读位置 ----

REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="urn:mc" xmlns:v="urn:v"'
S = f'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="{REL}"'
P = ('xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
     f'xmlns:r="{REL}"')


def rels(**links):
    return ("<Relationships>" + "".join(f'<Relationship Id="{key}" Type="{REL}/{kind}" Target="{target}"/>'
                                          for key, (kind, target) in links.items()) + "</Relationships>")


def package(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, text in files.items():
            archive.writestr(name, text)
    return output.getvalue()


def word(body, **extra):
    links = {"s": ("styles", "styles.xml"), "n": ("numbering", "numbering.xml"), "f": ("footnotes", "footnotes.xml")}
    return package({"_rels/.rels": rels(a=("officeDocument", "word/document.xml")),
                    "word/_rels/document.xml.rels": rels(**{key: value for key, value in links.items() if value[1][:-4] in extra}),
                    "word/document.xml": f"<w:document {W}><w:body>{body}</w:body></w:document>",
                    **{f"word/{name}.xml": text for name, text in extra.items()}})


def para(text, properties=""):
    return f"<w:p><w:pPr>{properties}</w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>"


def workbook(sheets, *, strings=(), styles="", properties=""):
    links = {f"r{i}": ("worksheet", f"worksheets/s{i}.xml") for i in range(len(sheets))}
    return package({
        "_rels/.rels": rels(a=("officeDocument", "xl/workbook.xml")),
        "xl/_rels/workbook.xml.rels": rels(**links, t=("sharedStrings", "sharedStrings.xml"), y=("styles", "styles.xml")),
        "xl/workbook.xml": f"<workbook {S}>{properties}<sheets>" + "".join(
            f'<sheet name="{name}" sheetId="{i + 1}" {state} r:id="r{i}"/>' for i, (name, state, _) in enumerate(sheets)) + "</sheets></workbook>",
        "xl/sharedStrings.xml": f"<sst {S}>" + "".join(f"<si>{item}</si>" for item in strings) + "</sst>",
        "xl/styles.xml": f"<styleSheet {S}>{styles}</styleSheet>",
        **{f"xl/worksheets/s{i}.xml": f"<worksheet {S}><sheetData>{rows}</sheetData></worksheet>" for i, (_, _, rows) in enumerate(sheets)}})


def slides(pages):
    def shape(kind, text):
        return (f'<p:sp><p:nvSpPr><p:nvPr><p:ph type="{kind}"/></p:nvPr></p:nvSpPr><p:txBody>'
                + "".join(f"<a:p><a:r><a:t>{line}</a:t></a:r></a:p>" for line in text.split("\n")) + "</p:txBody></p:sp>")
    files = {"_rels/.rels": rels(a=("officeDocument", "ppt/presentation.xml")),
             # 放映顺序由 sldIdLst 决定，与文件名无关。
             "ppt/presentation.xml": f"<p:presentation {P}><p:sldIdLst>" + "".join(
                 f'<p:sldId id="{256 + i}" r:id="r{i}"/>' for i in range(len(pages))) + "</p:sldIdLst></p:presentation>",
             "ppt/_rels/presentation.xml.rels": rels(**{f"r{i}": ("slide", f"slides/slide{len(pages) - i}.xml") for i in range(len(pages))})}
    for i, (title, body, notes) in enumerate(pages):
        name = f"slide{len(pages) - i}.xml"
        files[f"ppt/slides/{name}"] = (f"<p:sld {P}><p:cSld><p:spTree>{shape('title', title)}{shape('body', body)}{shape('sldNum', '9')}"
                                       "</p:spTree></p:cSld></p:sld>")
        files[f"ppt/slides/_rels/{name}.rels"] = rels(n=("notesSlide", f"../notesSlides/n{i}.xml"))
        files[f"ppt/notesSlides/n{i}.xml"] = f"<p:notes {P}><p:cSld><p:spTree>{shape('body', notes)}</p:spTree></p:cSld></p:notes>"
    return package(files)


def pdf(pages):
    """每页若干行文字的最小 PDF；空列表表示这一页没有文字。"""
    objects = [b"<</Type/Catalog/Pages 2 0 R>>",
               b"<</Type/Pages/Count %d/Kids[%s]>>" % (len(pages), b" ".join(b"%d 0 R" % (4 + 2 * i) for i in range(len(pages)))),
               b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>"]
    for i, lines in enumerate(pages):
        content = b"BT /F1 12 Tf 72 720 Td " + b" ".join(b"(%s) Tj 0 -16 Td" % line.encode() for line in lines) + b" ET"
        objects.append(b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents %d 0 R>>" % (5 + 2 * i))
        objects.append(b"<</Length %d>>stream\n%s\nendstream" % (len(content), content))
    output, places = b"%PDF-1.4\n", []
    for number, item in enumerate(objects, 1):
        places.append(len(output))
        output += b"%d 0 obj\n%s\nendobj\n" % (number, item)
    start = len(output)
    output += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1) + b"".join(b"%010d 00000 n \n" % place for place in places)
    return output + b"trailer<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF" % (len(objects) + 1, start)


def parse(data, **options):
    async def read(start, end):
        return data[start:end]
    return asyncio.run(extract(read, len(data), **options))


def text(data, **options):
    return "".join(part["text"] for part in parse(data, **options)["parts"])


class ExtractTests(unittest.TestCase):
    def test_word_headings_numbering_tables_and_revisions(self):
        numbering = (f'<w:numbering {W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseCounting"/>'
                     '<w:lvlText w:val="第%1条"/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:isLgl/><w:lvlText w:val="%1.%2"/></w:lvl>'
                     '</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>')
        styles = (f'<w:styles {W}><w:style w:styleId="a1"><w:name w:val="heading 1"/></w:style>'
                  '<w:style w:styleId="mine"><w:name w:val="合同标题"/><w:basedOn w:val="a1"/></w:style></w:styles>')
        notes = f'<w:footnotes {W}><w:footnote w:id="0" w:type="separator">{para("x")}</w:footnote><w:footnote w:id="2">{para("以实际为准")}</w:footnote></w:footnotes>'
        listed = lambda level: f'<w:numPr><w:ilvl w:val="{level}"/><w:numId w:val="1"/></w:numPr>'
        body = (para("租赁合同", '<w:pStyle w:val="mine"/>') + para("租金", listed(0)) + para("每月支付", listed(1)) + para("逾期", listed(1)) + para("解除", listed(0))
                + '<w:p><w:r><w:t>押金</w:t></w:r><w:del><w:r><w:delText>三千</w:delText></w:r></w:del><w:ins><w:r><w:t>五千</w:t></w:r></w:ins>'
                  '<w:r><w:t>元</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p>'
                + f'<w:tbl><w:tr><w:tc>{para("项目")}</w:tc><w:tc>{para("金额")}{para("（元）")}</w:tc></w:tr></w:tbl>'
                + '<w:p><w:r><mc:AlternateContent><mc:Choice><w:txbxContent>' + para("文本框") + '</w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent>'
                + para("文本框") + '</w:txbxContent></mc:Fallback></mc:AlternateContent></w:r></w:p>')
        self.assertEqual(text(word(body, styles=styles, numbering=numbering, footnotes=notes)),
                         "# 租赁合同\n第一条 租金\n1.1 每月支付\n1.2 逾期\n第二条 解除\n押金五千元[脚注2]\n| 项目 | 金额 / （元） |\n文本框\n[脚注2] 以实际为准\n")

    def test_sheet_values_keep_columns_and_formats(self):
        styles = ('<numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/><numFmt numFmtId="165" formatCode="[Red]0.0%"/>'
                  '<numFmt numFmtId="166" formatCode="&quot;剩余 days&quot;0"/></numFmts>'
                  '<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="22"/><xf numFmtId="166"/><xf numFmtId="20"/></cellXfs>')
        rows = ('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>备注</t></is></c></row>'
                '<row r="3"><c r="A3" s="1"><v>46086</v></c><c r="B3" s="2"><v>0.256</v></c><c r="C3" s="3"><v>46086.604166666664</v></c>'
                '<c r="D3" s="4"><v>7</v></c><c r="E3"><v>0.30000000000000004</v></c><c r="F3" t="b"><v>1</v></c><c r="G3" s="5"><v>0.375</v></c>'
                '<c r="H3"><f>SUM(A1:A2)</f></c></row>')
        data = workbook([("收支", "", rows), ("藏", 'state="hidden"', "")], strings=["<r><t>日</t></r><r><t>期</t></r><rPh><t>x</t></rPh>"], styles=styles)
        found = parse(data)
        self.assertEqual(found["parts"], [{"n": 1, "text": "1\t日期\t\t备注\n3\t2026-03-05\t25.6%\t2026-03-05 14:30:00\t7\t0.3\tTRUE\t09:00:00\t=SUM(A1:A2)\n"}])
        self.assertEqual((found["names"], found["total"], found["unit"], found["empty"]), (["收支", "藏（隐藏）"], 2, "sheet", [2]))
        old = workbook([("x", "", '<row r="1"><c r="A1" s="1"><v>1</v></c></row>')], styles=styles, properties='<workbookPr date1904="1"/>')
        self.assertIn("1904-01-02", text(old))

    def test_slides_follow_show_order_with_notes(self):
        found = parse(slides([("开场", "欢迎\n议程", "先自我介绍"), ("结尾", "谢谢", "")]))
        self.assertEqual([part["text"] for part in found["parts"]], ["# 开场\n欢迎\n议程\n备注：先自我介绍\n", "# 结尾\n谢谢\n"])

    def test_continuing_from_next_reads_everything_exactly_once(self):
        samples = {"pdf": pdf([[f"page {i} line one", "second line"] if i % 3 else [] for i in range(1, 12)]),
                   "docx": word("".join(para(f"第 {i} 段「引号」") for i in range(60))),
                   "xlsx": workbook([(f"表{n}", "", "".join(f'<row r="{i}"><c r="A{i}"><v>{i * n}</v></c></row>' for i in range(1, 40))) for n in (1, 2)])}
        for name, data in samples.items():
            whole = {part["n"]: part["text"] for part in parse(data)["parts"]}
            for options in ({"limit": 37}, {"budget": 150}):
                with self.subTest(name=name, **options):
                    joined, position = {}, [1, 0]
                    for _ in range(400):
                        found = parse(data, start=position[0], offset=position[1], **options)
                        for part in found["parts"]:
                            joined[part["n"]] = joined.get(part["n"], "") + part["text"]
                        if found["next"] is None:
                            break
                        self.assertNotEqual(found["next"], position)
                        position = found["next"]
                    self.assertEqual(joined, whole)

    def test_search_crosses_line_breaks_and_continues(self):
        data = pdf([["the payment", "terms are strict"], [], ["Payment terms"]] + [["payment"]] * 40)
        found = parse(data, query="PAYMENT terms")
        self.assertEqual([(item["n"], item["offset"]) for item in found["matches"]], [(1, 0), (3, 0)])
        self.assertEqual((found["empty"], found["next"]), ([2], None))
        found, pages = parse(data, query="payment"), []
        pages += [item["n"] for item in found["matches"]]
        self.assertEqual(len(pages), 30)
        found = parse(data, query="payment", start=found["next"][0], offset=found["next"][1])
        pages += [item["n"] for item in found["matches"]]
        self.assertEqual((pages, found["next"]), ([1, *range(3, 44)], None))
        self.assertEqual(parse(data, query="nothing")["matches"], [])

    def test_unreadable_files_explain_why(self):
        def failure(data, **options):
            with self.assertRaises(DocumentError) as caught:
                parse(data, **options)
            return str(caught.exception)
        self.assertIn("已损坏", failure(b"%PDF-1.4 broken"))
        self.assertIn("已损坏", failure(b"PK\x03\x04 broken"))
        self.assertIn("旧版", failure(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 600))
        self.assertIn("暂不支持", failure(b"plain text"))
        self.assertIn("暂不支持", failure(package({"a.txt": "x"})))
        self.assertIn("超出", failure(pdf([["a"]]), start=2))
        bomb = '<!DOCTYPE x [<!ENTITY a "aaaa">]>'
        self.assertIn("已损坏", failure(package({"_rels/.rels": rels(a=("officeDocument", "word/document.xml")),
                                               "word/document.xml": f"{bomb}<w:document {W}><w:body>&a;</w:body></w:document>"})))


class ToolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, data, kind="application/octet-stream"):
        asyncio.run(self.app.objects.put_object(self.scope, key, data, len(data), kind))

    def context(self, tool_bytes=None, scope="", params=None):
        return ToolContext(self.alice.id, self.alice.bucket_id, scope, self.app.objects, None, "files", "", params or {}, {},
                           limits={"tool_result_bytes": tool_bytes} if tool_bytes else {})

    def read(self, context=None, **args):
        return asyncio.run(read_document(context or self.context(), args)).result

    def test_reports_pages_position_and_missing_text(self):
        self.put("合同/扫描.pdf", pdf([["first page"], [], [], ["password = hunter2secret99"]]))
        result = self.read(path="/合同/扫描.pdf")
        self.assertIn("[第 1 页]\nfirst page", result["content"])
        self.assertNotIn("hunter2", result["content"])
        self.assertEqual((result["total"], result["pages_without_text"]), (4, "2–3"))
        self.assertIn("扫描件", result["note"])
        self.assertNotIn("truncated", result)
        found = self.read(path="/合同/扫描.pdf", query="first")["matches"]
        self.assertEqual((found[0]["at"], found[0]["start"], found[0]["offset"]), ("第 1 页", 1, 0))
        self.assertIn("read_document", TAINT_TOOLS)
        self.assertEqual(PRIVATE["read_document"][0], "allow")

    def test_result_fits_the_model_window_and_can_continue(self):
        self.put("a.docx", word("".join(para(f"第 {i} 段内容") for i in range(3000))))
        context, content, offset = self.context(tool_bytes=9600), "", 0
        while offset is not None:
            result = self.read(context, path="/a.docx", offset=offset)
            self.assertEqual(self.app.assistant._fit(result, 9600)[1], False, "不会再被截断，续读位置才有效")
            content, offset = content + result["content"], result.get("next_offset")
        self.assertEqual(content, "".join(f"第 {i} 段内容\n" for i in range(3000)))

    def test_rejects_other_files_and_paths_outside_scope(self):
        self.put("a.jpg", b"\xff\xd8\xff", "image/jpeg")
        self.put("旧.doc", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 600)
        self.put("b.pdf", pdf([["x"]]))
        for args, message in (({"path": "/a.jpg"}, "只能读取"), ({"path": "/旧.doc"}, "旧版"), ({"path": "/没有.pdf"}, "找不到")):
            with self.subTest(args), self.assertRaisesRegex(ToolError, message):
                self.read(**args)
        with self.assertRaises(ToolError):
            self.read(self.context(scope="合同/"), path="/b.pdf")
        limited = self.context(params={"max_files_per_run": 1})
        self.read(limited, path="/b.pdf")
        self.put("c.pdf", pdf([["y"]]))
        with self.assertRaisesRegex(ToolError, "达到上限"):
            self.read(limited, path="/c.pdf")

    def test_text_files_are_read_directly(self):
        self.put("说明.md", "# 标题\n正文".encode())
        self.assertIn("正文", self.read(path="/说明.md")["content"])
        context = self.context()
        context.download_allowed = lambda name: name != "read_text_file"  # 管理员关闭了读取文本文件
        self.assertIn("正文", self.read(path="/说明.md", query="正文")["content"])
        self.put("长.md", b"x\n" * 9000)
        for args in ({"path": "/长.md", "query": "正文"}, {"path": "/说明.md", "start": 2}):
            with self.assertRaisesRegex(ToolError, "read_text_file"):
                self.read(**args)
        with self.assertRaisesRegex(ToolError, "read_text_file"):
            self.read(context, path="/说明.md")

    def test_text_files_continue_without_gaps(self):
        """超过模型窗口的文本以前会被直接砍短，续读位置却跳到原来的末尾，中间的内容读不到。"""
        original = "".join(f"第 {i} 行 emoji😀 \"引号\"\n" for i in range(2500))
        for name, data in (("utf8.txt", original.encode()), ("utf16.txt", b"\xff\xfe" + original.encode("utf-16-le"))):
            with self.subTest(name):
                self.put(name, data, "text/plain")
                context, content, offset = self.context(tool_bytes=9600), "", 0
                while offset is not None:
                    result = asyncio.run(read_text_file(context, {"path": "/" + name, "offset": offset})).result
                    self.assertLessEqual(len(json.dumps(result, ensure_ascii=False).encode()), 9600)
                    self.assertFalse(context.state.get("read_full") and result["truncated"], "没读完不能算完整读过")
                    content, offset = content + result["content"], result["next_offset"]
                self.assertEqual(content, original)
        self.assertLess(content_budget(self.context(tool_bytes=9600)), 9600)


class ConversationTests(AssistantCase):
    def test_reads_attached_document_in_a_conversation(self):
        async def scenario():
            await self.setup_assistant()
            user = await self.client.login("user", "alice@example.com", "alice password")
            conversation = await self.start_conversation(user)
            attached = await upload(self, user, "合同.docx", word(para("押金在退租后七日内退还")))
            self.model.replies = [call("read_document", path="附件:合同.docx", query="押金"), answer("七日内退还")]
            status, data = await self.send(user, conversation, "押金怎么退", attachments=[attached["id"]])
            self.assertEqual(status, 201, data)
            tool = next(message for message in await self.messages(user, conversation) if message["role"] == "tool")
            self.assertEqual(tool["result"]["matches"], [{"offset": 0, "text": "押金在退租后七日内退还"}])
            self.assertIn("read_document", self.model.calls[0]["system"])
        self.run_async(scenario())


# ---- 文件助手的媒体库与歌单工具（设计 §48） ----

class LibraryToolTests(ActionHelpers, AssistantCase):
    async def ready(self, scope=""):
        await self.setup_assistant()
        for key in ("音乐/晴天.mp3", "音乐/稻香.mp3", "其他/夜曲.mp3", "照片/a.jpg", "照片/b.jpg", "文档/说明.txt"):
            await self.put(key, key.encode())
        self.tag("音乐/晴天.mp3", title="晴天", artist="周杰伦", album="叶惠美", track="3")
        self.tag("音乐/稻香.mp3", title="稻香", artist="周杰伦", album="魔杰座", track="1")
        self.tag("其他/夜曲.mp3", title="夜曲", artist="周杰伦", album="叶惠美", track="1")
        self.lists = Playlists(self.app.metadata)
        self.playlist = self.lists.create(self.alice.bucket_id, "通勤", ["其他/夜曲.mp3", "音乐/晴天.mp3"])
        user = await self.client.login("user", "alice@example.com", "alice password")
        return user, await self.start_conversation(user, scope)

    def tag(self, key, **fields):
        import json
        db = self.app.metadata.db
        identity = db.execute("SELECT metadata_id FROM objects WHERE bucket_id=? AND key=?", (self.alice.bucket_id, key)).fetchone()[0]
        self.assertIsNotNone(identity, key)
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE file_metadata SET auto_fields=? WHERE id=?", (json.dumps({**fields, "duration": 200.4}), identity))

    async def ask(self, user, conversation, *calls, **options):
        self.model.replies = [*calls, answer("好")]
        status, data = await self.send(user, conversation, "查一下", **options)
        self.assertEqual(status, 201, data)
        return (await self.tool_results(user, conversation))[-len(calls):]

    def order(self, identity=None):
        rows, _ = self.lists.items(self.alice.bucket_id, identity or self.playlist)
        return [row["key"] for row in rows]

    def test_library_and_playlists_are_visible(self):
        async def run():
            user, conversation = await self.ready()
            overview, albums, songs, album, folders, lists, one = await self.ask(
                user, conversation, call("browse_library"), call("browse_library", view="music", group=True),
                call("browse_library", view="music", query="周杰伦", limit=2), call("browse_library", view="music", album="叶惠美"),
                call("browse_library", view="photos", group=True), call("list_playlists"), call("list_playlists", playlist="通勤"))
            self.assertEqual((overview["result"]["music"]["count"], overview["result"]["music"]["albums"], overview["result"]["photos"]["count"],
                              overview["result"]["playlists"]), (3, 2, 2, 1))
            self.assertEqual({item["album"]: item["count"] for item in albums["result"]["items"]}, {"叶惠美": 2, "魔杰座": 1})
            self.assertEqual(len(songs["result"]["items"]), 2, "歌手名来自标签，不在路径里")
            self.assertEqual([item["title"] for item in album["result"]["items"]], ["夜曲", "晴天"], "按曲目顺序")
            self.assertEqual(folders["result"]["items"][0]["path"], "/照片/")
            self.assertEqual([(item["name"], item["count"]) for item in lists["result"]["playlists"]], [("通勤", 2)])
            self.assertEqual([item["path"] for item in one["result"]["songs"]], ["/其他/夜曲.mp3", "/音乐/晴天.mp3"], "按歌单顺序")
            [rest] = await self.ask(user, conversation, call("browse_library", view="music", query="周杰伦", limit=2, cursor=songs["result"]["next_cursor"]))
            self.assertEqual(len({item["path"] for item in songs["result"]["items"] + rest["result"]["items"]}), 3, "翻页不重复不遗漏")
            self.assertIn("歌单是用户在音乐页整理的歌曲列表", [c for c in self.model.calls if c["tools"]][1]["system"], "点名使用后带上这组工具的说明")
        self.run_async(run())

    def test_missing_filter_finds_files_to_complete(self):
        async def run():
            user, conversation = await self.ready()
            await self.put("影视/a.mp4", b"video")
            self.tag("影视/a.mp4", title="a", year="2010")
            self.tag("音乐/稻香.mp3", title="稻香", artist="周杰伦")
            with self.app.metadata.transaction() as db:
                db.execute("UPDATE file_metadata SET manual_lyrics=1 WHERE id=(SELECT metadata_id FROM objects WHERE key='其他/夜曲.mp3')")
            album, lyrics, video, complete, wrong = await self.ask(
                user, conversation, call("browse_library", view="music", missing=["album"]), call("browse_library", view="music", missing=["lyrics"]),
                call("browse_library", view="videos", missing=["description", "year"]), call("browse_library", view="videos", missing=["year"]),
                call("browse_library", view="photos", missing=["cover"]))
            self.assertEqual([item["path"] for item in album["result"]["items"]], ["/音乐/稻香.mp3"])
            self.assertEqual({item["path"] for item in lyrics["result"]["items"]}, {"/音乐/晴天.mp3", "/音乐/稻香.mp3"}, "清空过歌词的不算缺")
            self.assertEqual([len(item["result"]["items"]) for item in (video, complete)], [1, 0])
            self.assertEqual(wrong["status"], "error")
        self.run_async(run())

    def test_songs_outside_scope_are_only_counted(self):
        async def run():
            user, conversation = await self.ready("音乐/")
            one, library, album = await self.ask(user, conversation, call("list_playlists", playlist=str(self.playlist)),
                                                 call("browse_library", view="music"), call("browse_library", view="music", path="/其他/"))
            self.assertEqual([item["path"] for item in one["result"]["songs"]], ["/音乐/晴天.mp3"])
            self.assertIn("另有 1 首", one["result"]["note"])
            self.assertNotIn("夜曲", str(one["result"]) + str(library["result"]))
            self.assertEqual(album["status"], "error")
        self.run_async(run())

    def test_playlist_edits_need_confirmation_and_can_be_undone(self):
        async def run():
            user, conversation = await self.ready()
            created, tool = await self.propose(user, conversation, call("propose_playlist", action="create", name="周杰伦", paths=["/音乐/", "/文档/说明.txt"]))
            self.assertEqual((tool["result"]["count"], tool["result"]["conflicts"]), (2, 1))
            self.assertEqual(len(self.lists.list(self.alice.bucket_id)), 1, "确认前不新建")
            _, data = await self.confirm(user, created)
            self.assertEqual((data["status"], data["result"]["ok"]), ("done", 2))
            made = next(item for item in self.lists.list(self.alice.bucket_id) if item["name"] == "周杰伦")
            self.assertEqual(self.order(made["id"]), ["音乐/晴天.mp3", "音乐/稻香.mp3"])
            await self.undo(user, created)
            self.assertEqual([item["name"] for item in self.lists.list(self.alice.bucket_id)], ["通勤"])

            removed, _ = await self.propose(user, conversation, call("propose_playlist", action="remove", playlist="通勤", paths=["/其他/夜曲.mp3"]))
            await self.confirm(user, removed)
            self.assertEqual(self.order(), ["音乐/晴天.mp3"])
            self.assertIn("其他/夜曲.mp3", self.keys(), "不删除文件")
            await self.undo(user, removed)
            self.assertEqual(self.order(), ["其他/夜曲.mp3", "音乐/晴天.mp3"], "放回原来的位置")

            added, _ = await self.propose(user, conversation, call("propose_playlist", action="add", playlist="通勤", paths=["/音乐/"]))
            await self.confirm(user, added)
            self.assertEqual(self.order(), ["其他/夜曲.mp3", "音乐/晴天.mp3", "音乐/稻香.mp3"])
            self.lists.rename(self.alice.bucket_id, self.playlist, "上班")
            await self.undo(user, added)
            self.assertEqual(len(self.order()), 3, "歌单又有改动时不撤销")

            renamed, tool = await self.propose(user, conversation, call("propose_playlist", action="rename", playlist="上班", name="下班"))
            _, data = await self.confirm(user, renamed)
            self.assertEqual((data["status"], self.lists.get(self.alice.bucket_id, self.playlist)["name"]), ("done", "下班"))
            await self.undo(user, renamed)
            self.assertEqual(self.lists.get(self.alice.bucket_id, self.playlist)["name"], "上班")

            gone, _ = await self.propose(user, conversation, call("propose_playlist", action="rename", playlist="上班", name="没了"))
            self.lists.delete(self.alice.bucket_id, self.playlist)
            _, data = await self.confirm(user, gone)
            self.assertEqual(data["status"], "failed")
            self.assertIn("歌单不存在", str(data["result"]))
        self.run_async(run())

    async def undo(self, user, action_id):
        status, data = await self.req("POST", f"/api/user/v1/assistant/actions/{action_id}/undo", {}, user)
        self.assertEqual(status, 200, data)

    def test_music_play_accepts_playlist_and_album(self):
        async def run():
            from unittest.mock import AsyncMock
            user, conversation = await self.ready()
            self.service._client_call = AsyncMock(return_value={"ok": 2})
            playlist, album, invalid = await self.ask(user, conversation, call("music_play", playlist="通勤"), call("music_play", album="叶惠美"),
                                                      call("music_play", playlist="通勤", album="叶惠美"), environment=DESKTOP)
            self.assertEqual((playlist["status"], album["status"], invalid["status"]), ("ok", "ok", "error"))
            sent = [item.args[3] for item in self.service._client_call.await_args_list]
            self.assertEqual([[row["path"] for row in args["items"]] for args in sent], [["其他/夜曲.mp3", "音乐/晴天.mp3"]] * 2)
            self.assertEqual([args["label"] for args in sent], ["通勤", "叶惠美"])
        self.run_async(run())
