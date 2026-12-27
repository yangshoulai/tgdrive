"""文件助手按拍摄时间与媒体信息改名、归类（设计 §7.3）。"""
import json
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

from tests.test_assistant import AssistantCase, call
from tests.test_assistant_actions import ActionHelpers
from tests.test_library import exif_jpeg, heic
from tgdrive import photo_time
from tgdrive.assistant.naming import MissingValue, clean, render_name
from tgdrive.assistant.tools import ToolError
from tgdrive.objects import Scope


class TemplateTests(unittest.TestCase):
    row = {"key": "音乐/01.mp3", "modified_at": 0}

    def render(self, template, **facts):
        return render_name(template, self.row, 1, (), facts)

    def test_media_values_defaults_and_unsafe_text(self):
        facts = {"title": "What / If: AC/DC?", "artist": "周杰伦 / 费玉清", "track": "3/12", "year": "2003-07-31"}
        self.assertEqual(self.render("{track:02} {artist} - {title}{ext}", **facts), "03 周杰伦、费玉清 - What、If： AC／DC？.mp3")
        self.assertEqual(self.render("{artist} ({year}){ext}", **facts), "周杰伦、费玉清 (2003).mp3")
        self.assertEqual(self.render("{album|未知专辑}"), "未知专辑")
        # 默认值为空时不留下空括号与多余的连接符。
        self.assertEqual(self.render("{track:02|} - {title}{ext}", title="晴天"), "晴天.mp3")
        self.assertEqual(self.render("{title} ({year|}){ext}", title="晴天"), "晴天.mp3")
        self.assertEqual(self.render("{title} - {artist|}{ext}", title="晴天"), "晴天.mp3")
        with self.assertRaisesRegex(MissingValue, "缺少专辑"):
            self.render("{album}/{title}", title="x")
        self.assertLessEqual(len(clean("长" * 200).encode()), 100)
        with self.assertRaisesRegex(ToolError, "未知的模板变量"):
            render_name("{artist}", self.row, 1, ())  # 下载命名等场合没有媒体信息

    def test_dates_in_file_names(self):
        cases = {"IMG_20240506_083000.jpg": datetime(2024, 5, 6, 8, 30), "VID-20240506-WA0001.mp4": datetime(2024, 5, 6),
                 "Screenshot_2024-05-06-08-30-01-22.png": datetime(2024, 5, 6, 8, 30, 1), "PXL_20240506_083000123.jpg": datetime(2024, 5, 6),
                 "20240506083000.jpg": datetime(2024, 5, 6, 8, 30), "2024.05.06 生日.jpg": datetime(2024, 5, 6),
                 "20240231.jpg": None, "IMG_1234.HEIC": None, "1920x1080.jpg": None, "订单202405061234567890.jpg": None}
        for name, expected in cases.items():
            self.assertEqual(photo_time.from_name(name), expected, name)
        self.assertEqual(photo_time.from_name("mmexport1714955400000.jpg", ZoneInfo("Asia/Shanghai")), datetime(2024, 5, 6, 8, 30))


class NamingToolTests(ActionHelpers, AssistantCase):
    async def ready(self, scope):
        await self.setup_assistant()
        user = await self.client.login("user", "alice@example.com", "alice password")
        return user, await self.start_conversation(user, scope)

    async def upload(self, key, data, content_type):
        await self.app.objects.put_object(Scope(self.alice.bucket_id), key, data, len(data), content_type)

    def tag(self, key, **fields):
        with self.app.metadata.transaction() as db:
            db.execute("UPDATE file_metadata SET auto_fields=? WHERE id=(SELECT metadata_id FROM objects WHERE key=?)", (json.dumps(fields), key))

    def test_photos_are_filed_by_wall_clock_date_with_old_records_reread(self):
        async def run():
            user, conversation = await self.ready("相机/")
            await self.upload("相机/a.jpg", exif_jpeg("2023:08:01 06:30:05", "+08:00"), "image/jpeg")
            await self.upload("相机/b.heic", heic("2022:12:31 23:59:00", gap=100_000), "image/heic")
            await self.upload("相机/IMG_20240506_083000.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 64, "image/png")
            await self.upload("相机/无日期.png", b"\x89PNG\r\n\x1a\n" + b"\x01" * 64, "image/png")
            db = self.app.metadata.db
            # 旧版本保存的记录：换算过时区的时间（前一天），或没有记录。
            with self.app.metadata.transaction() as tx:
                tx.execute("UPDATE blobs SET taken_checked=0, taken_at=CASE WHEN taken_at IS NULL THEN NULL ELSE 1 END")
            action, tool = await self.propose(user, conversation, call("propose_organize", by="template", folder="{taken:%Y}/{taken:%m}"))
            result = tool["result"]
            self.assertEqual((result["count"], result["taken_from"], result["skipped_reasons"]), (3, {"exif": 2, "filename": 1}, {"缺少拍摄时间": 1}))
            await self.confirm(user, action)
            self.assertEqual([key for key in self.keys() if not key.endswith("/")],
                             ["相机/2022/12/b.heic", "相机/2023/08/a.jpg", "相机/2024/05/IMG_20240506_083000.png", "相机/无日期.png"])
            self.assertEqual(db.execute("SELECT count(*) FROM blobs WHERE taken_at IS NOT NULL AND taken_checked=1").fetchone()[0], 2, "补读后记下，不再重复读")
            # 默认值：没有日期的放进指定文件夹。
            _, tool = await self.propose(user, conversation, call("propose_organize", by="template", folder="{taken:%Y|未知日期}"))
            self.assertEqual(tool["result"]["samples"], ["/相机/无日期.png → /相机/未知日期/无日期.png"])
        self.run_async(run())

    def test_unreadable_photo_is_not_guessed(self):
        async def run():
            user, conversation = await self.ready("相机/")
            await self.upload("相机/IMG_20240506_083000.jpg", exif_jpeg("2023:08:01 06:30:05"), "image/jpeg")
            await self.upload("相机/ok.jpg", exif_jpeg("2023:08:02 06:30:05"), "image/jpeg")
            with self.app.metadata.transaction() as db:
                db.execute("UPDATE blobs SET taken_checked=0 WHERE uuid=(SELECT blob_uuid FROM objects WHERE key='相机/IMG_20240506_083000.jpg')")
            real = photo_time._read

            async def broken(*args):
                raise OSError("暂时不可用")
            photo_time._read = broken
            try:
                _, tool = await self.propose(user, conversation, call("propose_organize", by="template", folder="{taken:%Y}"))
            finally:
                photo_time._read = real
            self.assertEqual(list(tool["result"]["skipped_reasons"]), ["照片暂时没有读到，请稍后再整理一次"])
            self.assertEqual(self.app.metadata.db.execute("SELECT count(*) FROM blobs WHERE taken_checked=0").fetchone()[0], 1)
        self.run_async(run())

    def test_songs_are_filed_and_renamed_together(self):
        async def run():
            user, conversation = await self.ready("音乐/")
            for name in ("a", "b", "c"):
                await self.put(f"音乐/{name}.mp3", name.encode())
            self.tag("音乐/a.mp3", title="晴天", artist="周杰伦", album="叶惠美", track="3")
            self.tag("音乐/b.mp3", title="Mr. X", artist="AC/DC", track="12/20")
            action, tool = await self.propose(user, conversation, call(
                "propose_organize", by="template", folder="{artist}/{album|未知专辑}", rename="{track:02} {title}{ext}"))
            self.assertEqual((tool["result"]["count"], tool["result"]["skipped_reasons"]), (2, {"缺少歌手": 1}))
            await self.confirm(user, action)
            self.assertEqual([key for key in self.keys() if key.endswith(".mp3")],
                             ["音乐/AC／DC/未知专辑/12 Mr. X.mp3", "音乐/c.mp3", "音乐/周杰伦/叶惠美/03 晴天.mp3"])
        self.run_async(run())

    def test_rename_by_media_and_taken_order(self):
        async def run():
            user, conversation = await self.ready("相机/")
            for name, day in (("z", 1), ("a", 3), ("m", 2)):
                await self.upload(f"相机/{name}.jpg", exif_jpeg(f"2023:08:0{day} 06:30:05"), "image/jpeg")
            await self.upload("相机/没有.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 64, "image/png")
            action, tool = await self.propose(user, conversation, call("propose_rename", match={"path": "/相机/"}, sort="taken", template="{taken:%Y%m%d}_{n:02}{ext}"))
            self.assertEqual(tool["result"]["skipped_reasons"], {"缺少拍摄时间": 1})
            await self.confirm(user, action)
            self.assertEqual(self.keys(), ["相机/20230801_01.jpg", "相机/20230802_02.jpg", "相机/20230803_03.jpg", "相机/没有.png"])
            for arguments, message in (({"match": {"path": "/相机/"}, "template": "{title}"}, "加 {ext}"),
                                       ({"match": {"path": "/", "type": "folder"}, "template": "{taken}{ext}"}, "")):
                self.model.replies = [call("propose_rename", **arguments), call("propose_organize", by="template", folder="{taken:%Y/%m}")]
                from tests.test_assistant import answer
                self.model.replies.append(answer("好"))
                await self.send(user, conversation, "再来")
                first, second = (await self.tool_results(user, conversation))[-2:]
                self.assertEqual((first["status"], second["status"]), ("error", "error"))
                self.assertIn(message, first["result"]["error"])
                self.assertIn("{taken:%Y}/{taken:%m}", second["result"]["error"])
        self.run_async(run())


if __name__ == "__main__":
    unittest.main()
