"""跨设备续播：较新的记录生效、看完后同步、私密内容不上传、继续观看列表。"""
import asyncio
import json
import tempfile
import time
import unittest
from pathlib import Path

from tests.test_public_links import Client
from tgdrive.app import create_app
from tgdrive.objects import Scope


class ViewProgressTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope, self.client = Scope(self.alice.bucket_id), Client(self.app)
        self.auth = asyncio.run(self.client.login("user", "alice@example.com", "alice password"))

    def tearDown(self):
        self.app.metadata.close()
        self.temp.cleanup()

    def put(self, key, data, kind="video/mp4"):
        scope = Scope(self.alice.bucket_id, private_access=True) if key.startswith(".tgdrive/") else self.scope
        return asyncio.run(self.app.objects.put_object(scope, key, data, None, kind, declared_type=True))

    def call(self, method, path, payload=None, auth=None):
        status, _, data = asyncio.run(self.client.request(method, "/api/user/v1/progress" + path,
            json.dumps(payload).encode() if payload is not None else b"", self.auth if auth is None else auth))
        return status, json.loads(data) if data else None

    def save(self, etag, position, total=600, age=0):
        return self.call("POST", "", {"items": [{"etag": etag, "position": position, "total": total, "age": age}]})

    def test_newer_record_wins_regardless_of_arrival_order(self):
        etag = self.put("影视/a.mp4", b"a").etag
        self.assertEqual(self.call("GET", f"?etag={etag}")[0], 404)
        self.assertEqual(self.save(etag, 300)[1], {"saved": 1})
        # 断网的设备过一会儿才补传较早的位置，不能把较新的盖掉。
        self.assertEqual(self.save(etag, 100, age=3600)[1], {"saved": 0})
        status, value = self.call("GET", f"?etag={etag}")
        self.assertEqual((status, value["position"], value["total"]), (200, 300, 600))
        self.assertLess(value["age"], 5)
        # 看完：保留记录，让其他设备不再跳回旧位置。
        self.save(etag, 0)
        self.assertEqual(self.call("GET", f"?etag={etag}")[1]["position"], 0)
        self.assertEqual(self.call("GET", "/unfinished")[1]["objects"], [])

    def test_private_unknown_and_other_accounts_are_not_recorded(self):
        private = self.put(".tgdrive/private/秘密.mp4", b"secret").etag
        self.assertEqual(self.save(private, 10)[1], {"saved": 0})
        self.assertEqual(self.save("no-such-etag", 10)[1], {"saved": 0})
        etag = self.put("a.mp4", b"a").etag
        self.save(etag, 10)
        admin = asyncio.run(self.client.login("user", "admin@example.com", "admin password"))
        self.assertEqual(self.call("GET", f"?etag={etag}", auth=admin)[0], 404)

    def test_unfinished_follows_moves_and_filters_by_view(self):
        video, book = self.put("影视/a.mp4", b"a").etag, self.put("书/b.pdf", b"%PDF-1.4", "application/pdf").etag
        self.save(video, 300, age=60)
        self.save(book, 12, 300)
        self.app.objects.move(self.scope, "影视/a.mp4", "电影/新名字.mp4")
        items = self.call("GET", "/unfinished")[1]["objects"]
        self.assertEqual([item["key"] for item in items], ["书/b.pdf", "电影/新名字.mp4"])
        self.assertEqual(items[1]["progress"]["position"], 300)
        self.assertEqual([item["key"] for item in self.call("GET", "/unfinished?view=videos")[1]["objects"]], ["电影/新名字.mp4"])
        self.assertEqual([item["key"] for item in self.call("GET", "/unfinished?view=books")[1]["objects"]], ["书/b.pdf"])
        asyncio.run(self.app.objects.delete_objects(self.scope, ["书/b.pdf"]))
        self.assertEqual(len(self.call("GET", "/unfinished")[1]["objects"]), 1)

    def test_rejects_bad_input_and_requires_csrf(self):
        etag = self.put("a.mp4", b"a").etag
        for value in ({"position": -1, "total": 5}, {"position": "3", "total": 5}, {"position": float("nan"), "total": 5}, {"position": True, "total": 5}):
            self.assertEqual(self.call("POST", "", {"items": [{"etag": etag, **value}]})[0], 400, value)
        self.assertEqual(self.call("POST", "", {"items": []})[0], 400)
        self.assertEqual(self.call("POST", "", {"items": [{"etag": etag, "position": 1, "total": 2}]}, auth={"cookie": self.auth["cookie"]})[0], 403)

    def test_keeps_only_the_latest_records(self):
        from tgdrive import progress
        etags = [self.put(f"{i}.mp4", str(i).encode()).etag for i in range(4)]
        limit, progress.LIMIT = progress.LIMIT, 3
        try:
            for index, etag in enumerate(etags):
                self.save(etag, 10, age=100 - index)
        finally:
            progress.LIMIT = limit
        self.assertEqual([self.call("GET", f"?etag={etag}")[0] for etag in etags], [404, 200, 200, 200])


if __name__ == "__main__":
    unittest.main()
