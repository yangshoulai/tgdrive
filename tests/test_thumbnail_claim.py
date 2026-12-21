"""封面生成权：手动生成（文件助手卡片）可以接管后台补封面，但不抢自定义封面。"""
import tempfile
import unittest

from tgdrive.app import create_app
from tgdrive.objects import Scope

MP4 = b"\x00\x00\x00\x10ftypisom\x00\x00\x02\x00" + b"\x00" * 64


class ThumbnailClaimTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(self.temp.name, secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(alice.bucket_id)
        self.info = await self.app.objects.put_object(self.scope, "videos/clip.mp4", MP4, content_type="video/mp4")
        self.service = self.app.objects.thumbnail_service

    async def asyncTearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def claim(self, **options):
        return self.service.claim(self.scope, "videos/clip.mp4", self.info.etag, **options)

    async def test_manual_generation_takes_over_background_claim(self):
        background = self.claim()["token"]
        self.assertTrue(background)
        self.assertIsNone(self.claim()["token"], "别处正在生成时，普通申请仍然跳过")
        manual = self.claim(takeover=True)["token"]
        self.assertTrue(manual and manual != background)
        with self.assertRaises(Exception):
            self.claim(ticket=background)  # 被接管的一方续期失败，随即停止
        self.assertEqual(self.claim(ticket=manual)["token"], manual)

    async def test_takeover_does_not_preempt_custom_cover(self):
        custom = self.claim(force=True, custom=True)["token"]
        self.assertTrue(custom)
        self.assertIsNone(self.claim(takeover=True)["token"])
        self.assertEqual(self.claim(ticket=custom)["token"], custom)

    async def test_custom_cover_group_write_is_atomic(self):
        image = b"RIFF\x1a\x00\x00\x00WEBPVP8 " + b"\0" * 14
        store = self.app.objects.file_metadata
        await store.set_covers(self.scope, "videos/clip.mp4", {"thumb": image, "grid": image, "poster": image})
        before = store.cover_versions([self.app.objects.head_object(self.scope, "videos/clip.mp4")])
        original = self.app.objects.put_object
        calls = 0
        async def fail_second(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise RuntimeError("模拟封面写入失败")
            return await original(*args, **kwargs)
        self.app.objects.put_object = fail_second
        with self.assertRaisesRegex(RuntimeError, "模拟封面写入失败"):
            await store.set_covers(self.scope, "videos/clip.mp4", {"thumb": image, "grid": image, "poster": image})
        after = store.cover_versions([self.app.objects.head_object(self.scope, "videos/clip.mp4")])
        self.assertEqual(after, before)


if __name__ == "__main__":
    unittest.main()
