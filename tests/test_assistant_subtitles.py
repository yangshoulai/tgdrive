"""助手的字幕翻译工具（docs/assistant-design.md §61）：挑选字幕、跳过已有中文、确认后入队、进度与作用域。"""
import asyncio
import unittest

from tests.test_assistant import AssistantCase, answer, call
from tests.test_subtitle_translate import Translator, srt
from tgdrive.objects import Scope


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


if __name__ == "__main__":
    unittest.main()
