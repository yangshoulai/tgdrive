"""给 desktop/test/sync-server.test.mjs 用的真实服务器：临时数据目录、本地存储、两个账号。端口与地址从标准输出给出。"""
import json
import socket
import sys

import uvicorn

from tgdrive.app import create_app

app = create_app(sys.argv[1], secure_cookies=False)
app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
app.accounts.create_user("alice@example.com", "alice password")
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
print(json.dumps({"port": sock.getsockname()[1]}), flush=True)
uvicorn.Server(uvicorn.Config(app, log_level="error")).run(sockets=[sock])
