"""给评测实例补一批文件记录（只写元数据，不上传内容），供 cases.json 里较难的用例使用。

只能用于评测专用的数据目录副本：文件记录借用已有的一个数据块，读取内容会得到错误的数据。
评测从不确认卡片，所以这些记录只会被列出、搜索和统计。运行前先停掉该目录上的服务：

    .venv-net/bin/python tests/eval/seed.py /tmp/tessera-eval-xxxx
"""

from __future__ import annotations

import hashlib
import pathlib
import sqlite3
import sys
import time

DAY = 86400
NOW = time.time()
MB = 1024 * 1024


def files() -> list[tuple[str, int, float, str | None]]:
    """(路径, 大小, 修改时间, 内容指纹分组)：同一分组的文件 etag 相同，算作重复文件。"""
    rows: list[tuple[str, int, float, str | None]] = []
    # 相册导入：2025 年 3–8 月每月 10 张照片（文件名带拍摄日期），另有 6 张截图。
    for month in range(3, 9):
        for index in range(10):
            day = 1 + index * 2
            name = f"相册导入/IMG_2025{month:02d}{day:02d}_{index + 1:04d}.jpg"
            rows.append((name, 3 * MB + index * 41_000, NOW - (240 - month * 20) * DAY, None))
    for index in range(6):
        rows.append((f"相册导入/Screenshot 2025-0{4 + index % 3}-1{index} at 10.2{index}.png", 400_000 + index * 9_000, NOW - 100 * DAY, None))
    # 下载：各种类型，含大文件与重复内容。
    downloads = [
        ("下载/年度报告-2025.pdf", 4 * MB, 400, "report"), ("下载/年度报告-2025 (1).pdf", 4 * MB, 20, "report"),
        ("下载/年度报告-2025 (2).pdf", 4 * MB, 5, "report"), ("下载/发票-12月.pdf", 300_000, 30, None),
        ("下载/简历-终版.docx", 80_000, 200, None), ("下载/预算表.xlsx", 120_000, 60, None),
        ("下载/会议录屏-0912.mp4", 1_800 * MB, 250, None), ("下载/家庭视频.mkv", 2_600 * MB, 10, None),
        ("下载/宣传片.mp4", 350 * MB, 300, "promo"), ("下载/宣传片-副本.mp4", 350 * MB, 2, "promo"),
        ("下载/素材包.zip", 900 * MB, 220, None), ("下载/旧项目备份.zip", 1_200 * MB, 500, None),
        ("下载/字体.7z", 60 * MB, 40, None), ("下载/Tessera-1.0.dmg", 180 * MB, 15, None),
        ("下载/驱动安装程序.exe", 90 * MB, 380, None), ("下载/setup-tool.msi", 30 * MB, 3, None),
        ("下载/截图合集.rar", 45 * MB, 70, None),
    ]
    for path, size, age, group in downloads:
        rows.append((path, size, NOW - age * DAY, group))
    # 项目：每个客户一份合同，另有空文件夹。
    for client in ("客户A", "客户B", "客户C"):
        rows.append((f"项目/2024/{client}/合同.pdf", 900_000, NOW - 300 * DAY, None))
        rows.append((f"项目/2024/{client}/需求说明.docx", 200_000, NOW - 290 * DAY, None))
    rows.append(("项目/2025/客户D/合同.pdf", 950_000, NOW - 90 * DAY, None))
    # 大目录：450 个日志，超过单次列目录的条数上限，需要翻页或用统计工具。
    for index in range(450):
        rows.append((f"大目录/server-{index + 1:04d}.log", 2_000 + index * 10, NOW - (index % 60) * DAY, None))
    # 音乐收藏：歌手 - 歌名。
    songs = {"周杰伦": ["晴天", "稻香", "七里香", "夜曲", "告白气球"], "陈奕迅": ["十年", "浮夸", "好久不见", "富士山下"],
             "王菲": ["红豆", "匆匆那年", "传奇"], "林俊杰": ["江南", "修炼爱情", "可惜没如果", "她说"]}
    for artist, titles in songs.items():
        for title in titles:
            rows.append((f"音乐收藏/{artist} - {title}.mp3", 8 * MB + len(title) * 100_000, NOW - 150 * DAY, None))
    return rows


EMPTY_FOLDERS = ["项目/2024/客户B/草稿/", "项目/2025/客户E/", "项目/归档/旧版/"]


def main() -> None:
    target = pathlib.Path(sys.argv[1]).resolve()
    if target.name == ".local-data" or not (target / "meta.db").exists():
        sys.exit("只能用于评测专用的数据目录副本")
    db = sqlite3.connect(target / "meta.db")
    bucket, blob = db.execute("SELECT bucket_id, blob_uuid FROM objects WHERE blob_uuid IS NOT NULL ORDER BY size LIMIT 1").fetchone()
    template = db.execute("SELECT chunk_size, frame_size, wrapped_dek FROM blobs WHERE uuid=?", (blob,)).fetchone()
    added = 0
    for path, size, modified, group in files():
        etag = hashlib.md5((group or path).encode()).hexdigest()
        # 重复文件按数据块的内容指纹判断：每份内容一个假数据块（同一分组共用），否则所有记录都会被当成同一份内容。
        uuid = f"eval-{etag}"
        db.execute("INSERT OR IGNORE INTO blobs(uuid, size, chunk_size, frame_size, wrapped_dek, status, refcount, created_at, fingerprint) "
                   "VALUES (?,?,?,?,?,'complete',0,?,?)", (uuid, size, *template, NOW, f"eval:{etag}"))
        blob_for = uuid
        ext = path.rsplit(".", 1)[-1].lower()
        content_type = {"jpg": "image/jpeg", "png": "image/png", "pdf": "application/pdf", "mp4": "video/mp4", "mkv": "video/x-matroska",
                        "mp3": "audio/mpeg", "zip": "application/zip", "log": "text/plain"}.get(ext, "application/octet-stream")
        cursor = db.execute("INSERT OR IGNORE INTO objects(bucket_id, key, blob_uuid, size, etag, content_type, user_meta, modified_at) "
                            "VALUES (?,?,?,?,?,?,'{}',?)", (bucket, path, blob_for, size, etag, content_type, modified))
        db.execute("UPDATE objects SET blob_uuid=? WHERE bucket_id=? AND key=?", (blob_for, bucket, path))
        added += cursor.rowcount
        if cursor.rowcount:
            db.execute("UPDATE buckets SET used_bytes=used_bytes+? WHERE id=?", (size, bucket))
    for folder in EMPTY_FOLDERS:
        added += db.execute("INSERT OR IGNORE INTO objects(bucket_id, key, blob_uuid, size, etag, content_type, user_meta, modified_at) "
                            "VALUES (?,?,NULL,0,'d41d8cd98f00b204e9800998ecf8427e',NULL,'{}',?)", (bucket, folder, NOW - 30 * DAY)).rowcount
    db.commit()
    print(f"新增 {added} 条记录")


if __name__ == "__main__":
    main()
