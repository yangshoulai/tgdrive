import asyncio
import time
import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from tests.assistant_support import DESKTOP, ActionHelpers, AssistantCase, answer, call
from tgdrive.assistant import prompts
from tgdrive.assistant.client_tools import LOCAL_FETCH_PARSE_SECONDS, local_fetch_status, local_parse_download, local_propose_downloads
from tgdrive.assistant.export import UTC, render_markdown
from tgdrive.assistant.knowledge import client_environment
from tgdrive.assistant.service import AssistantService, RunState
from tgdrive.assistant.tools import TERMINALS, TOOLS, ToolContext, ToolError, client_guides, describe_tools, terminal_of, tools_for
from tgdrive.assistant.web_tools import get_collection
from tgdrive.assistant.write_tools import propose_download_control
from tgdrive.errors import NotFoundError
from tgdrive.objects import Scope

# ---- 终端与桌面端的助手工具（docs/assistant-design.md §19.7、docs/desktop-client-design.md §7.8）：按终端与能力提供工具和提示词、 ----

DESKTOP_ONLY = {"desktop_view", "desktop_navigate", "desktop_select", "desktop_open", "desktop_download", "desktop_copy",
                "desktop_open_url", "desktop_open_share", "local_status", "local_keep", "local_remove", "local_open", "local_reveal",
                "transfer_status", "transfer_control", "music_play", "music_control", "local_upload",
                "local_parse_download", "local_propose_downloads", "local_fetch_status"}
WEB_ONLY = {"ui_get_view", "ui_navigate", "ui_select", "ui_preview", "ui_download", "ui_copy", "browser_open_url", "ui_open_share",
            "ui_cache_status", "ui_cache_files", "ui_clear_cache"}


class DesktopEnvironmentTests(unittest.TestCase):
    def test_local_calls_only_replay_for_the_initiating_live_session(self):
        async def run():
            service = Mock()
            service._session.return_value = (None, SimpleNamespace(id=1, bucket_id=2))
            state = RunState("run", "conversation", 1, 2, "original", 1, "files", "", finished_at=1)
            state.client_waiters["pending"] = asyncio.get_running_loop().create_future()
            for call_id in ("finished", "pending"):
                await state.emit({"type": "client_call", "call_id": call_id, "expires_at": time.time() + 60})
            await state.emit({"type": "run_finished"})
            async def calls(token):
                return [event["call_id"] async for event in AssistantService._event_loop(service, token, state, 0)
                        if event["type"] == "client_call"]
            self.assertEqual(await calls("other"), [])
            self.assertEqual(await calls("original"), ["pending"])
            state.client_waiters["pending"].set_result({})
            self.assertEqual(await calls("original"), [])
            service._session.return_value = (None, SimpleNamespace(id=1, bucket_id=3))
            with self.assertRaises(PermissionError):
                await calls("original")

        asyncio.run(run())

    def test_client_and_capabilities_are_whitelisted(self):
        self.assertEqual(client_environment({"client": "desktop", "capabilities": ["transfers", "shell", 3, "local_store"]}),
                         {"client": "desktop", "capabilities": ["local_store", "transfers"]})
        self.assertEqual(client_environment({"client": "web", "capabilities": ["transfers"]}), {"client": "web"},
                         "网页端不能声明桌面能力")
        self.assertEqual(client_environment({"client": "electron", "capabilities": "transfers"}), {})

    def test_terminal_is_decided_by_channel_and_client(self):
        self.assertEqual(terminal_of("telegram", DESKTOP), "telegram")
        self.assertEqual(terminal_of("web", DESKTOP), "desktop")
        self.assertEqual(terminal_of("web", {"client": "web"}), "web")
        self.assertEqual(terminal_of(None, None), "web")

    def test_knowledge_needs_a_selection_and_citations_come_from_verified_files(self):
        names = {"knowledge_search", "knowledge_read", "knowledge_files"}
        enabled = client_environment({"client": "desktop", "capabilities": ["knowledge"]})
        self.assertFalse(names & set(tools_for(TOOLS, "desktop", DESKTOP)), "没有选用知识库时不提供")
        self.assertFalse(names & set(tools_for(TOOLS, "web", enabled)))
        self.assertLessEqual(names, set(tools_for(TOOLS, "desktop", enabled)))
        service = object.__new__(AssistantService)
        service._user_tools = lambda uid: TOOLS
        self.assertFalse(names & set(service._terminal_tools(
            SimpleNamespace(user_id=1, environment=enabled, channel="web", private=True))), "私密对话不提供")

        stamp = datetime(2026, 3, 1, 9, 30).timestamp()
        etags, scopes, tainted = {"资料/合同.pdf": "e1", "资料/旧.txt": "new"}, [], []

        def head(scope, key):
            scopes.append(scope)
            if key not in etags:
                raise NotFoundError(key)
            return SimpleNamespace(etag=etags[key], modified_at=stamp)

        client = AsyncMock()
        # 对话作用域是另一个文件夹：知识库由用户选定，不受它限制。
        ctx = ToolContext(1, 7, "照片/", SimpleNamespace(head_object=head), None, "files", "照片/", {}, {}, client=client,
                          environment=enabled, conversation_id="conv", taint=tainted.append)
        run = lambda name, args: asyncio.run(TOOLS[name].handler(ctx, args))
        hit = lambda path, etag, **extra: {"path": path, "etag": etag, "text": "违约金", **extra}
        client.return_value = {"bases": [{"id": "x", "name": "合同", "total": 9, "covered": 7}, {"name": "坏", "total": 1, "covered": 5}], "items": [
            hit("/资料/合同.pdf", "e1", page=12, line=-1), hit("/资料/旧.txt", "old"), hit("/资料/没了.txt", "e")]}
        output = run("knowledge_search", {"terms": ["违约金", "a", 3, " 赔偿 "]})
        self.assertEqual(client.await_args.args, ("knowledge_search", {"conversation": "conv", "terms": ["违约金", "赔偿"], "limit": 8}))
        [passage] = output.result["passages"]
        run("knowledge_search", {"terms": ["违约金"], "question": " 提前退租要赔多少 "})
        self.assertEqual(client.await_args.args[1]["question"], "提前退租要赔多少")
        tainted.pop()
        self.assertEqual((passage["path"], passage["page"]), ("/资料/合同.pdf", 12))
        self.assertNotIn("line", passage)
        self.assertEqual(passage["modified"], "2026-03-01 09:30", "新旧资料冲突时模型要能比较时间")
        self.assertEqual(output.result["knowledge_bases"], [{"name": "合同", "files": 9, "analyzed": 7}])
        self.assertEqual(output.event, {"type": "citations", "items": [{"id": passage["cite"], "path": "资料/合同.pdf", "etag": "e1", "page": 12, "quote": "违约金"}]})
        self.assertRegex(passage["cite"], r"^kb:[0-9a-f]{8}$")
        self.assertEqual(scopes[0].bucket_id, 7)
        self.assertEqual(tainted, ["读取过知识库内容"])
        for path in ("/.tgdrive/private/a.txt", "/资料/../x", "资料/合同.pdf", "/资料/", None):
            client.return_value = {"items": [hit(path, "e1")]}
            with self.assertRaises(ToolError, msg=path):
                run("knowledge_search", {"terms": ["违约金"]})
        with self.assertRaises(ToolError):
            run("knowledge_search", {"terms": ["金"]})

        client.return_value = {"path": "/资料/合同.pdf", "etag": "e1", "state": "partial", "next": 30, "pages": 20,
                               "libraries": ["合同", None, ""],
                               "segments": [{"page": 12, "text": "违约金"}, {"page": 13, "text": "赔偿"}]}
        output = run("knowledge_read", {"path": "/资料/合同.pdf", "page": 12, "line": 5})
        self.assertEqual(client.await_args.args[1], {"conversation": "conv", "key": "资料/合同.pdf", "size": 10_000, "page": 12})
        self.assertEqual(output.result["segments"][0]["cite"], passage["cite"], "同一位置的编号不变")
        self.assertEqual(output.event["items"][0]["libraries"], ["合同"])
        self.assertIs(output.event["items"][0]["partial"], True)
        self.assertEqual((output.result["next"], output.result["last_page"]), (30, 20))
        self.assertIn("一部分", output.result["note"])
        self.assertEqual(output.result["modified"], "2026-03-01 09:30")
        run("knowledge_read", {"path": "/资料/合同.pdf", "page": 12, "offset": 30})
        self.assertEqual(client.await_args.args[1]["offset"], 30)
        self.assertNotIn("page", client.await_args.args[1])
        # 整本书：概览给出目录与抽样；旧外壳不认识时说明只是开头。读取长度随模型窗口收紧。
        old = client.return_value
        self.assertIn("不支持概览", run("knowledge_read", {"path": "/资料/合同.pdf", "overview": True, "page": 3}).result["note"])
        self.assertEqual(client.await_args.args[1], {"conversation": "conv", "key": "资料/合同.pdf", "overview": True, "size": 10_000})
        client.return_value = {**old, "state": "ready", "next": None, "overview": True, "sections": 300,
                               "contents": [{"offset": 0, "title": "第一回", "chars": 900}, {"offset": -1, "title": "坏"}, "坏"]}
        output = run("knowledge_read", {"path": "/资料/合同.pdf", "overview": True})
        self.assertEqual(output.result["contents"], ["offset=0 第一回（900 字）"])
        self.assertIn("共 300 个部分", output.result["note"])
        self.assertIn("不是全文", output.result["note"])
        self.assertEqual(len(output.event["items"]), 2)
        ctx.limits["tool_result_bytes"] = 9600
        run("knowledge_read", {"path": "/资料/合同.pdf"})
        self.assertLess(client.await_args.args[1]["size"] * 3, 9600)
        ctx.limits.clear()
        # 不少模型把用不到的参数也填上 0、1 或空文字：等于从头读，不能因此报「没有这个位置」。
        client.reset_mock()
        run("knowledge_read", {"path": "资料/合同.pdf", "page": 1, "chapter": 0, "line": 1, "second": 0, "offset": 0, "overview": False})
        sent = client.await_args.args[1]
        self.assertEqual({key: sent.get(key) for key in ("key", "page", "chapter", "line", "second")},
                         {"key": "资料/合同.pdf", "page": None, "chapter": None, "line": None, "second": None})
        with self.assertRaisesRegex(ToolError, "knowledge_files"):
            run("knowledge_read", {"path": ""})
        # 只查一个文件：旧外壳返回的其他文件片段去掉。
        client.return_value = {"items": [hit("/资料/合同.pdf", "e1", page=12), hit("/资料/旧.txt", "new")]}
        output = run("knowledge_search", {"terms": ["违约金"], "path": "/资料/合同.pdf"})
        self.assertEqual((client.await_args.args[1]["key"], client.await_args.args[1]["limit"]), ("资料/合同.pdf", 15))
        self.assertEqual([item["path"] for item in output.result["passages"]], ["/资料/合同.pdf"])
        client.return_value = old
        client.return_value = {**client.return_value, "etag": "old"}
        with self.assertRaises(ToolError):
            run("knowledge_read", {"path": "/资料/合同.pdf"})
        client.return_value = {**client.return_value, "path": "/资料/旧.txt"}
        with self.assertRaises(ToolError):
            run("knowledge_read", {"path": "/资料/合同.pdf"})

        ctx.objects.metadata = SimpleNamespace(run_in_thread=AsyncMock(side_effect=lambda f, *args: f(*args)))
        ctx.objects.file_versions = Mock(return_value={key: (etag, 3, stamp) for key, etag in etags.items()})
        entry = {"path": "/资料/合同.pdf", "kind": "pdf", "size": 9, "state": "ready"}
        client.return_value = {"total": 101, "next": 100, "items": [
            {**entry, "etag": "e1"}, {**entry, "path": "/资料/旧.txt", "etag": "old"}, {**entry, "path": "/资料/没了.txt"}]}
        page = run("knowledge_files", {}).result
        self.assertEqual(page["files"], [{"path": "/资料/合同.pdf", "type": "pdf", "size": 3, "modified": "2026-03-01 09:30", "status": "已分析"}])
        self.assertEqual(page["next"], 100)
        self.assertEqual(ctx.objects.file_versions.call_count, 1)
        client.return_value = {"total": 1, "next": None, "items": [entry]}
        self.assertEqual(run("knowledge_files", {}).result["files"], [{"path": "/资料/合同.pdf", "type": None, "size": 3, "modified": "2026-03-01 09:30", "status": None}])
        client.return_value["items"] = [{**entry, "path": "/.tgdrive/private/合同.pdf"}]
        with self.assertRaises(ToolError):
            run("knowledge_files", {})
        ctx.environment = client_environment({"client": "desktop", "capabilities": ["transfers"]})
        with self.assertRaises(ToolError):
            run("knowledge_files", {})

    def test_knowledge_finds_the_file_by_name_inside_the_selected_bases(self):
        """模型只记得书名、写错文件夹或后缀时，由程序在选用的知识库里找到文件，不返回「找不到」。"""
        library = {"书/明清/金瓶梅.epub": "e1", "书/红楼梦（上）.txt": "e2", "书/红楼梦（下）.txt": "e3", "资料/2026 租房合同.pdf": "e4"}
        outside, calls = {"别处/日记.txt": "e5"}, []

        def head(_scope, key):
            if key not in {**library, **outside}:
                raise NotFoundError(key)
            return SimpleNamespace(etag={**library, **outside}[key], modified_at=0)

        async def client(name, args):
            calls.append((name, args.get("query") or args.get("key")))
            if name == "knowledge_files":
                found = [key for key in library if args["query"] in key]
                return {"total": len(found), "next": None, "items": [{"path": "/" + key, "etag": library[key]} for key in found]}
            if args.get("key") and args["key"] not in library:
                return {"error": "文件不在所选的知识库里"}
            key = args.get("key") or "书/明清/金瓶梅.epub"
            if name == "knowledge_read":
                return {"path": "/" + key, "etag": library[key], "state": "ready", "next": None, "segments": [{"text": "正文"}]}
            return {"bases": [], "items": [{"path": "/" + key, "etag": library[key], "text": "正文"}]}

        ctx = ToolContext(1, 7, "", SimpleNamespace(head_object=head), None, "files", "", {}, {}, client=client, conversation_id="conv",
                          environment=client_environment({"client": "desktop", "capabilities": ["knowledge"]}))
        run = lambda name, **args: asyncio.run(TOOLS[name].handler(ctx, args)).result
        search = lambda path: run("knowledge_search", terms=["陈经济"], path=path)

        for path in ("金瓶梅", "/金瓶梅", "/金瓶梅.epub", "/书/金瓶梅.txt", "/金瓶梅/"):
            with self.subTest(path=path):
                calls.clear()
                result = search(path)
                self.assertEqual(calls[-1], ("knowledge_search", "书/明清/金瓶梅.epub"), "仍只在这一本里查找")
                self.assertIn("/书/明清/金瓶梅.epub", result["note"])
                self.assertEqual(run("knowledge_read", path=path)["path"], "/书/明清/金瓶梅.epub")
        self.assertEqual(run("knowledge_read", path="租房合同")["path"], "/资料/2026 租房合同.pdf", "名称的一部分只对上一个文件")
        calls.clear()
        self.assertNotIn("note", search("/书/明清/金瓶梅.epub"), "路径写对时不多查一次，也没有说明")
        self.assertEqual(len(calls), 1)

        # 对不上或对上好几个：查找改为整个知识库，读取列出候选。选库以外的文件不当成知识库资料。
        for path, note in (("红楼梦", "红楼梦（上）"), ("水浒传", "没有叫"), ("/别处/日记.txt", "不在这次选用"), ("日记", "没有叫")):
            with self.subTest(path=path):
                result = search(path)
                self.assertIsNone(calls[-1][1])
                self.assertIn(note, result["note"])
                self.assertIn("整个知识库", result["note"])
                with self.assertRaisesRegex(ToolError, "" if "日记.txt" in path else note):
                    run("knowledge_read", path=path)

    def test_local_search_returns_verified_passages_and_follows_access_mode(self):
        names = {"local_search", "local_similar"}
        enabled = client_environment({"client": "desktop", "capabilities": ["local_search"]})
        self.assertFalse(names & set(tools_for(TOOLS, "desktop", DESKTOP)))
        self.assertLessEqual(names, set(tools_for(TOOLS, "desktop", enabled)))
        service = object.__new__(AssistantService)
        service._user_tools = lambda uid: TOOLS
        state = lambda env, private=False: SimpleNamespace(user_id=1, environment=env, channel="web", private=private)
        self.assertFalse(names & set(service._terminal_tools(state(enabled, True))), "私密对话不提供")
        off = client_environment({"client": "desktop", "capabilities": ["local_search_off"]})
        self.assertIn("查询本机内容", service._local_hint(state(off))[0], "没有打开时告诉模型怎么请用户打开")
        self.assertEqual(service._local_hint(state(off, True)) + service._local_hint(state(enabled)), [])

        objects = Mock()
        objects.head_object.side_effect = lambda scope, key: SimpleNamespace(etag="e1", modified_at=0.0)
        full = [False]
        item = {"path": "/音乐/琴师.mp3", "etag": "e1", "text": "再为你取出这把桐木琴", "second": 31.4, "partial": False}
        client = AsyncMock(return_value={"total": 9, "covered": 7, "items": [item, {**item, "etag": "旧版本"}]})
        ctx = ToolContext(1, 1, "音乐/", objects, None, "files", "音乐/", {}, {}, client=client, environment=enabled,
                          conversation_id="conv", auto_approve=lambda: full[0])
        run = lambda name, args: asyncio.run(TOOLS[name].handler(ctx, args))
        output = run("local_search", {"terms": ["再为你取出那把桐木琴", "桐木琴", "琴"]})
        self.assertEqual(client.await_args.args, ("local_search", {"root": "音乐/", "conversation": "conv", "full": False,
                                                                 "terms": ["再为你取出那把桐木琴", "桐木琴"], "limit": 8}))
        self.assertEqual([(m["path"], m["second"], m["text"]) for m in output.result["matches"]], [("/音乐/琴师.mp3", 31, "再为你取出这把桐木琴")])
        self.assertEqual(output.event["items"][0]["id"], output.result["matches"][0]["cite"])
        full[0] = True
        run("local_search", {"picture": "海边的日落"})
        self.assertIs(client.await_args.args[1]["full"], True, "完全访问不再询问")
        both = run("local_search", {"picture": "海边的日落", "terms": ["桐木琴"]})
        self.assertEqual([m.get("note") for m in both.result["matches"]], [None, None])
        self.assertEqual((len(both.event["items"]), client.await_args_list[-2].args[1].get("picture")), (2, "海边的日落"), "两种条件都查")
        shot = {"path": "/音乐/封面.png", "etag": "e1", "text": ""}
        client.return_value = {"total": 9, "covered": 7, "items": [shot, {**shot, "path": "/音乐/另一张.png", "maybe": True}]}
        alike = run("local_similar", {"path": "/音乐/封面.png"}).result
        self.assertEqual([m["note"] for m in alike["matches"]], ["画面相似", "可能相关，把握不大"])
        self.assertNotIn("maybe", alike["matches"][1])
        self.assertIn("把握不大", alike["note"])
        client.return_value = {"total": 9, "covered": 7, "items": []}
        self.assertIn("没有画面相近的图片", run("local_similar", {"path": "/音乐/封面.png"}).result["note"])
        client.return_value = {"total": 9, "covered": 7, "items": [{**item, "path": "/其他/a.mp3"}]}
        with self.assertRaises(ToolError):
            run("local_search", {"terms": ["桐木琴"]})
        with self.assertRaises(ToolError):
            run("local_search", {})

    def test_export_writes_citations_as_file_and_place(self):
        cite = lambda ident, path, **place: {"id": ident, "path": path, "etag": "e", **place}
        messages = [{"role": "tool", "created_at": 1, "event": {"type": "citations", "items": [
                        cite("kb:00000001", "a/合同.pdf", page=3), cite("kb:00000002", "a/手册.docx", line=2)]}},
                    {"role": "assistant", "created_at": 2, "text": "甲 `kb:00000001` 乙 kb:00000002 丙 `kb:0000000f`"}]
        text = render_markdown({"created_at": 1, "updated_at": 2}, messages, UTC, 3).decode()
        self.assertIn("甲 （合同.pdf 第 3 页） 乙 （手册.docx 第 2 段） 丙 `kb:0000000f`", text)

    def test_each_terminal_gets_its_own_tools(self):
        web, desktop, telegram = (set(tools_for(TOOLS, name, DESKTOP if name == "desktop" else {})) for name in TERMINALS)
        self.assertFalse(DESKTOP_ONLY & web, "网页端不提供桌面工具")
        self.assertLessEqual(WEB_ONLY, web)
        self.assertLessEqual(DESKTOP_ONLY, desktop)
        self.assertFalse(WEB_ONLY & desktop, "桌面端不再提供网页端的浏览器工具")
        self.assertIn("ui_generate_thumbnails", web & desktop, "两端共用生成封面")
        common = {name for name, spec in TOOLS.items() if spec.clients >= set(TERMINALS)}
        self.assertEqual(telegram, common, "Telegram 只有通用工具")
        self.assertFalse(DESKTOP_ONLY & set(tools_for(TOOLS, "web", DESKTOP)), "网页端声明桌面能力也没用")
        partial = set(tools_for(TOOLS, "desktop", {"client": "desktop", "capabilities": ["local_store"]}))
        self.assertIn("local_keep", partial)
        self.assertFalse({"transfer_status", "desktop_download", "music_play", "local_upload"} & partial, "缺少能力的工具不提供")
        self.assertIn("desktop_view", partial, "页面工具不需要额外能力")
        self.assertIn("subfolder", TOOLS["desktop_download"].parameters["properties"])
        self.assertNotIn("subfolder", TOOLS["ui_download"].parameters["properties"])
        self.assertIn("transfers", TOOLS["desktop_navigate"].parameters["properties"]["view"]["enum"])
        self.assertNotIn("transfers", TOOLS["ui_navigate"].parameters["properties"]["view"]["enum"])

    def test_admin_sees_terminal_of_every_tool(self):
        described = {tool["name"]: tool for tool in describe_tools({})}
        self.assertEqual(described["list_folder"]["terminal"], "common")
        self.assertEqual(described["list_folder"]["clients"], list(TERMINALS))
        self.assertEqual(described["ui_cache_files"]["terminal"], "web")
        self.assertEqual(described["local_keep"]["terminal"], "desktop")
        self.assertEqual(described["ui_generate_thumbnails"]["terminal"], "shared")
        self.assertTrue(all(tool["group"] not in ("browser", "desktop") for tool in described.values()))

    def test_prompt_follows_the_terminal(self):
        base = dict(date="2026-12-08", timezone="Asia/Shanghai", scope_root="/", can_write=True, can_read_text=False,
                    can_download=True)
        prompt = lambda terminal, environment: prompts.system_prompt(
            **base, terminal=terminal, environment=environment, guides=client_guides(tools := tools_for(TOOLS, terminal, environment)),
            tool_names=set(tools))
        web, desktop, telegram = prompt("web", {"client": "web"}), prompt("desktop", DESKTOP), prompt("telegram", {})
        self.assertIn("Tessera 网页聊天", web)
        self.assertIn("本机缓存在用户当前使用的浏览器里", web)
        self.assertIn("用 propose_downloads 的 urls 批量提交", web)
        self.assertNotIn("transfer_status", web)
        self.assertNotIn("music_play", web)
        self.assertIn("桌面应用", desktop)
        for name in ("transfer_status", "local_keep", "music_play", "local_upload", "desktop_open_share", "local_fetch_status"):
            self.assertIn(name, desktop)
        self.assertIn("先用 local_parse_download 在本机解析", desktop)
        self.assertNotIn("用 propose_downloads 的 urls 批量提交", desktop)
        old_desktop = prompt("desktop", {"client": "desktop", "capabilities": ["transfers"]})
        self.assertNotIn("local_parse_download", old_desktop)
        self.assertIn("用 propose_downloads 的 urls 批量提交", old_desktop)
        self.assertNotIn("ui_cache_files", desktop)
        self.assertNotIn("本机缓存在用户当前使用的浏览器里", desktop)
        self.assertIn("Telegram 机器人私聊", telegram)
        self.assertNotIn("ui_get_view", telegram)
        self.assertNotIn("ui_open_share", telegram, "Telegram 没有打开分享的工具")
        # 界面叫法按终端：桌面侧栏是「全部文件」「我的分享」「下载任务」，网页是「我的文件」「公开分享」「离线下载」。
        self.assertIn("「全部文件」", desktop)
        self.assertIn("「下载任务」", desktop)
        self.assertIn("选择「分享」", desktop)
        self.assertNotIn("「我的文件」「私密空间」", desktop)
        self.assertIn("「我的文件」", web)
        self.assertIn("「离线下载」", web)
        self.assertNotIn("「下载任务」", web)
        self.assertIn("Tessera 网页", telegram)
        # 没有自报环境与公开配置时不输出空的 {}。
        self.assertNotIn("客户端自报环境", telegram)

    def test_local_parse_client_bridge_allows_the_downloader_to_prepare(self):
        async def run():
            state = SimpleNamespace(listeners=1, client_waiters={})

            async def respond(event):
                self.assertGreaterEqual(event["expires_at"] - time.time(), LOCAL_FETCH_PARSE_SECONDS - 1)
                state.client_waiters[event["call_id"]].set_result({"candidates": []})

            state.emit = respond
            result = await AssistantService._client_call(None, state, "parse", "local_fetch_parse", {})
            self.assertEqual(result, {"candidates": []})

        asyncio.run(run())

    def test_local_fetch_status_keeps_recent_tasks_inside_the_scope(self):
        async def run():
            task = {"destination": "Videos/", "name": "节目.mp4", "status": "uploading", "phase": "uploading", "percent": 37.4}
            client = AsyncMock(return_value={"tasks": [
                task, {**task, "name": "已完成.mp4", "status": "done"}, {**task, "destination": "Other/"},
                {**task, "destination": ".tgdrive/private/"}, {**task, "destination": "Videos/../Other/"},
            ]})
            ctx = ToolContext(1, 1, "Videos/", None, None, "downloads", "Videos/", {}, {}, client=client)
            output = await local_fetch_status(ctx, {"status": "active"})
            client.assert_awaited_once_with("local_fetch_status", {"root": "Videos/", "status": "active", "private": False, "limit": 40})
            self.assertEqual(output.result["tasks"], [{"destination": "/Videos/", "name": "节目.mp4", "status": "uploading",
                                                       "phase": "uploading", "percent": 37, "waiting_access": False}])

        asyncio.run(run())

    def test_local_fetch_default_card_and_result_recall(self):
        async def run():
            trace = Mock()
            trace.create_collection.return_value = "local"
            client = AsyncMock(return_value={"candidates": [
                {"ticket": "t1", "name": "节目.mp4", "group": "g1", "variant": "1080p"},
                {"ticket": "t2", "name": "节目.mp4", "group": "g1", "variant": "720p"},
            ]})
            ctx = ToolContext(1, 1, "", None, None, "downloads", "", {}, {}, client=client, trace=trace, conversation_id="conv")
            parsed = await local_parse_download(ctx, {"text": "https://cdn.example.com/show/index.m3u8"})
            self.assertEqual(parsed.result["count"], 2)
            self.assertNotIn("ticket", parsed.result["candidates"][0])
            trace.collection.return_value = {"id": "local", "kind": "collection", "conversation_id": "conv", "source": None,
                                             **{key: trace.create_collection.call_args.kwargs[key] for key in ("rule", "urls")}}
            recalled = await get_collection(ctx, {"collection_id": "local"})
            self.assertEqual(recalled.result["kind"], "local")
            self.assertEqual(recalled.result["items"][1]["group"], "g1")
            self.assertNotIn("ticket", recalled.result["items"][0])
            card = await local_propose_downloads(ctx, {"collection_id": "local", "target": "/"})
            self.assertEqual([item["ticket"] for item in card.event["items"]], ["t1"])

        asyncio.run(run())

    def test_server_cannot_propose_restarting_a_legacy_task(self):
        async def run():
            offline, objects, propose = Mock(), Mock(), AsyncMock()
            objects.metadata.db.execute.return_value = [{"id": 1, "key": "Videos/show.mp4", "status": "failed", "kind": "hls", "platform": None}]
            ctx = ToolContext(1, 1, "Videos/", objects, offline, "downloads", "Videos/", {}, {}, propose=propose)
            with self.assertRaisesRegex(ToolError, "请在桌面版"):
                await propose_download_control(ctx, {"ids": [1], "op": "restart"})
            propose.assert_not_awaited()

        asyncio.run(run())


class DesktopToolTests(ActionHelpers, AssistantCase):
    async def ready(self, files=(), location=""):
        admin, _, model = await self.setup_assistant()
        self.model_id = model["id"]
        for key in files:
            await self.put(key, key.encode())
        user = await self.client.login("user", "alice@example.com", "alice password")
        return admin, user, await self.start_conversation(user, location)

    async def client_call(self, user, conversation, text, result, **extra):
        """发出一条消息，等待第一次 client_call，回传 result，返回 (事件, 工具消息)。"""
        status, data = await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation}/messages",
                                      {"text": text, "environment": DESKTOP, **extra}, user)
        self.assertEqual(status, 201, data)
        state = self.service.runs[data["run_id"]]
        state.listeners += 1
        calls = []
        for _ in range(200):
            calls = [event for event in state.events if event["type"] == "client_call"]
            if calls:
                break
            await asyncio.sleep(0.01)
        event = calls[0]
        status, _ = await self.req("POST", f"/api/user/v1/assistant/runs/{data['run_id']}/client-results",
                                   {"call_id": event["call_id"], "result": result}, user)
        self.assertEqual(status, 204)
        await state.task
        return event, (await self.tool_results(user, conversation))[-1]

    def test_strict_knowledge_isolated_history_stream_and_document_citations(self):
        async def run():
            _, user, conversation = await self.ready(["甲.txt", "乙.txt"])
            self.model.replies = [answer("此前的对话资料")]
            await self.send(user, conversation, "上一轮不作为依据")
            env = {"client": "desktop", "capabilities": ["knowledge", "local_search"], "knowledge_only": True}
            def reply(messages, tools):
                import re
                citations = list(dict.fromkeys(re.findall(r"kb:[0-9a-f]{8}", str(messages))))
                return answer("按原文对比 " + " ".join(citations))
            self.model.replies = [call("knowledge_search", terms=["付款"]), reply]
            items = [{"path": "/" + name, "text": "付款条款", "selected": True, "index": 0,
                      "etag": self.app.objects.head_object(Scope(self.alice.bucket_id), name).etag} for name in ("甲.txt", "乙.txt")]
            event, result = await self.client_call(user, conversation, "对比两份资料", {"items": items}, environment=env)
            self.assertEqual(event["name"], "knowledge_search")
            self.assertEqual(result["status"], "ok")
            last = self.model.calls[-1]
            self.assertEqual(set(last["tools"]), {"knowledge_search", "knowledge_read", "knowledge_files"})
            asked = next(m for m in last["messages"] if m["role"] == "user")["content"]
            self.assertIn("[之前的问答]", asked)
            self.assertIn("用户：上一轮不作为依据", asked)
            self.assertTrue(asked.endswith("[当前问题]\n对比两份资料"))
            self.assertNotIn("此前的对话资料", str(last["messages"]))
            self.assertIn("付款条款", str(last["messages"]))
            messages = await self.messages(user, conversation)
            self.assertEqual([m.get("knowledge_only") for m in messages if m["role"] == "user"], [None, True], "记录里能看出哪一轮开着开关")
            exported = render_markdown({"created_at": 1, "updated_at": 2}, messages, UTC, 3).decode()
            self.assertEqual(exported.count("仅依据知识库：开"), 1)
            final = [m for m in messages if m["role"] == "assistant"][-1]
            self.assertEqual(final["text"].count("kb:"), 2)
            self.assertEqual({item["quote"] for item in result["event"]["items"]}, {"付款条款"}, "引用随带原文")
            # 追问：上一轮只查了知识库、引用也都核对过，回答作为背景带上，但去掉编号，不能直接拿来当依据。
            self.model.replies = [answer("第二份更宽松 " + " ".join(sorted(set(__import__("re").findall(r"kb:[0-9a-f]{8}", final["text"]))))), answer("仍然没有查")]
            await self.send(user, conversation, "那第二份呢", environment=env)
            asked = next(m for m in self.model.calls[-1]["messages"] if m["role"] == "user")["content"]
            self.assertIn("助手：按原文对比", asked)
            self.assertIn("path 用这里的完整路径：/甲.txt、/乙.txt", asked, "追问时不用再猜文件在哪里")
            self.assertNotIn("kb:", asked)
            self.assertNotIn("此前的对话资料", asked)
            self.assertIn("没有足够的可核验资料", [m for m in await self.messages(user, conversation) if m["role"] == "assistant"][-1]["text"])
            self.assertNotIn("knowledge_verified", final)
            self.assertEqual([e["knowledge_verified"] for e in self.service.runs[final["run_id"]].events if "knowledge_verified" in e], [True])
            self.assertFalse(any(e["type"] == "text_delta" for e in self.service.runs[final["run_id"]].events))
        self.run_async(run())

    def test_desktop_tools_reach_the_model_only_from_the_desktop(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt"])
            self.service.config.write_raw("on_demand_tools", 0)
            self.model.replies = [answer("好")]
            await self.send(user, conversation, "你好")
            self.assertFalse(DESKTOP_ONLY & set(self.model.calls[-1]["tools"]))
            self.model.replies = [answer("好")]
            await self.send(user, conversation, "你好", environment=DESKTOP)
            self.assertLessEqual(DESKTOP_ONLY, set(self.model.calls[-1]["tools"]))
            # 网页端即使点名调用桌面工具也不会执行。
            self.model.replies = [call("transfer_status"), answer("好")]
            await self.send(user, conversation, "看看传输")
            tool = (await self.tool_results(user, conversation))[-1]
            self.assertEqual(tool["status"], "error")
            self.assertIn("不存在", tool["result"]["error"])
        self.run_async(run())

    def test_download_card_and_full_access_auto_queue(self):
        async def run():
            admin, user, conversation = await self.ready(["Docs/a.txt", "Docs/sub/b.txt"])
            self.model.replies = [call("desktop_download", paths=["/Docs/a.txt", "/Docs/sub/"], subfolder="资料/2026"),
                                  call("desktop_download", paths=["/Docs/a.txt"], subfolder="../x"), answer("好")]
            await self.send(user, conversation, "下载", environment=DESKTOP)
            first, second = (await self.tool_results(user, conversation))[-2:]
            event = first["event"]
            self.assertEqual((event["action"], event["subfolder"]), ("download", "资料/2026"))
            self.assertEqual(event["items"][0]["path"], "Docs/a.txt")
            self.assertTrue(event["items"][0]["etag"])
            self.assertEqual(event["items"][1], {"path": "Docs/sub/", "folder": True})
            self.assertEqual(second["status"], "error", "子文件夹不能跳出下载位置")

            await self.req("POST", "/api/admin/v1/assistant/settings", {"full_access": True}, admin)
            await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation}/update", {"access_mode": "full"}, user)
            self.service._client_call = AsyncMock(return_value={"ok": 2, "skipped": 0, "note": "已加入传输队列"})
            self.model.replies = [call("desktop_download", paths=["/Docs/a.txt", "/Docs/sub/"]), call("desktop_copy", text="清单"), answer("好")]
            await self.send(user, conversation, "直接下载", environment=DESKTOP)
            download, copy = (await self.tool_results(user, conversation))[-2:]
            self.assertTrue(download["result"]["auto"])
            self.assertIsNone(download["event"])
            self.assertTrue(copy["result"]["auto"])
            self.assertEqual(copy["result"]["ok"], 1, "复制没有条目，按一项计数")
            self.assertEqual([entry.args[2] for entry in self.service._client_call.await_args_list], ["ui_download", "ui_copy"])
            # 网页端的下载仍然需要用户点击。
            self.service._client_call.reset_mock()
            self.model.replies = [call("ui_download", paths=["/Docs/a.txt"]), answer("好")]
            await self.send(user, conversation, "网页下载")
            tool = (await self.tool_results(user, conversation))[-1]
            self.assertEqual(tool["event"]["action"], "download")
            self.service._client_call.assert_not_awaited()
        self.run_async(run())

    def test_local_open_card(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt"])
            self.model.replies = [call("local_open", path="/Docs/a.txt"), call("local_open", path="/Docs/"),
                                  call("local_open", path="/.tgdrive/private/x.txt"), answer("好")]
            await self.send(user, conversation, "用本机应用打开", environment=DESKTOP)
            tools = (await self.tool_results(user, conversation))[-3:]
            self.assertEqual(tools[0]["event"]["action"], "local_open")
            self.assertEqual(tools[0]["event"]["path"], "Docs/a.txt")
            self.assertTrue(tools[0]["event"]["etag"])
            self.assertEqual([tool["status"] for tool in tools[1:]], ["error", "error"])
        self.run_async(run())

    def test_transfer_status_filters_tasks(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt"], location="Docs/")
            self.model.replies = [call("transfer_status", state="failed"), answer("好")]
            result = {"downloads": [
                {"id": "d1", "path": "Docs/a.txt", "status": "failed", "bytes": 3, "size": 10, "error": "网络中断", "saved_as": "a.txt"},
                {"id": "d2", "path": "Docs/b.txt", "status": "done", "bytes": 10, "size": 10},
                {"id": "d3", "path": "Other/c.txt", "status": "failed"},
                {"id": "../x", "path": "Docs/x.txt", "status": "failed"}],
                "uploads": [{"id": "u1", "path": ".tgdrive/private/p/", "status": "failed"},
                            {"id": "u2", "path": "Docs/new/", "status": "failed", "error": "空间已满"}],
                "store": {"downloading": 1, "queued": 2, "pending_bytes": 4096}}
            event, tool = await self.client_call(user, conversation, "哪些失败了", result)
            self.assertEqual((event["name"], event["args"]), ("transfer_status", {"kind": "all", "state": "failed", "root": "Docs/"}))
            payload = tool["result"]
            self.assertEqual([(task["id"], task["kind"]) for task in payload["tasks"]], [("d1", "download"), ("u2", "upload")])
            self.assertEqual(payload["tasks"][0]["error"], "网络中断")
            self.assertEqual(payload["tasks"][0]["saved_as"], "a.txt")
            self.assertEqual(payload["hidden"], 3, "作用域外、私密空间与编号不正确的任务不交给模型")
            self.assertEqual(payload["keep_on_device"]["queued"], 2)
        self.run_async(run())

    def test_transfer_control_cancel_requires_full_access(self):
        async def run():
            admin, user, conversation = await self.ready()
            self.model.replies = [call("transfer_control", action="cancel", ids=["d1"]),
                                  call("transfer_control", action="retry", ids=["../d1"]), answer("好")]
            await self.send(user, conversation, "取消", environment=DESKTOP)
            cancel, invalid = (await self.tool_results(user, conversation))[-2:]
            self.assertIn("审批模式", cancel["result"]["error"])
            self.assertEqual(invalid["status"], "error")
            self.model.replies = [call("transfer_control", action="retry", ids=["d1", "d1"]), answer("好")]
            event, tool = await self.client_call(user, conversation, "重试", {"ok": 1, "missing": 5})
            self.assertEqual(event["args"], {"action": "retry", "ids": ["d1"], "root": ""})
            self.assertEqual((tool["result"]["ok"], tool["result"].get("missing")), (1, None), "回传的数量不超过发出的编号数")
            await self.req("POST", "/api/admin/v1/assistant/settings", {"full_access": True}, admin)
            await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation}/update", {"access_mode": "full"}, user)
            self.model.replies = [call("transfer_control", action="cancel", ids=["d1"]), answer("好")]
            event, tool = await self.client_call(user, conversation, "取消", {"ok": 1})
            self.assertEqual(event["args"]["action"], "cancel")
            self.assertEqual(tool["status"], "ok")
        self.run_async(run())

    def test_cache_status_uses_local_states_on_desktop(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt", "Docs/b.txt"], location="Docs/")
            self.model.replies = [call("local_status", paths=["/Docs/"]), answer("好")]
            result = {"available": True, "client": "desktop",
                      "device": {"normal_bytes": 10, "normal_limit_bytes": 100, "pinned_bytes": 5, "free_bytes": 1000},
                      "items": [{"path": "Docs/a.txt", "state": "pinned", "percent": 50}, {"path": "Docs/b.txt", "state": "manual"}]}
            _, tool = await self.client_call(user, conversation, "本机有吗", result)
            payload = tool["result"]
            self.assertEqual([(item["state"], item.get("percent")) for item in payload["items"]], [("pinned", 50), ("cloud", None)])
            self.assertEqual(payload["device"]["pinned_bytes"], 5)
            self.assertIn("本机存储", tool["summary"])
        self.run_async(run())

    def test_music_play_builds_a_playlist(self):
        async def run():
            _, user, conversation = await self.ready(["Music/b.mp3", "Music/a.mp3", "Music/cover.jpg", "Music/sub/c.flac"], location="Music/")
            self.model.replies = [call("music_play", paths=["/Music/"], start="/Music/b.mp3"), answer("好")]
            event, tool = await self.client_call(user, conversation, "播放音乐", {"ok": True})
            self.assertEqual(event["name"], "music_play")
            self.assertEqual([item["path"] for item in event["args"]["items"]], ["Music/a.mp3", "Music/b.mp3"], "只放音乐，按名称排列")
            self.assertEqual((event["args"]["start"], event["args"]["label"]), (1, "Music"))
            self.assertTrue(event["args"]["items"][0]["etag"])
            self.assertEqual((tool["result"]["first"], tool["result"]["tracks"]), ("/Music/b.mp3", 2))
            self.model.replies = [call("music_play", paths=["/Music/"], recursive=True, shuffle=True, start="/Music/sub/c.flac"), answer("好")]
            event, _ = await self.client_call(user, conversation, "随机播放", {"ok": True})
            self.assertEqual(event["args"]["start"], 0)
            self.assertEqual(event["args"]["items"][0]["path"], "Music/sub/c.flac", "打乱时指定的歌曲仍是第一首")
            self.assertEqual(len(event["args"]["items"]), 3)
            self.model.replies = [call("music_play", paths=["/Music/cover.jpg"]), call("music_play", paths=["/Music/"], start="/Music/x.mp3"),
                                  answer("好")]
            await self.send(user, conversation, "播放图片", environment=DESKTOP)
            no_audio, bad_start = (await self.tool_results(user, conversation))[-2:]
            self.assertIn("没有可以播放的音乐", no_audio["result"]["error"])
            self.assertIn("不在播放列表里", bad_start["result"]["error"])
        self.run_async(run())

    def test_music_control_hides_tracks_outside_the_scope(self):
        async def run():
            _, user, conversation = await self.ready(["Music/a.mp3"], location="Music/")
            self.model.replies = [call("music_control", action="pause"), answer("好")]
            playing = {"playing": False, "mode": "loop", "position": 12.7, "duration": 200,
                       "track": {"path": "Music/a.mp3", "title": "回声", "artist": "山谷"}}
            event, tool = await self.client_call(user, conversation, "暂停", playing)
            self.assertEqual(event["args"], {"action": "pause"})
            self.assertEqual({key: tool["result"][key] for key in ("playing", "mode", "position", "title", "path")},
                             {"playing": False, "mode": "loop", "position": 12, "title": "回声", "path": "/Music/a.mp3"})
            self.model.replies = [call("music_control", action="status"), answer("好")]
            _, tool = await self.client_call(user, conversation, "在放什么", {**playing, "track": {"path": "Other/x.mp3", "title": "秘密"}})
            self.assertNotIn("title", tool["result"], "作用域外的歌曲不显示名称")
            self.assertNotIn("秘密", tool["summary"])
            self.model.replies = [call("music_control", action="mode"), answer("好")]
            await self.send(user, conversation, "换模式", environment=DESKTOP)
            self.assertIn("mode", (await self.tool_results(user, conversation))[-1]["result"]["error"])
        self.run_async(run())

    def test_local_upload_card(self):
        async def run():
            _, user, conversation = await self.ready(["Docs/a.txt"])
            self.model.replies = [call("local_upload", target="/Docs/", kind="folder"), call("local_upload", target="/新相册/"),
                                  call("local_upload", target="/Docs/", kind="disk"), answer("好")]
            await self.send(user, conversation, "上传", environment=DESKTOP)
            folder, new, invalid = (await self.tool_results(user, conversation))[-3:]
            self.assertEqual({key: folder["event"][key] for key in ("action", "target", "kind")},
                             {"action": "upload", "target": "Docs/", "kind": "folder"})
            self.assertIn("自动创建", new["result"]["note"])
            self.assertEqual(invalid["status"], "error")
        self.run_async(run())

    def test_local_download_parses_on_the_desktop_and_proposes_a_card(self):
        async def run():
            admin, user, conversation = await self.ready(["Videos/a.txt"])
            candidates = [{"ticket": "f_abc123", "name": "节目.mp4", "size": 2048, "variant": "1080p", "group": "g0", "kind": "hls", "warnings": []},
                          {"ticket": "f_abc124", "name": "节目.mp4", "size": 1024, "variant": "720p", "group": "g0", "kind": "hls"},
                          {"ticket": "bad ticket", "name": "x"}]
            self.model.replies = [call("local_parse_download", text="https://cdn.example.com/show/index.m3u8"), answer("好")]
            event, tool = await self.client_call(user, conversation, "下载这个 m3u8", {"candidates": candidates})
            self.assertEqual((event["name"], event["args"]["text"]), ("local_fetch_parse", "https://cdn.example.com/show/index.m3u8"))
            self.assertEqual(tool["status"], "ok", tool)
            self.assertEqual([item["variant"] for item in tool["result"]["candidates"]], ["1080p", "720p"], "无效票据被丢弃")
            self.assertNotIn("ticket", tool["result"]["candidates"][0], "票据不交给模型")
            collection = tool["result"]["collection_id"]

            self.model.replies = [call("local_propose_downloads", collection_id=collection, target="/Videos/"),
                                  call("propose_downloads", collection_id=collection, target="/Videos/"), answer("好")]
            await self.send(user, conversation, "保存第一个", environment=DESKTOP)
            card, server = (await self.tool_results(user, conversation))[-2:]
            self.assertEqual({key: card["event"][key] for key in ("action", "target", "size")}, {"action": "local_fetch", "target": "Videos/", "size": 2048})
            self.assertEqual(card["event"]["items"], [{"ticket": "f_abc123", "name": "节目.mp4", "size": 2048, "variant": "1080p"}],
                             "默认只选同一视频的第一种清晰度")
            self.assertEqual(server["status"], "error", "本机结果不能交给服务器")

            # 本机不能处理时提示改用服务器。
            self.model.replies = [call("local_parse_download", text="https://x.com/u/status/1"), answer("好")]
            _, tool = await self.client_call(user, conversation, "下载这条帖子", {"server": "images"})
            self.assertTrue(tool["result"]["needs_server"])
            self.assertIn("parse_download_source", tool["result"]["note"])

            # 完全访问下直接加入本机下载任务。
            await self.req("POST", "/api/admin/v1/assistant/settings", {"full_access": True}, admin)
            await self.req("POST", f"/api/user/v1/assistant/conversations/{conversation}/update", {"access_mode": "full"}, user)
            self.service._client_call = AsyncMock(return_value={"ok": 1, "skipped": 0})
            self.model.replies = [call("local_propose_downloads", collection_id=collection, indices=[1], target="/Videos/"), answer("好")]
            await self.send(user, conversation, "直接下载", environment=DESKTOP)
            tool = (await self.tool_results(user, conversation))[-1]
            self.assertTrue(tool["result"]["auto"])
            self.assertEqual(self.service._client_call.await_args.args[2], "local_fetch_add")
        self.run_async(run())


# ---- 桌面端的本机文件夹与文件夹同步工具（docs/assistant-design.md §61）：只在桌面应用的普通对话提供；回传内容逐项核对； ----

FOLDER = {"id": "0123456789ab", "name": "下载", "available": True}
ENVIRONMENT = client_environment({"client": "desktop", "capabilities": ["local_folders", "local_folder_upload", "folder_sync"]})
FOLDER_TOOLS = {"local_folders", "request_local_folder", "list_local_files", "upload_local_files"}
SYNC_TOOLS = {"sync_status", "sync_control"}


class DesktopToolCase(unittest.TestCase):
    def setUp(self):
        self.existing: set[str] = set()
        self.answers: dict = {"local_folders": {"folders": [FOLDER, {"id": "../x", "name": "坏"}, 3]}}
        self.calls: list = []

        async def client(op, args):
            self.calls.append((op, args))
            return self.answers.get(op, {})

        db = Mock()
        db.execute.side_effect = lambda sql, args: SimpleNamespace(fetchone=lambda: (1,) if args[1] in self.existing else None)
        self.taints: list = []
        self.ctx = ToolContext(1, 1, "", SimpleNamespace(metadata=SimpleNamespace(db=db)), None, "files", "", {}, {}, client=AsyncMock(side_effect=client),
                               environment=ENVIRONMENT, conversation_id="conv", taint=self.taints.append)

    def run_tool(self, name, args):
        return asyncio.run(TOOLS[name].handler(self.ctx, args))

    def fails(self, name, args, pattern=""):
        with self.assertRaisesRegex(ToolError, pattern):
            self.run_tool(name, args)


class AvailabilityTests(unittest.TestCase):
    def test_only_capable_desktop_apps_outside_private_space_get_them(self):
        names = FOLDER_TOOLS | SYNC_TOOLS
        self.assertFalse(names & set(tools_for(TOOLS, "web", ENVIRONMENT)))
        self.assertFalse(names & set(tools_for(TOOLS, "telegram", {})))
        self.assertFalse(names & set(tools_for(TOOLS, "desktop", client_environment({"client": "desktop", "capabilities": ["upload"]}))))
        self.assertLessEqual(names, set(tools_for(TOOLS, "desktop", ENVIRONMENT)))
        only = set(tools_for(TOOLS, "desktop", client_environment({"client": "desktop", "capabilities": ["local_folders"]})))
        self.assertEqual(names & only, FOLDER_TOOLS - {"upload_local_files"}, "没有打开文件夹同步时不提供同步工具；不能保证只新建的桌面版不提供上传")
        service = object.__new__(AssistantService)
        service._user_tools = lambda uid: TOOLS
        state = SimpleNamespace(user_id=1, environment=ENVIRONMENT, channel="web", private=True)
        self.assertFalse(names & set(service._terminal_tools(state)), "私密对话不提供")


class LocalFolderToolTests(DesktopToolCase):
    def test_lists_files_of_allowed_folders_only(self):
        self.assertEqual(self.run_tool("local_folders", {}).result["folders"], [FOLDER])
        self.fails("list_local_files", {"folder": "桌面"}, "没有允许")
        self.fails("list_local_files", {"folder": "/Users/a/Desktop"}, "没有允许")
        self.fails("list_local_files", {"folder": "下载", "dir": "../文稿"}, "相对路径")
        self.fails("list_local_files", {"folder": "下载", "extensions": ["pdf/.."]}, "扩展名")
        self.assertNotIn("local_folder_scan", [op for op, _ in self.calls], "参数不合格时不访问电脑")
        self.answers["local_folder_scan"] = {"files": [{"path": "发票/三月.pdf", "size": 30, "modified": 1_770_000_000}, {"path": "/Users/a/秘密.txt", "size": 1}, {"path": "../b", "size": 1}, "x"],
                                             "folders": ["发票/", "../上级/"], "total": 3, "bytes": 90, "incomplete": True}
        result = self.run_tool("list_local_files", {"folder": "下载", "type": "document", "recursive": True, "sort": "modified", "modified_after": "2026-01-01"}).result
        self.assertEqual(([item["path"] for item in result["files"]], result["subfolders"], result["next_offset"]), (["发票/三月.pdf"], ["发票/"], 1))
        self.assertIn("没有全部看完", result["note"])
        args = self.calls[-1][1]
        self.assertEqual((args["id"], args["sort"], args["descending"], args["filter"]["recursive"]), (FOLDER["id"], "modified", True, True))
        self.assertIn("pdf", args["filter"]["extensions"])
        self.assertIsInstance(args["filter"]["after"], int)
        self.assertEqual(self.taints, ["读取过本机文件名"], "文件名会影响之后的联网确认")
        self.answers["local_folders"] = {"folders": [{**FOLDER, "available": False}]}
        self.fails("list_local_files", {"folder": "下载"}, "打不开")

    def test_upload_card_keeps_existing_files_and_never_takes_absolute_paths(self):
        for source, to in (("/etc/passwd", None), ("../a", None), ("a\\b", None), ("a.pdf", "../../b"), ("a.pdf", ".tgdrive/x")):
            self.fails("upload_local_files", {"folder": "下载", "target": "/文档", "files": [{"from": source, **({"to": to} if to else {})}]}, "相对路径")
        self.fails("upload_local_files", {"folder": "下载", "target": "/文档"}, "只能给出一项")
        self.answers["local_folder_check"] = {"files": [{"path": "三月.pdf", "size": 30}, {"path": "四月.pdf", "size": 40, "modified": 1_770_000_000}, {"path": "没有要的.pdf", "size": 1}]}
        self.existing.add("文档/三月.pdf")
        files = [{"from": "三月.pdf"}, {"from": "四月.pdf", "to": "2026/四月发票.pdf"}]
        output = self.run_tool("upload_local_files", {"folder": "下载", "target": "/文档", "files": files})
        self.assertEqual(output.event["items"], [{"from": "四月.pdf", "path": "文档/2026/四月发票.pdf", "size": 40, "modified": 1_770_000_000}])
        self.assertEqual(output.event["conflict"], "skip")
        self.assertEqual((output.event["action"], output.event["folder"], output.event["target"], output.result["skipped"]), ("folder_upload", FOLDER["id"], "文档/", 1))
        output = self.run_tool("upload_local_files", {"folder": "下载", "target": "/文档", "files": files, "conflict": "suffix"})
        self.assertEqual([item["path"] for item in output.event["items"]], ["文档/三月 (1).pdf", "文档/2026/四月发票.pdf"])

    def test_upload_by_condition_keeps_subfolders_and_is_limited(self):
        self.answers["local_folder_scan"] = {"files": [{"path": "照片/春/a.jpg", "size": 1}, {"path": "照片/b.jpg", "size": 2}], "total": 2, "bytes": 3}
        output = self.run_tool("upload_local_files", {"folder": "下载", "target": "/相册", "match": {"dir": "照片", "type": "image", "recursive": True}})
        self.assertEqual([item["path"] for item in output.event["items"]], ["相册/春/a.jpg", "相册/b.jpg"])
        self.assertNotIn("partial", output.event)
        self.answers["local_folder_scan"]["incomplete"] = True
        output = self.run_tool("upload_local_files", {"folder": "下载", "target": "/相册", "match": {"dir": "照片", "type": "image", "recursive": True}})
        self.assertTrue(output.event["partial"], "没有看完整个文件夹时卡片要说明")
        self.assertIn("没有全部看完", output.result["note"])
        self.answers["local_folder_scan"]["total"] = 501
        self.fails("upload_local_files", {"folder": "下载", "target": "/相册", "match": {"type": "image"}}, "超过单次上限")

    def test_choosing_a_folder_ends_the_turn_with_a_card(self):
        output = self.run_tool("request_local_folder", {"reason": "选择下载文件夹"})
        self.assertTrue(output.ends_turn)
        self.assertEqual(output.event, {"type": "browser", "action": "folder_request", "reason": "选择下载文件夹"})


class SyncToolTests(DesktopToolCase):
    def setUp(self):
        super().setUp()
        pair = lambda ident, remote, **extra: {"id": ident, "name": remote.rstrip("/").rsplit("/")[-1], "remote": remote, "status": "synced", "files": 3, "syncedAt": 1_770_000_000_000, **extra}
        self.answers["sync_list"] = {"pairs": [pair("p1", "工作/文档/", status="attention", conflicts=1, held={"remote": 40}, message="找不到 /Users/a/文档"),
                                               pair("p2", "个人/", status="paused", message="电量不足时暂停")]}

    def test_reports_reasons_without_local_paths_and_stays_in_scope(self):
        folders = self.run_tool("sync_status", {}).result["folders"]
        self.assertEqual([(item["folder"], item["status"], item["reason"]) for item in folders],
                         [("/工作/文档/", "需要处理", "详情请在「同步」页查看"), ("/个人/", "已暂停", "电量不足时暂停")])
        self.assertEqual((folders[0]["conflicts"], folders[0]["deletes_waiting_confirmation"]), (1, 40))
        self.answers["sync_detail"] = {"conflicts": [{"path": "a.txt", "copy": "a (冲突).txt", "original": {"size": 1, "modified": 1_770_000_000_000}}],
                                       "issues": [{"path": "b.txt", "message": "文件正被占用"}], "activity": [{"kind": "upload", "path": "c.txt"}],
                                       "held": {"remote": {"count": 40, "paths": ["d.txt"]}}}
        detail = self.run_tool("sync_status", {"folder": "/工作/文档"}).result
        self.assertEqual((detail["conflict_files"][0]["other_copy"], detail["problem_files"][0]["reason"], detail["deletes_in_cloud"]["count"], detail["recent"][0]["what"]),
                         ("a (冲突).txt", "文件正被占用", 40, "上传到云端"))
        self.assertNotIn("/Users/", str(detail))
        self.ctx.scope_root = "个人/"
        scoped = self.run_tool("sync_status", {}).result
        self.assertEqual(([item["folder"] for item in scoped["folders"]], "1 个" in scoped["note"]), (["/个人/"], True))
        self.fails("sync_status", {"folder": "工作/文档"}, "没有这个同步文件夹")

    def test_control_only_starts_pauses_and_resumes(self):
        self.run_tool("sync_control", {"action": "now"})
        self.assertEqual(self.calls[-1], ("sync_control", {"action": "now", "ids": ["p1"]}), "已暂停的不检查")
        self.fails("sync_control", {"action": "now", "folder": "个人"}, "先继续")
        self.run_tool("sync_control", {"action": "resume", "folder": "个人"})
        self.assertEqual(self.calls[-1][1], {"action": "resume", "ids": ["p2"]})
        self.fails("sync_control", {"action": "confirm-delete"}, "不正确")
