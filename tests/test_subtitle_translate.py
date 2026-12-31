"""字幕翻译：时间不变、缺漏重试、断点续做、权限与额度、保存与替换。"""
import asyncio
import json
import time
import unittest

from tests.test_assistant import AssistantCase, answer
from tgdrive.assistant.providers import ProviderError, Reply
from tgdrive.assistant.subtitles import parse_cues, parse_reply, render
from tgdrive.objects import Scope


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


if __name__ == "__main__":
    unittest.main()
