"""书籍索引用的 SQL 分类要与 Python 的 book_type 逐项一致。"""
import itertools
import sqlite3
import unittest

from tgdrive.library import BOOK_FORMATS, BOOK_SQL, DOCUMENT_FORMATS, book_type


class BookIndexTests(unittest.TestCase):
    def test_sql_matches_python(self):
        formats = BOOK_FORMATS + DOCUMENT_FORMATS
        suffixes = [value for extensions, _, _ in formats for value in extensions] + ["jpg", "zip", "bin", ""]
        mimes = {value for _, known, containers in formats for value in (*known, *containers)} | {
            None, "", "application/octet-stream", "binary/x", "image/jpeg", "video/mp4", "audio/mpeg", "text/plain; charset=utf-8", " Application/PDF ;x", "application/json"}
        db = sqlite3.connect(":memory:")
        db.execute("CREATE TABLE objects(key TEXT, content_type TEXT)")
        for suffix, mime in itertools.product(suffixes, mimes):
            for key in (f"目录/a.{suffix}", f"目录/a.{suffix.upper()}", suffix):
                db.execute("DELETE FROM objects")
                db.execute("INSERT INTO objects VALUES(?,?)", (key, mime))
                expected = 2 if book_type(key, mime) else 1 if book_type(key, mime, documents=True) else 0
                with self.subTest(key=key, mime=mime):
                    self.assertEqual(db.execute(f"SELECT {BOOK_SQL} FROM objects").fetchone()[0], expected)


if __name__ == "__main__":
    unittest.main()
