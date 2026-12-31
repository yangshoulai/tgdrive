import asyncio
import bz2
import errno
import hashlib
import hmac
import importlib.util
import io
import json
import lzma
import os
import random
import secrets
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
import zlib
from contextlib import aclosing
from ctypes.util import find_library
from pathlib import Path
from random import Random
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from tests.support import Client, MemoryObjects
from tgdrive.app import create_app
from tgdrive.archive_staging import FRAME_SIZE, OVERHEAD, ArchiveStaging
from tgdrive.extract import CHUNK, ArchiveError, ArchiveService, ZipCrypto, decompressed, ordered_archive_volumes
from tgdrive.objects import Scope
from tgdrive.rar_worker import LIBRARY
from tgdrive.sevenzip import MIB
from tgdrive.work import TransferSlots

# ---- 在线解压（extract.py）：ZIP（多种压缩方式、GBK 文件名、ZipCrypto／AES 密码、ZIP64 之外的常见结构）、TAR 与单文件压缩， ----

def zipcrypto_encrypt(password: bytes, data: bytes, check: int) -> bytes:
    keys = ZipCrypto(password)
    out = bytearray()
    for plain in os.urandom(11) + bytes([check]) + data:
        k = (keys.k2 | 2) & 0xFFFF
        out.append(plain ^ (((k * (k ^ 1)) >> 8) & 0xFF))
        keys._update(plain)
    return bytes(out)


def aes_encrypt(password: bytes, data: bytes) -> bytes:
    salt = os.urandom(16)
    derived = hashlib.pbkdf2_hmac("sha1", password, salt, 1000, 66)
    encryptor = Cipher(algorithms.AES(derived[:32]), modes.ECB()).encryptor()
    blocks = (len(data) + 15) // 16
    stream = encryptor.update(b"".join((index + 1).to_bytes(16, "little") for index in range(blocks)))
    cipher = bytes(a ^ b for a, b in zip(data, stream))
    mac = hmac.new(derived[32:64], cipher, hashlib.sha1).digest()[:10]
    return salt + derived[64:] + cipher + mac


def build_zip(entries) -> bytes:
    """entries: (name_bytes, data, method, encryption, utf8)。只为测试写最小 ZIP。"""
    out, central = bytearray(), bytearray()
    for name, data, method, encryption, utf8 in entries:
        crc = zlib.crc32(data)
        payload = data if method == 0 else zlib.compress(data)[2:-4] if method == 8 else bz2.compress(data) if method == 12 else None
        flags, extra, stored_method, stored_crc = (0x800 if utf8 else 0), b"", method, crc
        if encryption == "zipcrypto":
            flags |= 1
            payload = zipcrypto_encrypt(b"secret", payload, crc >> 24)
        elif encryption == "aes":
            flags |= 1
            stored_method, stored_crc = 99, 0
            extra = struct.pack("<HHH2sBH", 0x9901, 7, 2, b"AE", 3, method)
            payload = aes_encrypt(b"secret", payload)
        offset = len(out)
        out += struct.pack("<IHHHHHIIIHH", 0x04034B50, 20, flags, stored_method, 0, 0, stored_crc, len(payload), len(data), len(name), len(extra)) + name + extra + payload
        central += struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, flags, stored_method, 0, 0, stored_crc, len(payload), len(data),
                               len(name), len(extra), 0, 0, 0, 0, offset) + name + extra
    start = len(out)
    out += central + struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(entries), len(entries), len(central), start, 0)
    return bytes(out)


class ExtractTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = create_app(Path(self.temp.name) / "data", secure_cookies=False, run_scheduler=False)
        self.app.accounts.setup("encryption passphrase", "admin@example.com", "admin password")
        self.alice = self.app.accounts.create_user("alice@example.com", "alice password")
        self.scope = Scope(self.alice.bucket_id)
        self.client = Client(self.app)
        self.auth = await self.client.login("user", "alice@example.com", "alice password")

    async def asyncTearDown(self):
        await self.app.archives.stop()
        self.app.metadata.close()
        self.temp.cleanup()

    async def post(self, route, body, prefix="/api/user/v1"):
        status, _, data = await self.client.request("POST", prefix + route, json.dumps(body).encode(), self.auth)
        return status, json.loads(data)

    async def put(self, key, data):
        await self.app.objects.put_object(self.scope, key, data, len(data), "application/octet-stream")

    async def read(self, key):
        info, stream = await self.app.objects.get_object(self.scope, key)
        return b"".join([chunk async for chunk in stream])

    def keys(self, prefix):
        return sorted(row["key"] for row in self.app.metadata.db.execute("SELECT key FROM objects WHERE bucket_id=? AND substr(key,1,?)=?", (self.alice.bucket_id, len(prefix), prefix)))

    async def extract(self, body, prefix="/api/user/v1"):
        status, job = await self.post("/archive/extract", body, prefix)
        self.assertEqual(status, 201, job)
        async with asyncio.timeout(30):
            while True:
                status, _, data = await self.client.request("GET", f"{prefix}/archive/jobs?ids={job['id']}", headers=self.auth)
                job = json.loads(data)["jobs"][0]
                if job["status"] not in ("queued", "running"):
                    return job
                await asyncio.sleep(0.02)

    async def test_zip_methods_names_and_structure(self):
        big = os.urandom(200_000) + b"x" * 300_000
        lzma_buffer = io.BytesIO()
        with zipfile.ZipFile(lzma_buffer, "w") as archive:
            archive.writestr("lzma/数据.txt", b"lzma content" * 1000, compress_type=zipfile.ZIP_LZMA)
            archive.writestr("lzma/", b"")
        data = build_zip([
            ("照片/".encode("gbk"), b"", 0, None, False),
            ("照片/春节.txt".encode("gbk"), "你好".encode(), 8, None, False),
            (b"stored.bin", b"plain", 0, None, True),
            (b"big.bin", big, 8, None, True),
            (b"bz.txt", b"bz2 data" * 100, 12, None, True),
            (b"../evil.txt", b"no", 0, None, True),
            (b"__MACOSX/._x", b"junk", 0, None, True),
        ])
        await self.put("包/test.zip", data)
        await self.put("包/l.zip", lzma_buffer.getvalue())
        status, info = await self.post("/archive/inspect", {"path": "包/test.zip", "destination": "包/test/"})
        self.assertEqual(status, 200, info)
        self.assertEqual((info["format"], info["files"], info["encrypted"], info["unsafe"], info["conflicts"]), ("zip", 4, False, 1, 0))
        self.assertIn({"name": "照片/春节.txt", "size": 6, "dir": False}, info["entries"])
        job = await self.extract({"path": "包/test.zip", "destination": "包/test/"})
        self.assertEqual((job["status"], job["done_files"], job["failed"]), ("completed", 4, 0), job)
        self.assertEqual(self.keys("包/test/"), ["包/test/big.bin", "包/test/bz.txt", "包/test/stored.bin", "包/test/照片/", "包/test/照片/春节.txt"])
        self.assertEqual(await self.read("包/test/big.bin"), big)
        self.assertEqual((await self.read("包/test/照片/春节.txt")).decode(), "你好")
        self.assertEqual(self.keys("包/evil"), [])
        job = await self.extract({"path": "包/l.zip", "destination": ""})
        self.assertEqual(job["status"], "completed", job)
        self.assertEqual(await self.read("lzma/数据.txt"), b"lzma content" * 1000)
        # 原压缩包保留。
        self.assertIn("包/test.zip", self.keys("包/"))
        # 再次解压到同一位置前，逐个列出重名的文件。
        status, info = await self.post("/archive/inspect", {"path": "包/test.zip", "destination": "包/test/"})
        self.assertEqual((info["conflicts"], sorted(info["conflict_names"])), (4, ["big.bin", "bz.txt", "stored.bin", "照片/春节.txt"]))

    async def test_passwords_conflicts_and_removing_archive(self):
        data = build_zip([(b"a.txt", b"alpha" * 100, 8, "zipcrypto", True), (b"b.txt", b"beta" * 100, 0, "aes", True)])
        await self.put("p.zip", data)
        status, info = await self.post("/archive/inspect", {"path": "p.zip"})
        self.assertEqual((info["encrypted"], info["encryption"]), (True, "aes"))
        status, info = await self.post("/archive/inspect", {"path": "p.zip", "password": "wrong"})
        self.assertFalse(info["password_ok"])
        status, error = await self.post("/archive/extract", {"path": "p.zip", "destination": "out/"})
        self.assertEqual(status, 400)
        self.assertIn("密码", error["error"]["message"])
        status, error = await self.post("/archive/extract", {"path": "p.zip", "destination": "out/", "password": "wrong"})
        self.assertEqual(status, 400)
        await self.put("out/a.txt", b"old")
        job = await self.extract({"path": "p.zip", "destination": "out/", "password": "secret", "conflict": "skip"})
        self.assertEqual((job["status"], job["done_files"], job["skipped"]), ("completed", 1, 1), job)
        self.assertEqual(await self.read("out/a.txt"), b"old")
        self.assertEqual(await self.read("out/b.txt"), b"beta" * 100)
        job = await self.extract({"path": "p.zip", "destination": "out/", "password": "secret", "conflict": "rename"})
        self.assertEqual(job["renamed"], 2)
        self.assertEqual(await self.read("out/a (1).txt"), b"alpha" * 100)
        job = await self.extract({"path": "p.zip", "destination": "out/", "password": "secret", "conflict": "overwrite", "keep_archive": False})
        self.assertEqual((job["status"], job["archive_removed"]), ("completed", True), job)
        self.assertEqual(await self.read("out/a.txt"), b"alpha" * 100)
        self.assertNotIn("p.zip", self.keys(""))
        # 原压缩包在回收站里，可以还原。
        self.assertEqual(self.app.metadata.db.execute("SELECT COUNT(*) FROM trash WHERE original_path='p.zip'").fetchone()[0], 1)

    async def test_corrupt_entry_fails_alone_and_keeps_archive(self):
        data = bytearray(build_zip([(b"good.txt", b"good" * 50, 8, None, True), (b"bad.txt", b"bad" * 50, 0, None, True)]))
        position = data.find(b"bad" * 50)
        data[position] ^= 0xFF
        await self.put("c.zip", bytes(data))
        job = await self.extract({"path": "c.zip", "destination": "c/", "keep_archive": False})
        self.assertEqual((job["status"], job["done_files"], job["failed"], job["archive_removed"]), ("completed", 1, 1, False), job)
        self.assertIn("校验失败", job["failures"][0]["error"])
        self.assertEqual(self.keys("c/"), ["c/good.txt"])

    async def test_tar_family_and_single_gz(self):
        buffer = io.BytesIO()
        long_name = "深/" + "很长的目录名" * 20 + "/文件.txt"
        with tarfile.open(fileobj=buffer, mode="w:gz", format=tarfile.GNU_FORMAT) as archive:
            for name, content in (("目录/a.txt", b"A" * 1000), (long_name, b"long")):
                info = tarfile.TarInfo(name)
                info.size = len(content)
                archive.addfile(info, io.BytesIO(content))
            folder = tarfile.TarInfo("空目录")
            folder.type = tarfile.DIRTYPE
            archive.addfile(folder)
            link = tarfile.TarInfo("链接")
            link.type, link.linkname = tarfile.SYMTYPE, "目录/a.txt"
            archive.addfile(link)
        await self.put("t.tar.gz", buffer.getvalue())
        status, info = await self.post("/archive/inspect", {"path": "t.tar.gz"})
        self.assertEqual((info["format"], info["listable"]), ("tar.gz", False))
        job = await self.extract({"path": "t.tar.gz", "destination": "t/"})
        self.assertEqual((job["status"], job["done_files"], job["failed"]), ("completed", 2, 1), job)
        self.assertEqual(await self.read("t/目录/a.txt"), b"A" * 1000)
        self.assertEqual(await self.read("t/" + long_name), b"long")
        self.assertIn("t/空目录/", self.keys("t/"))
        pax = io.BytesIO()
        with tarfile.open(fileobj=pax, mode="w:xz", format=tarfile.PAX_FORMAT) as archive:
            info = tarfile.TarInfo("pax/" + "名" * 120 + ".txt")
            info.size = 3
            archive.addfile(info, io.BytesIO(b"pax"))
        await self.put("x.tar.xz", pax.getvalue())
        job = await self.extract({"path": "x.tar.xz", "destination": ""})
        self.assertEqual(job["status"], "completed", job)
        self.assertEqual(await self.read("pax/" + "名" * 120 + ".txt"), b"pax")
        await self.put("notes.txt.gz", zlib.compress(b"hello", wbits=31))
        job = await self.extract({"path": "notes.txt.gz", "destination": ""})
        self.assertEqual(await self.read("notes.txt"), b"hello")

    async def test_unsupported_quota_and_bad_destination(self):
        await self.put("a.7z", b"7z\xbc\xaf\x27\x1c" + b"\0" * 32)
        status, error = await self.post("/archive/inspect", {"path": "a.7z"})
        self.assertEqual(status, 400)
        self.assertIn("7z", error["error"]["message"])
        data = build_zip([(b"huge.bin", b"\0" * 2_000_000, 8, None, True)])
        await self.put("q.zip", data)
        self.app.accounts.set_quota(self.alice.id, len(data) + 1000)
        status, error = await self.post("/archive/extract", {"path": "q.zip", "destination": "q/"})
        self.assertNotIn(status, (200, 201))
        self.assertIn("空间不足", error["error"]["message"])
        for destination in ("../x/", ".tgdrive/x/", "/abs/"):
            status, _ = await self.post("/archive/extract", {"path": "q.zip", "destination": destination})
            self.assertIn(status, (400, 403), destination)
        status, _ = await self.post("/archive/extract", {"path": "q.zip", "destination": "", "conflict": "merge"})
        self.assertEqual(status, 400)

    async def test_browse_zip_and_read_single_entry(self):
        data = build_zip([("文档/".encode(), b"", 0, None, True), ("文档/说明.md".encode(), "# 标题\n".encode() * 50, 8, None, True),
                          (b"raw.bin", b"plain bytes", 0, None, True), (b"secret.txt", b"hidden" * 10, 8, "zipcrypto", True),
                          (b"../evil.txt", b"no", 0, None, True)])
        await self.put("包/b.zip", data)
        status, listing = await self.post("/archive/browse", {"path": "包/b.zip"})
        self.assertEqual(status, 200, listing)
        self.assertTrue(listing["listable"])
        names = {item["name"]: item for item in listing["entries"]}
        self.assertEqual(sorted(names), ["raw.bin", "secret.txt", "文档/", "文档/说明.md"], "越界的条目不列出")
        self.assertTrue(names["secret.txt"]["encrypted"])
        md = names["文档/说明.md"]
        query = f"path={quote('包/b.zip')}&index={md['index']}&etag={listing['etag']}"
        status, headers, body = await self.client.request("GET", f"/api/user/v1/archive/entry?{query}", headers=self.auth)
        self.assertEqual((status, body.decode()), (200, "# 标题\n" * 50))
        self.assertEqual(headers["content-security-policy"], "sandbox")
        self.assertIn("filename*=UTF-8''%E8%AF%B4%E6%98%8E.md", headers["content-disposition"])
        # 加密条目、目录与过期的版本都拒绝。
        for index, etag in ((names["secret.txt"]["index"], listing["etag"]), (names["文档/"]["index"], listing["etag"]), (md["index"], "stale")):
            status, _, body = await self.client.request("GET", f"/api/user/v1/archive/entry?path={quote('包/b.zip')}&index={index}&etag={etag}", headers=self.auth)
            self.assertEqual(status, 400, body)
        # TAR 没有目录索引，不列出。
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as archive:
            info = tarfile.TarInfo("a.txt"); info.size = 1; archive.addfile(info, io.BytesIO(b"a"))
        await self.put("包/t.tar", buffer.getvalue())
        status, listing = await self.post("/archive/browse", {"path": "包/t.tar"})
        self.assertEqual((status, listing["listable"], listing["format"]), (200, False, "tar"))

    async def test_extract_selected_entries_keeps_archive(self):
        data = build_zip([("文档/".encode(), b"", 0, None, True), ("文档/a.txt".encode(), b"aaa", 0, None, True),
                          ("文档/b.txt".encode(), b"bbb", 8, None, True), (b"c.txt", b"ccc", 0, None, True),
                          (b"secret.txt", b"hidden", 8, "zipcrypto", True)])
        await self.put("包/s.zip", data)
        status, listing = await self.post("/archive/browse", {"path": "包/s.zip"})
        index = {item["name"]: item["index"] for item in listing["entries"]}
        # 只选未加密的文件时不需要密码；要求移走压缩包也会保留。
        job = await self.extract({"path": "包/s.zip", "destination": "out/", "keep_archive": False, "entries": [index["文档/a.txt"], index["c.txt"]]})
        self.assertEqual((job["status"], job["done_files"], job["total_files"], job["partial"], job["keep_archive"]), ("completed", 2, 2, True, True), job)
        self.assertEqual(self.keys("out/"), ["out/c.txt", "out/文档/a.txt"])
        self.assertIn("包/s.zip", self.keys("包/"))
        audit = self.app.metadata.db.execute("SELECT detail FROM audit_log WHERE action='archive.extract' ORDER BY id DESC LIMIT 1").fetchone()
        self.assertTrue(json.loads(audit["detail"])["partial"])
        # 选中加密文件仍要密码；空选择、越界编号与只选文件夹都拒绝。
        status, error = await self.post("/archive/extract", {"path": "包/s.zip", "destination": "out2/", "entries": [index["secret.txt"]]})
        self.assertEqual(status, 400, error)
        for entries in ([], [999], [index["文档/"]], ["1"], [True]):
            status, error = await self.post("/archive/extract", {"path": "包/s.zip", "destination": "out3/", "entries": entries})
            self.assertEqual(status, 400, (entries, error))

    async def compress(self, body, prefix="/api/user/v1"):
        status, job = await self.post("/archive/compress", body, prefix)
        self.assertEqual(status, 201, job)
        async with asyncio.timeout(30):
            while True:
                status, _, data = await self.client.request("GET", f"{prefix}/archive/jobs?ids={job['id']}", headers=self.auth)
                job = json.loads(data)["jobs"][0]
                if job["status"] not in ("queued", "running"):
                    return job
                await asyncio.sleep(0.02)

    async def test_compress_folders_and_files_into_zip(self):
        big = os.urandom(300_000)
        await self.put("项目/src/a.txt", b"hello " * 1000)
        await self.put("项目/src/深/b.bin", big)
        await self.put("项目/readme.md", b"# readme")
        job = await self.compress({"paths": ["项目/src/", "项目/readme.md"], "name": "打包"})
        self.assertEqual((job["status"], job["kind"], job["archive"], job["total_files"], job["done_files"]),
                         ("completed", "compress", "项目/打包.zip", 3, 3), job)
        with zipfile.ZipFile(io.BytesIO(await self.read("项目/打包.zip"))) as archive:
            self.assertEqual(sorted(archive.namelist()), ["readme.md", "src/a.txt", "src/深/b.bin"])
            self.assertEqual(archive.read("src/深/b.bin"), big)
            self.assertEqual(archive.getinfo("src/a.txt").compress_type, zipfile.ZIP_DEFLATED)
            self.assertLess(archive.getinfo("src/a.txt").compress_size, 1000, "可压缩的内容按 Deflate 变小")
        self.assertEqual(self.app.objects.head_object(self.scope, "项目/打包.zip").content_type, "application/zip")
        # 同名自动改名；不压缩也可以；保存位置不能在要压缩的文件夹里。
        job = await self.compress({"paths": ["项目/readme.md"], "name": "打包.zip", "compression": "store"})
        self.assertEqual((job["status"], job["archive"]), ("completed", "项目/打包 (1).zip"), job)
        with zipfile.ZipFile(io.BytesIO(await self.read("项目/打包 (1).zip"))) as archive:
            self.assertEqual(archive.getinfo("readme.md").compress_type, zipfile.ZIP_STORED)
        status, error = await self.post("/archive/compress", {"paths": ["项目/src/"], "name": "x", "destination": "项目/src/深/"})
        self.assertEqual(status, 400, error)
        status, error = await self.post("/archive/compress", {"paths": ["项目/src/"], "name": "a/b"})
        self.assertEqual(status, 400, error)
        audit = self.app.metadata.db.execute("SELECT target, detail FROM audit_log WHERE action='archive.compress'").fetchall()
        self.assertTrue(audit)
        self.assertTrue(all(row["target"] is None and "项目" not in (row["detail"] or "") for row in audit), "审计不记路径")

    async def test_private_space_extracts_with_unlock_and_stops_when_locked(self):
        status, _, data = await self.client.request("POST", "/api/user/v1/private/unlock", json.dumps({"password": "alice password"}).encode(), self.auth)
        self.assertEqual(status, 200, data)
        access = json.loads(data)["access"]
        await self.app.objects.put_object(Scope(self.alice.bucket_id, private_access=True), ".tgdrive/private/a.zip",
                                          build_zip([(b"x.txt", b"secret file", 8, None, True)]), None, "application/zip")
        self.auth = {**self.auth, "x-private-access": access}
        job = await self.extract({"path": ".tgdrive/private/a.zip", "destination": ".tgdrive/private/解压/"}, "/api/user/v1/private")
        self.assertEqual((job["status"], job["private"]), ("completed", True), job)
        self.assertEqual(self.keys(".tgdrive/private/解压/"), [".tgdrive/private/解压/x.txt"])
        # 普通接口看不到私密任务，也不能把私密压缩包解到普通位置。
        status, _, data = await self.client.request("GET", "/api/user/v1/archive/jobs", headers=self.auth)
        self.assertEqual(json.loads(data)["jobs"], [])
        status, _ = await self.post("/archive/extract", {"path": ".tgdrive/private/a.zip", "destination": "out/"}, "/api/user/v1/private")
        self.assertIn(status, (400, 403))

    async def test_private_space_requires_unlock(self):
        status, _ = await self.post("/archive/inspect", {"path": ".tgdrive/private/a.zip"})
        self.assertIn(status, (400, 403, 404, 423))
        status, _ = await self.post("/archive/inspect", {"path": ".tgdrive/private/a.zip"}, "/api/user/v1/private")
        self.assertIn(status, (401, 403, 423))


# ---- 用 7z 单包和分卷样本验证在线解压，存储以字节对象代替 ----

def split_archive(archive: bytes, name: str) -> dict[str, bytes]:
    width = (len(archive) + 2) // 3
    return {f"{name}.{index + 1:03d}": archive[start:start + width]
            for index, start in enumerate(range(0, len(archive), width))}


def encrypted_archive(files: dict[str, bytes], password: str, header_encryption: bool, *,
                      store: bool = False, dictionary_size: int | None = None) -> bytes:
    import py7zr

    buffer = io.BytesIO()
    compression = {"id": py7zr.FILTER_COPY} if store else {"id": lzma.FILTER_LZMA2, "preset": 2}
    filters = [compression, {"id": py7zr.FILTER_CRYPTO_AES256_SHA256}]
    with py7zr.SevenZipFile(buffer, "w", password=password, header_encryption=header_encryption, filters=filters) as archive:
        for name, data in files.items():
            archive.writestr(data, name)
        if dictionary_size is not None:
            # 扩大头部声明的 LZMA2 字典，验证解码内存边界时无需在压缩阶段也分配同样大的字典。
            coders = archive.header.main_streams.unpackinfo.folders[0].coders
            lzma2 = next(coder for coder in coders if coder["method"] == b"\x21")
            lzma2["properties"] = lzma._encode_filter_properties({"id": lzma.FILTER_LZMA2, "dict_size": dictionary_size})
    return buffer.getvalue()


@unittest.skipUnless(shutil.which("bsdtar") and find_library("archive"), "需要支持 7z 的 libarchive 和 bsdtar")
class SevenZipExtractTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.files = {"跨卷.bin": random.Random(7).randbytes(800_000), "空文件.txt": b""}
        with tempfile.TemporaryDirectory() as folder:
            for name, data in cls.files.items():
                (Path(folder) / name).write_bytes(data)
            cls.archive = subprocess.run(["bsdtar", "--format=7zip", "--options", "7zip:compression=lzma2", "-cf", "-", *cls.files],
                                         cwd=folder, capture_output=True, check=True).stdout
        cls.volumes = split_archive(cls.archive, "资料.7z")

    async def asyncSetUp(self):
        self.store = MemoryObjects(self.volumes)
        self.archives = ArchiveService(self.store)
        self.scope = Scope(1)
        self.paths = list(self.volumes)
        self.first = self.paths[0]

    async def asyncTearDown(self):
        await self.archives.stop()

    async def submit(self):
        result = await self.archives.start(1, self.scope, self.first, "资料/", None, "rename", False,
                                           volumes=list(reversed(self.paths)))
        return self.archives.jobs[result["id"]]

    async def test_browse_and_extract_single_archive(self):
        name = "资料.7Z"
        self.store.objects[name] = self.archive
        info = await self.archives.inspect(self.scope, name, None, None)
        self.assertEqual((info["format"], info["size"], info["listable"]), ("7z", len(self.archive), False))
        listing = await self.archives.browse(self.scope, name)
        self.assertEqual((listing["format"], listing["listable"], listing["entries"]), ("7z", False, []))
        with self.assertRaisesRegex(ArchiveError, "整包解压"):
            await self.archives.start(1, self.scope, name, "资料/", None, "rename", False, [0])
        result = await self.archives.start(1, self.scope, name, "资料/", None, "rename", False)
        job = self.archives.jobs[result["id"]]

        async def trash(scope, keys):
            self.assertEqual(job.status, "running")

        self.store.trash.side_effect = trash
        await job.task
        self.assertEqual((job.status, job.done_files, job.archive_removed), ("completed", len(self.files), True), job.error)
        for filename, data in self.files.items():
            self.assertEqual(self.store.objects[f"资料/{filename}"], data)
        self.store.trash.assert_awaited_once_with(self.scope, [name])

    async def test_reject_truncated_archive_and_unselected_volumes(self):
        name = "截断.7z"
        self.store.objects[name] = self.archive[:32]
        with self.assertRaisesRegex(ArchiveError, "压缩包不完整"):
            await self.archives.inspect(self.scope, name, None, None)
        with self.assertRaisesRegex(ArchiveError, "选齐所有 7z 分卷"):
            await self.archives.start(1, self.scope, self.first, "资料/", None, "rename", True)
        self.assertFalse(self.archives.jobs)

    async def test_extract_reordered_volumes_and_keep_sources(self):
        info = await self.archives.inspect(self.scope, self.first, None, None, volumes=self.paths)
        self.assertEqual((info["format"], info["size"], info["listable"]), ("7z", sum(map(len, self.volumes.values())), False))
        job = await self.submit()
        await job.task
        self.assertEqual((job.status, job.done_files, job.keep_archive), ("completed", len(self.files), True), job.error)
        for name, data in self.files.items():
            self.assertEqual(self.store.objects[f"资料/{name}"], data)
        for path, data in self.volumes.items():
            self.assertEqual(self.store.objects[path], data)
        self.store.trash.assert_not_awaited()

    async def test_reject_missing_middle_or_last_volume(self):
        for paths, message in ((self.paths[::2], "连续分卷"), (self.paths[:-1], "分卷不完整")):
            with self.subTest(paths=paths), self.assertRaisesRegex(ArchiveError, message):
                await self.archives.start(1, self.scope, self.first, "资料/", None, "rename", True, volumes=paths)
        self.assertFalse(self.archives.jobs)

    async def test_stop_when_volume_changed_after_submission(self):
        job = await self.submit()
        self.store.objects[self.paths[-1]] += b"changed"
        await job.task
        self.assertEqual(job.status, "failed", job.error)
        self.assertIn("分卷已被修改", job.error)
        self.assertEqual(set(self.store.objects), set(self.paths))

    async def test_waiting_7z_jobs_can_cancel_or_use_updated_memory(self):
        configured = 768
        key = "资料.7z"
        self.store.objects[key] = self.archive
        service = ArchiveService(self.store, memory_bytes=2048 * MIB, sevenzip_memory_mib=lambda: configured)
        started, release = asyncio.Event(), asyncio.Event()
        write = self.store.put_object

        async def slow_write(scope, target, body, size, content_type, *, buffered=False, if_absent=False):
            if target.startswith("第一套/"):
                started.set()
                await release.wait()
            await write(scope, target, body, size, content_type, buffered=buffered, if_absent=if_absent)

        async def start(destination):
            result = await service.start(1, self.scope, key, destination, None, "rename", True)
            return service.jobs[result["id"]]

        self.store.put_object = slow_write
        try:
            first = await start("第一套/")
            await asyncio.wait_for(started.wait(), 5)
            cancelled = await start("取消/")
            await asyncio.sleep(0)
            self.assertEqual(cancelled.status, "queued")
            self.assertEqual(service.cancel(1, False, cancelled.id)["status"], "cancelled")
            waiting = await start("第二套/")
            await asyncio.sleep(0)
            self.assertEqual(waiting.status, "queued")
            configured = 256
            await asyncio.wait_for(waiting.task, 5)
            self.assertEqual((first.status, waiting.status, waiting.done_files), ("running", "completed", len(self.files)))
            release.set()
            await first.task
            self.assertEqual(first.status, "completed")
        finally:
            await service.stop()


# 加密 7z 样本由 py7zr 生成；它只是测试工具，不是运行依赖，没装时跳过（与依赖 FFmpeg 的测试一致）。
@unittest.skipUnless(importlib.util.find_spec("py7zr"), "需要 py7zr 生成加密 7z 测试样本")
class SevenZipPasswordTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.password = secrets.token_urlsafe(16) + "密码 "
        cls.files = {"材料/跨卷.bin": random.Random(17).randbytes(1_600_000), "空文件.txt": b""}
        # 仅加密的存储条目用错密码时仍可输出同样长度的数据，必须等 CRC 通过才能提交。
        cls.cases = {}
        for encrypt_names in (False, True):
            archive = encrypted_archive(cls.files, cls.password, encrypt_names, store=not encrypt_names)
            cls.cases[encrypt_names, False] = {"加密.7z": archive}
            cls.cases[encrypt_names, True] = split_archive(archive, "加密.7z")

    async def extract(self, sources, password, *, split, memory_bytes=None):
        store = MemoryObjects(sources)
        service = ArchiveService(store, memory_bytes=memory_bytes)
        paths = list(sources)
        result = await service.start(1, Scope(1), paths[0], "结果/", password, "rename", True, volumes=paths[::-1] if split else None)
        job = service.jobs[result["id"]]
        await job.task
        return store, job.public()

    @unittest.skipUnless(sys.platform == "linux", "Linux 解码进程内存限制")
    async def test_large_dictionary_with_container_memory_budget(self):
        data = b"LZMA2 dictionary sample\n" * 4096
        sources = {"加密.7z": encrypted_archive({"sample.txt": data}, self.password, True, dictionary_size=256 * MIB)}
        store, job = await self.extract(sources, self.password, split=False, memory_bytes=1024 * MIB)
        self.assertEqual((job["status"], job["password_error"]), ("failed", False), job)
        self.assertIn("解码内存不足", job["error"])
        self.assertEqual(store.objects, sources)

        store, job = await self.extract(sources, self.password, split=False, memory_bytes=2048 * MIB)
        self.assertEqual((job["status"], job["done_files"]), ("completed", 1), job)
        self.assertEqual(store.objects["结果/sample.txt"], data)

    async def test_archive_with_more_than_50000_entries(self):
        # 用可跳过的资源分支覆盖全部条目，再校验最后一个文件的内容。
        files = {f"__MACOSX/{index}.txt": b"" for index in range(50_000)}
        files["sample.txt"] = b"last entry"
        archive = await asyncio.to_thread(encrypted_archive, files, self.password, True)
        store, job = await self.extract({"加密.7z": archive}, self.password, split=False, memory_bytes=2048 * MIB)
        self.assertEqual((job["status"], job["done_files"]), ("completed", 1), job)
        self.assertEqual(store.objects["结果/sample.txt"], files["sample.txt"])

    async def test_correct_password_for_content_and_encrypted_names(self):
        for (encrypt_names, split), sources in self.cases.items():
            with self.subTest(encrypt_names=encrypt_names, split=split):
                store, job = await self.extract(sources, self.password, split=split)
                self.assertEqual((job["status"], job["done_files"], job["password_error"]), ("completed", 2, False), job)
                self.assertNotIn(self.password, str(job))
                store.trash.assert_not_awaited()
                for filename, expected in self.files.items():
                    self.assertEqual(store.objects[f"结果/{filename}"], expected)

    async def test_wrong_password_leaves_no_unverified_file(self):
        for (encrypt_names, split), sources in self.cases.items():
            with self.subTest(encrypt_names=encrypt_names, split=split):
                store, job = await self.extract(sources, secrets.token_urlsafe(16), split=split)
                self.assertEqual((job["status"], job["done_bytes"], job["password_error"]), ("failed", 0, True), job)
                self.assertIn("密码不正确", job["error"])
                self.assertEqual(store.objects, sources)

    @unittest.skipUnless(find_library("archive"), "需要支持 7z 的 libarchive")
    async def test_missing_password_can_retry(self):
        for (encrypt_names, split), sources in self.cases.items():
            with self.subTest(encrypt_names=encrypt_names, split=split):
                store, job = await self.extract(sources, None, split=split)
                self.assertEqual((job["status"], job["password_error"]), ("failed", True), job)
                self.assertIn("需要密码", job["error"])
                self.assertEqual(store.objects, sources)


# ---- 用 RARLAB 生成的样本验证单包、密码分卷和写入前的完整性校验 ----

FIXTURES = Path(__file__).with_name("fixtures") / "rar"
DESCRIPTION = "验收 RAR\n".encode()
PASSPHRASE = "fixture"


class RarVolumeTests(unittest.TestCase):
    def test_order_by_number_and_reject_missing_or_mixed_volumes(self):
        for paths in (["a/资料.part02.RAR", "a/资料.part01.rar"], ["a/资料.r00", "a/资料.rar"]):
            with self.subTest(paths=paths):
                self.assertEqual(ordered_archive_volumes(paths[0], paths), ("rar", list(reversed(paths))))
        for paths in (["a/资料.part01.rar", "a/资料.part03.rar"], ["a/资料.rar", "b/资料.r00"]):
            with self.subTest(paths=paths), self.assertRaises(ArchiveError):
                ordered_archive_volumes(paths[0], paths)


@unittest.skipUnless(Path(os.environ.get("TGDRIVE_RAR_LIBRARY") or LIBRARY).is_file(), "需要 Tessera RAR 解码库")
class RarExtractTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.store = MemoryObjects({path.name: path.read_bytes() for path in FIXTURES.glob("*.rar")})
        self.archives = ArchiveService(self.store)
        self.scope = Scope(1)

    async def asyncTearDown(self):
        await self.archives.stop()

    async def extract(self, path, password=None, *, volumes=None):
        result = await self.archives.start(1, self.scope, path, "output/", password, "overwrite", False, volumes=volumes)
        job = self.archives.jobs[result["id"]]
        await asyncio.wait_for(job.task, 20)
        return job

    async def test_single_archive_and_verified_output(self):
        path = "simple.rar"
        info = await self.archives.browse(self.scope, path)
        self.assertEqual((info["format"], info["listable"]), ("rar", False))
        job = await self.extract(path)
        self.assertEqual((job.status, job.done_files, job.archive_removed), ("completed", 2, True), job.error)
        self.assertEqual(self.store.objects["output/文档.txt"], DESCRIPTION)
        self.assertEqual(self.store.objects["output/empty.txt"], b"")

        self.store.objects[path] = self.store.objects[path].replace(DESCRIPTION, b"x" * len(DESCRIPTION))
        self.store.objects["output/文档.txt"] = b"existing"
        self.store.trash.reset_mock()
        job = await self.extract(path)
        self.assertEqual(job.status, "failed")
        self.assertEqual(self.store.objects["output/文档.txt"], b"existing")
        self.store.trash.assert_not_awaited()

    async def test_encrypted_volumes_retry_and_check_last_volume(self):
        first, last = "encrypted.part1.rar", "encrypted.part2.rar"
        paths = [last, first]
        for password, volumes, password_error in ((None, paths, True), ("wrong", paths, True), (PASSPHRASE, [first], False)):
            with self.subTest(volumes=volumes, password_error=password_error):
                job = await self.extract(volumes[0], password, volumes=volumes)
                self.assertEqual((job.status, job.password_error, job.done_files), ("failed", password_error, 0), job.error)
                self.assertNotIn("output/payload.bin", self.store.objects)
        job = await self.extract(last, PASSPHRASE, volumes=paths)
        self.assertEqual((job.status, job.done_files, job.keep_archive), ("completed", 1, True), job.error)
        self.assertEqual(self.store.objects["output/payload.bin"], Random(919).randbytes(2300))
        self.store.trash.assert_not_awaited()


# ---- 用内存存储验证大包解压的输出分块、磁盘预算和清理 ----

def stored_zip() -> tuple[bytes, bytes]:
    payload = b"x" * (FRAME_SIZE + 17)
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("data.txt", payload)
    return buffer.getvalue(), payload


class PipelineObjects(MemoryObjects):
    def __init__(self, objects):
        super().__init__(objects)
        self.transfers = TransferSlots(1, 1, 0.2)
        self.ranges = []
        self.write_error = None
        self.pause_at = None
        self.downloading = asyncio.Event()

    async def get_object(self, scope, key, start, end):
        self.ranges.append((key, start, end))
        info = self.head_object(scope, key)

        async def stream():
            async with self.transfers.slot(scope.bucket_id):
                for offset in range(start, end, FRAME_SIZE):
                    if self.pause_at == (start, end, offset):
                        self.downloading.set()
                        await asyncio.Future()
                    yield self.objects[key][offset:min(offset + FRAME_SIZE, end)]

        return info, stream()

    async def put_object(self, scope, key, body, size, content_type, *, buffered=False, if_absent=False):
        async def consume():
            async for piece in body:
                if len(piece) > CHUNK:
                    raise AssertionError("解压输出块大于限制")
                if self.write_error is not None:
                    raise self.write_error
                yield piece

        async with aclosing(consume()) as chunks:
            if buffered:
                await super().put_object(scope, key, chunks, size, content_type, buffered=True, if_absent=if_absent)
            else:
                async with self.transfers.slot(scope.bucket_id):
                    await super().put_object(scope, key, chunks, size, content_type, if_absent=if_absent)


class ArchivePipelineTests(unittest.IsolatedAsyncioTestCase):
    async def test_gzip_output_is_bounded_and_truncation_fails(self):
        block = b"a" * CHUNK
        compressor = zlib.compressobj(wbits=31)
        data = b"".join(compressor.compress(block) for _ in range(24)) + compressor.flush()

        async def chunks(payload):
            yield payload

        count, largest = 0, 0
        async for piece in decompressed(chunks(data), "gz"):
            count += len(piece)
            largest = max(largest, len(piece))
        self.assertEqual((count, largest), (24 * CHUNK, CHUNK))
        with self.assertRaisesRegex(ArchiveError, "不完整"):
            async for _ in decompressed(chunks(data[:-5]), "gz"):
                pass

    async def test_zip_and_tar_gz_read_with_one_transfer_slot(self):
        archive, contents = stored_zip()
        tar = io.BytesIO()
        with tarfile.open(fileobj=tar, mode="w:gz") as bundle:
            member = tarfile.TarInfo("data.txt")
            member.size = len(contents)
            bundle.addfile(member, io.BytesIO(contents))
        for path, data in (("large.zip", archive), ("large.tar.gz", tar.getvalue())):
            with self.subTest(path=path):
                store = PipelineObjects({path: data})
                service = ArchiveService(store)
                self.addAsyncCleanup(service.stop)
                started = await service.start(1, Scope(1), path, "out/", None, "rename", True)
                job = service.jobs[started["id"]]
                await asyncio.wait_for(job.task, 5)
                self.assertEqual(job.status, "completed", job.error)
                self.assertEqual(store.objects["out/data.txt"], contents)

    async def test_disk_budget_reserves_space_before_concurrent_downloads(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            reserve = 4 * FRAME_SIZE
            size = 2 * FRAME_SIZE
            disk = ArchiveStaging(path, lambda: reserve)
            free = reserve + size + 2 * OVERHEAD + FRAME_SIZE
            with patch("tgdrive.archive_staging.shutil.disk_usage", return_value=SimpleNamespace(free=free)):
                async with disk.allocate(size) as first:
                    self.assertIsNotNone(first)
                    async with disk.allocate(size) as second:
                        self.assertIsNone(second)
                    block = b"archive input" * 11
                    block = block.ljust(FRAME_SIZE, b"a")
                    await first.append(block)
                    await first.append(block)
                    self.assertEqual(await first.read(FRAME_SIZE - 3, FRAME_SIZE + 5), block[-3:] + block[:5])
                    first.file.seek(0)
                    self.assertNotIn(block[:100], first.file.read(FRAME_SIZE))
                    if os.name == "posix":
                        self.assertEqual(os.fstat(first.file.fileno()).st_nlink, 0)
                self.assertTrue(first.file.closed)
                async with disk.allocate(size) as next_job:
                    self.assertIsNotNone(next_job)
            self.assertEqual(list(path.iterdir()), [])

    async def test_staging_fallback_failure_and_shutdown_close_the_file(self):
        archive, contents = stored_zip()
        # 每个场景使用自己的对象、预算和匿名临时文件。
        for mode in ("staged", "no_space", "space_changed", "write_error", "stop"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                store = PipelineObjects({"large.zip": archive})
                staging = ArchiveStaging(Path(directory), lambda: 0)
                service = ArchiveService(store, staging=staging)
                if mode == "write_error":
                    store.write_error = OSError(errno.ENOSPC, "fixture")
                if mode == "stop":
                    store.pause_at = (0, len(archive), FRAME_SIZE)
                choices = {"no_space": [False], "space_changed": [True, True, False],
                           "staged": [True] * 3, "write_error": [True] * 3, "stop": [True] * 2}
                files = []
                original = tempfile.TemporaryFile

                def open_temp(*args, _original=original, _files=files, **kwargs):
                    file = _original(*args, **kwargs)
                    _files.append(file)
                    return file

                # 记录真实文件描述符的关闭结果，磁盘空间判断使用可控快照。
                with (patch.object(staging, "_has_space", side_effect=choices[mode]),
                      patch("tgdrive.extract.STAGE_MIN_SIZE", 1),
                      patch("tgdrive.archive_staging.tempfile.TemporaryFile", side_effect=open_temp)):
                    try:
                        started = await service.start(1, Scope(1), "large.zip", "out/", None, "rename", False)
                        job = service.jobs[started["id"]]
                        mark = len(store.ranges)
                        if mode == "stop":
                            await asyncio.wait_for(store.downloading.wait(), 5)
                            self.assertTrue(job.public()["staging"])
                            await asyncio.wait_for(service.stop(), 5)
                            self.assertTrue(job.task.done())
                        else:
                            await asyncio.wait_for(job.task, 5)
                    finally:
                        await service.stop()
                self.assertEqual(len(files), int(mode != "no_space"))
                self.assertTrue(all(file.closed for file in files))
                self.assertEqual(list(Path(directory).iterdir()), [])
                if mode == "stop":
                    self.assertEqual(job.status, "cancelled")
                    store.trash.assert_not_awaited()
                elif mode == "write_error":
                    self.assertEqual(job.status, "failed")
                    self.assertIn("服务器磁盘空间不足", job.error)
                    self.assertNotIn("out/data.txt", store.objects)
                    store.trash.assert_not_awaited()
                else:
                    self.assertEqual(job.status, "completed", job.error)
                    self.assertEqual(store.objects["out/data.txt"], contents)
                    if mode == "staged":
                        self.assertEqual(store.ranges[mark:], [("large.zip", 0, len(archive))])
