"""压力与异常测试：并发读写校验、连接中断、写入时锁定、写入时强制结束进程后重启。
用法：python bench/stress.py <数据目录（会写入）> <端口>；账号与口令同 bench/seed.py。"""
import atexit, hashlib, http.client, json, os, random, re, socket, sqlite3, subprocess, sys, threading, time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote
D, PORT = sys.argv[1], int(sys.argv[2])
os.environ["no_proxy"] = "*"
ROOT = f"压力/{time.time():.0f}/"  # 每次运行用新目录，不受上一次留下的同名文件影响
problems = []; report = {}

def check(name, ok, detail=""):
    print(("通过 " if ok else "失败 ") + name + (f"：{detail}" if detail else ""), flush=True)
    if not ok: problems.append(name)

def request(method, path, body=None, headers={}, timeout=60):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=timeout)
    try:
        c.request(method, path, body=body, headers=headers); r = c.getresponse(); return r.status, r.read(), r.headers
    finally: c.close()

class Server:
    def start(self):
        self.p = subprocess.Popen([".venv-net/bin/tgdrive", "--data-dir", D, "--port", str(PORT), "--static-dir", "web/dist", "--insecure-cookies"],
                                  stdout=subprocess.DEVNULL, stderr=open(f"{D}.log", "a"))
        for _ in range(1000):
            try: request("GET", "/", timeout=1); break
            except OSError: time.sleep(.01)
        status, body, headers = request("POST", "/api/auth/v1/login", json.dumps({"username": "admin@example.com", "password": "admin password", "remember": False}), {"Content-Type": "application/json"})
        self.admin = {"Cookie": headers["Set-Cookie"].split(";")[0], "X-CSRF-Token": json.loads(body)["csrf_token"], "Content-Type": "application/json"}
        self.unlock()
    def post(self, path, payload): return request("POST", path, json.dumps(payload), self.admin)
    def unlock(self): return self.post("/api/admin/v1/unlock", {"passphrase": "verify passphrase"})[0]
    def usage(self):
        pid = str(self.p.pid); run = lambda *a: subprocess.run(a, capture_output=True, text=True).stdout
        m = re.search(r"Footprint: ([\d.]+) (KB|MB|GB)", run("footprint", pid))
        return {"内存MB": round(float(m[1]) * {"KB": 1 / 1024, "MB": 1, "GB": 1024}[m[2]]), "句柄": len(run("lsof", "-nP", "-p", pid).splitlines()) - 1, "线程": len(run("ps", "-M", "-p", pid).splitlines()) - 1}

server = Server(); atexit.register(lambda: server.p.poll() is None and server.p.kill()); server.start()
status, body, _ = server.post("/api/user/v1/clients", {"name": f"压力测试 {time.time():.0f}"}); key = json.loads(body)
AUTH = {"Authorization": f"Bearer {key['access_key_id']}:{key['secret']}"}
put = lambda path, data: request("PUT", f"/api/v1/files?path={quote(path)}", data, {**AUTH, "Content-Type": "application/octet-stream"}, 120)[0]
get = lambda path: request("GET", f"/api/v1/content?path={quote(path)}", None, AUTH, 120)
blob = os.urandom(24 * 1048576)
content = lambda i, size: (i.to_bytes(8, "big") + blob[(i * 7919) % 1048576:])[:size]
report["开始"] = server.usage()

# 1. 并发上传、下载并逐个校验，同时持续请求列表与搜索
sizes = [random.Random(i).choice([0, 1, 4096, 900_000, 6_000_000, 21_000_000]) for i in range(96)]
latency, stop = [], threading.Event()
def browse():
    paths = ["/api/user/v1/list?limit=100&prefix=", f"/api/user/v1/search?limit=100&q={quote('文件-099999')}", "/api/user/v1/library?view=recent&limit=100&cursor="]
    n = 0
    while not stop.is_set():
        t = time.perf_counter(); s = request("GET", paths[n % 3], None, server.admin)[0]; latency.append(((time.perf_counter() - t) * 1000, s)); n += 1; time.sleep(.02)
watchers = [threading.Thread(target=browse) for _ in range(2)]; [w.start() for w in watchers]
t = time.perf_counter()
with ThreadPoolExecutor(12) as pool:
    codes = list(pool.map(lambda i: put(f"{ROOT}{i}.bin", content(i, sizes[i])), range(96)))
    upload = time.perf_counter() - t; t = time.perf_counter()
    good = list(pool.map(lambda i: hashlib.sha256(get(f"{ROOT}{i % 96}.bin")[1]).digest() == hashlib.sha256(content(i % 96, sizes[i % 96])).digest(), range(288)))
download = time.perf_counter() - t; stop.set(); [w.join() for w in watchers]
total = sum(sizes) / 1048576
check("96 个文件并发上传", all(c == 200 for c in codes), f"{total:.0f} MiB，{total / upload:.0f} MiB/s")
check("288 次并发下载，SHA-256 全部一致", all(good), f"{3 * total / download:.0f} MiB/s")
slow = sorted(v for v, _ in latency)
check("读写期间列表与搜索无错误", all(s == 200 for _, s in latency), f"{len(slow)} 次，p50 {slow[len(slow) // 2]:.0f} ms，p95 {slow[int(len(slow) * .95)]:.0f} ms，最长 {slow[-1]:.0f} ms")
report["并发读写后"] = server.usage()

# 2. 同一路径并发覆盖：最终内容必须完整等于其中一次写入
with ThreadPoolExecutor(8) as pool: codes = list(pool.map(lambda i: put(f"{ROOT}同名.bin", content(1000 + i, 3_000_000)), range(16)))
check("同一路径并发覆盖后内容完整", get(f"{ROOT}同名.bin")[1] in [content(1000 + i, 3_000_000) for i in range(16)], f"返回码 {sorted(set(codes))}")

# 3. 中途断开：上传声明 20 MB 只发一半；下载读一点就断
def broken(i):
    s = socket.create_connection(("127.0.0.1", PORT))
    if i % 2:
        s.sendall((f"PUT /api/v1/files?path={quote(f'{ROOT}中断-{i}.bin')} HTTP/1.1\r\nHost: x\r\nAuthorization: {AUTH['Authorization']}\r\nContent-Length: 20000000\r\n\r\n").encode() + blob[:9_000_000])
    else:
        s.sendall(f"GET /api/user/v1/content?path={quote('大文件/64m.bin')} HTTP/1.1\r\nHost: x\r\nCookie: {server.admin['Cookie']}\r\n\r\n".encode()); s.recv(65536)
    s.close()
with ThreadPoolExecutor(16) as pool: list(pool.map(broken, range(120)))
time.sleep(2)
names = [i for i in range(1, 120, 2) if get(f"{ROOT}中断-{i}.bin")[0] == 200]
check("60 次上传中断没有留下残缺文件", not names, str(names) if names else "")
check("60 次下载中断后服务正常", get(f"{ROOT}5.bin")[0] == 200)
report["中断后"] = server.usage()

# 4. 写入期间锁定系统，再解锁
with ThreadPoolExecutor(8) as pool:
    jobs = [pool.submit(put, f"{ROOT}锁定-{i}.bin", content(2000 + i, 21_000_000)) for i in range(16)]
    time.sleep(.15); locked = server.post("/api/admin/v1/lock", {})[0]; during = get(f"{ROOT}5.bin")[0]; codes = [j.result() for j in jobs]
if server.unlock() != 200:  # 锁定会清掉登录会话：重新登录再解锁
    status, body, headers = request("POST", "/api/auth/v1/login", json.dumps({"username": "admin@example.com", "password": "admin password", "remember": False}), {"Content-Type": "application/json"})
    server.admin.update({"Cookie": headers["Set-Cookie"].split(";")[0], "X-CSRF-Token": json.loads(body)["csrf_token"]}); server.unlock()
intact = all(get(f"{ROOT}锁定-{i}.bin")[1] == content(2000 + i, 21_000_000) for i, c in enumerate(codes) if c == 200)
partial = [i for i, c in enumerate(codes) if c != 200 for s, b, _ in [get(f"{ROOT}锁定-{i}.bin")] if s == 200 and b != content(2000 + i, 21_000_000)]
check("写入期间锁定", locked in (200, 204) and during != 200 and intact and not partial, f"锁定时读取返回 {during}，上传返回码 {sorted(set(codes))}，成功的 {codes.count(200)} 个内容完整")

# 5. 写入期间强制结束进程，重启后核对
done = {}
def write(i):
    try: done[i] = put(f"{ROOT}崩溃-{i}.bin", content(3000 + i, 12_000_000))
    except OSError: done[i] = 0
with ThreadPoolExecutor(8) as pool:
    jobs = [pool.submit(write, i) for i in range(400)]
    time.sleep(1.2); server.p.kill(); server.p.wait()
t = time.perf_counter(); server.start(); restart = (time.perf_counter() - t) * 1000
saved = [i for i, c in done.items() if c == 200]
lost = [i for i in saved if get(f"{ROOT}崩溃-{i}.bin")[1] != content(3000 + i, 12_000_000)]
half = [i for i, c in done.items() if c != 200 for s, b, _ in [get(f"{ROOT}崩溃-{i}.bin")] if s == 200 and b != content(3000 + i, 12_000_000)]
check("强制结束后已确认的文件全部完整", saved and not lost and not half, f"已确认 {len(saved)} 个，丢失 {len(lost)}，残缺 {len(half)}；重启并解锁 {restart:.0f} ms")
check("数据库完整性检查", sqlite3.connect(f"file:{D}/meta.db?mode=ro", uri=True).execute("PRAGMA integrity_check").fetchone()[0] == "ok")

# 6. 反复浏览与读取，看句柄、线程、内存是否持续增长
rounds = []
for _ in range(4):
    with ThreadPoolExecutor(12) as pool:
        list(pool.map(lambda i: get(f"{ROOT}{i % 96}.bin")[0], range(192)))
        list(pool.map(lambda i: request("GET", f"/api/user/v1/list?stream=1&prefix={quote('一万文件/')}", None, server.admin)[0], range(24)))
    rounds.append(server.usage())
report["重启后四轮"] = rounds
check("四轮读取后句柄与线程不再增长", rounds[-1]["句柄"] <= rounds[1]["句柄"] + 3 and rounds[-1]["线程"] <= rounds[1]["线程"] + 2)
t = time.perf_counter(); server.p.terminate(); server.p.wait(30); check("正常退出", server.p.returncode in (0, -15), f"{(time.perf_counter() - t) * 1000:.0f} ms")
print(json.dumps(report, ensure_ascii=False)); print("失败项：", problems or "无"); sys.exit(bool(problems))
