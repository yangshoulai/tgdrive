"""桌面端的本机文件夹与文件夹同步工具（docs/assistant-design.md §61）：只在桌面应用的普通对话提供；回传内容逐项核对；
上传只给出相对路径与目标、不覆盖已有文件；同步状态不泄露本机路径，也不越出访问范围。"""

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from tgdrive.assistant.knowledge import client_environment
from tgdrive.assistant.service import AssistantService
from tgdrive.assistant.tools import TOOLS, ToolContext, ToolError, tools_for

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


if __name__ == "__main__":
    unittest.main()
