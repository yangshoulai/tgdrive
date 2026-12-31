"""媒体库分组翻页的延迟与内存：首屏、连续翻 10 页、同时有写入时。用法：library_paging.py <seed.py 生成的数据目录>（只在数据目录里新增少量记录）"""
import asyncio, json, resource, statistics, sys, time
from tgdrive.app import create_app

D = sys.argv[1]
PAGE = 120


def pct(values, p):
    values = sorted(values)
    return round(values[min(len(values) - 1, int(len(values) * p))], 1)


async def main():
    app = create_app(D, secure_cookies=False, run_scheduler=False)
    app.keystore.unlock("verify passphrase")
    session = app.accounts.login("admin@example.com", "admin password")
    token = session.token
    user, db = app.user, app.metadata
    calls = {"影视": lambda offset, **more: user.library_folders(token, "videos", offset=offset, limit=PAGE, **more), "相册": lambda offset, **more: user.library_folders(token, "photos", offset=offset, limit=PAGE, **more),
             "音乐": lambda offset, **more: user.library_albums(token, offset=offset, limit=PAGE, **more)}
    row = dict(db.db.execute("SELECT * FROM objects WHERE key LIKE '归档/%.mp4' LIMIT 1").fetchone())

    async def walk(call, pages=10):
        times, seen, offset, more = [], [], 0, {}
        for _ in range(pages):
            started = time.perf_counter()
            page = await call(offset, **more)
            times.append((time.perf_counter() - started) * 1000)
            seen += [item.get("path", item.get("album")) for item in (*page.get("albums", ()), *page["folders"])]
            if page["next"] is None:
                break
            offset, more = page["next"], {"snapshot": page["snapshot"]} if page.get("snapshot") else {}
        return times, seen

    async def writes(stop):
        count = 0
        while not stop.is_set():  # 每秒约 5 次提交：上传、记录进度等写入
            count += 1
            with db.transaction() as tx:
                values = {**row, "key": f"归档/写入/{time.time_ns()}.mp4", "modified_at": time.time()}
                tx.execute(f"INSERT INTO objects({','.join(values)}) VALUES({','.join('?' * len(values))})", tuple(values.values()))
            app.objects._changed(row["bucket_id"])
            await asyncio.sleep(0.2)
        return count
    result = {}
    for name, call in calls.items():
        await call(0)
        await asyncio.sleep(2.1)
        first, rest = [], []
        for _ in range(3):
            times, seen = await walk(call)
            first.append(times[0]); rest += times[1:]
            await asyncio.sleep(2.1)
        stop = asyncio.Event(); task = asyncio.create_task(writes(stop))
        busy = []
        for _ in range(2):
            times, _ = await walk(call); busy += times
        stop.set(); await task
        result[name] = {"组数": len(seen), "首屏": round(statistics.median(first), 1), "翻页 P50": pct(rest, .5), "翻页 P95": pct(rest, .95), "写入期间 P50": pct(busy, .5), "写入期间 P95": pct(busy, .95)}
    result["峰值内存 MiB"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / (1 << 20 if sys.platform == "darwin" else 1024))
    print(json.dumps(result, ensure_ascii=False, indent=1))
    app.metadata.close()
asyncio.run(main())
