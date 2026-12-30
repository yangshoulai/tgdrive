"""文件助手的媒体库与歌单工具（设计 §48）。"""
import unittest

from tests.test_assistant import AssistantCase, answer, call
from tests.test_assistant_actions import ActionHelpers
from tests.test_assistant_desktop import DESKTOP
from tgdrive.playlists import Playlists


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
            db = self.app.metadata.db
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


if __name__ == "__main__":
    unittest.main()
