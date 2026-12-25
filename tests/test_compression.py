"""JSON 响应压缩：只压缩客户端接受的、足够大的 JSON；流式目录逐段可解。"""
import asyncio
import gzip
import unittest
import zlib

from tgdrive.compression import MIN_SIZE, accepts_encoding, accepts_gzip, gzip_send
from tgdrive.static import _accepts


def run(content_type, bodies, extra=()):
    sent = []

    async def send(message):
        sent.append(message)

    async def main():
        wrapped = gzip_send(send)
        await wrapped({"type": "http.response.start", "status": 200,
                       "headers": [(b"content-type", content_type), (b"content-length", b"%d" % sum(map(len, bodies))), *extra]})
        for index, body in enumerate(bodies):
            await wrapped({"type": "http.response.body", "body": body, "more_body": index < len(bodies) - 1})
    asyncio.run(main())
    return dict(sent[0]["headers"]), [item["body"] for item in sent[1:]]


class CompressionTests(unittest.TestCase):
    def test_accept_header(self):
        for value, expected in (("gzip, br", True), ("br", False), ("", False), ("gzip;q=0", False), ("*;q=0.5", True)):
            self.assertEqual(accepts_gzip(value), expected, value)

    def test_accept_encoding_quality_and_wildcard_precedence(self):
        cases = (
            ("*;q=0, gzip;q=1", "gzip", True),
            ("gzip;q=0, *;q=1", "gzip", False),
            ("gzip;level=1;q=0.5", "gzip", True),
            ("gzip; q=0.0000", "gzip", False),
            ("gzip;q=bad", "gzip", False),
            ("br; q=0.4, *;q=0", "gzip", False),
            ("BR;Q=0.4", "br", True),
        )
        for value, coding, expected in cases:
            self.assertEqual(accepts_encoding(value, coding), expected, (value, coding))
            self.assertEqual(_accepts(value, coding), expected, (value, coding))

    def test_large_json_is_compressed_with_exact_length(self):
        data = b'{"a":"' + b"x" * MIN_SIZE + b'"}'
        headers, bodies = run(b"application/json; charset=utf-8", [data])
        self.assertEqual(headers[b"content-encoding"], b"gzip")
        self.assertEqual(int(headers[b"content-length"]), len(bodies[0]))
        self.assertEqual(gzip.decompress(bodies[0]), data)

    def test_small_json_and_file_content_are_untouched(self):
        for content_type, body in ((b"application/json", b"{}"), (b"video/mp4", b"x" * 9000)):
            headers, bodies = run(content_type, [body])
            self.assertNotIn(b"content-encoding", headers)
            self.assertEqual(bodies, [body])
        headers, _ = run(b"application/json", [b"x" * 9000], [(b"content-encoding", b"br")])
        self.assertEqual(headers[b"content-encoding"], b"br")

    def test_stream_chunks_can_be_read_as_they_arrive(self):
        lines = [b'{"done":false}\n', b'{"done":true}\n', b""]
        headers, bodies = run(b"application/x-ndjson", lines)
        self.assertNotIn(b"content-length", headers)
        decoder = zlib.decompressobj(31)
        self.assertEqual([decoder.decompress(body) for body in bodies], lines)
        self.assertTrue(decoder.eof)


if __name__ == "__main__":
    unittest.main()
