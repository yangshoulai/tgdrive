"""给 desktop/test/sync-server.test.mjs 用的真实服务器：临时数据目录、本地存储、两个账号。端口与地址从标准输出给出。
数据目录已有内容时解锁后继续使用；第二个参数指定端口，用来模拟服务器重启。"""
import json
import socket
import sys

import uvicorn

from tgdrive.app import create_app

app = create_app(sys.argv[1], secure_cookies=False)
if app.keystore.is_initialized():
    app.keystore.unlock("encryption passphrase")
else:
    app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
    app.accounts.create_user("alice@example.com", "alice password")
sock = socket.socket()
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind(("127.0.0.1", int(sys.argv[2]) if len(sys.argv) > 2 else 0))
print(json.dumps({"port": sock.getsockname()[1]}), flush=True)
uvicorn.Server(uvicorn.Config(app, log_level="error")).run(sockets=[sock])
