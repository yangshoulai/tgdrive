"""目录浏览一次响应的边界与中途撤权，不初始化数据库。"""

import json
import unittest
from types import SimpleNamespace

from tgdrive.asgi import TgDriveASGI
from tgdrive.private import PrivateLocked


class DirectoryStreamTests(unittest.IsolatedAsyncioTestCase):
    async def test_stream_continues_only_when_consumed(self):
        app = object.__new__(TgDriveASGI)
        seen = []

        async def listing(token, **params):
            seen.append(params["cursor"])
            return {"objects": [{"key": f"{len(seen)}.jpg"}], "common_prefixes": [],
                    "next_cursor": "server-only" if len(seen) == 1 else None}

        app.user = SimpleNamespace(list=listing)
        stream = app._directory_stream("/api/user/v1/list", {}, "session", app.user, False)
        first = await anext(stream)
        self.assertEqual(seen, [None])
        self.assertNotIn(b"server-only", first)
        self.assertFalse(json.loads(first)["done"])
        self.assertTrue(json.loads(await anext(stream))["done"])
        self.assertEqual(seen, [None, "server-only"])
        self.assertIsNone(await anext(stream, None))

    async def test_revocation_cannot_finish_as_a_partial_directory(self):
        app = object.__new__(TgDriveASGI)

        async def listing(token, **params):
            if params["cursor"]:
                raise PrivateLocked("私密空间已锁定")
            return {"objects": [], "common_prefixes": ["照片/"], "next_cursor": "next"}

        app.user = SimpleNamespace(list=listing)
        stream = app._directory_stream("/api/user/v1/list", {}, "session", app.user, True)
        records = [json.loads(line) async for line in stream]
        self.assertEqual(records[-1]["status"], 423)
        self.assertEqual(records[-1]["error"]["code"], "private_locked")
        self.assertFalse(any(row.get("done") for row in records))
