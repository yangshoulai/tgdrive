"""独立数据目录里生成 10 万条对象，用于基线测量。用法：seed.py <数据目录> <数量>"""
import asyncio, sys, time
from tgdrive.app import create_app
from tgdrive.objects import Scope
D, N = sys.argv[1], int(sys.argv[2])
async def main():
    app = create_app(D, secure_cookies=False, run_scheduler=False)
    admin = app.accounts.setup("verify passphrase", "admin@example.com", "admin password")
    s = Scope(admin.bucket_id); o = app.user.objects
    svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#48c"/></svg>'
    for k, d, t in [("文档/说明.md", "# 标题\n\n正文\n".encode()*200, "text/markdown"), ("文档/数据.json", b'{"a":[1,2,3]}', "application/json"),
                    ("图片/示例.svg", svg, "image/svg+xml"), ("大文件/64m.bin", b"\0"*(64<<20), "application/octet-stream")]:
        await o.put_object(s, k, d, len(d), t)
    db = app.metadata.db
    row = dict(db.execute("SELECT * FROM objects WHERE key='文档/说明.md'").fetchone())
    cols = [c for c in row if c != "id"]
    now = time.time()
    exts = [("jpg","image/jpeg"),("mp4","video/mp4"),("mp3","audio/mpeg"),("pdf","application/pdf"),("txt","text/plain")]
    def gen():
        for i in range(N):
            e, t = exts[i % 5]
            if i < 5000: key = f"五千文件/文件-{(i*7919)%5000:05d}.{e}"
            elif i < 15000: key = f"一万文件/文件-{(i*7919)%10000:05d}-{i}.{e}"
            else: key = f"归档/{i%200:03d}/{(i//200)%20:02d}/文件-{i:06d}.{e}"
            r = dict(row, key=key, blob_uuid=None, public_token=None)
            if "content_type" in r: r["content_type"] = t
            if "size" in r: r["size"] = 1000 + (i*7919) % 5_000_000
            yield tuple(r[c] for c in cols)
    with app.metadata.transaction() as tx:
        tx.executemany(f"INSERT INTO objects({','.join(cols)}) VALUES({','.join('?'*len(cols))})", gen())
    print(cols, db.execute("SELECT count(*) FROM objects").fetchone()[0])
    app.metadata.close()
asyncio.run(main())
