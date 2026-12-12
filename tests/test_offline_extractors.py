"""解析器请求通道与上游错误分类。"""

import base64
import io
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from tgdrive.offline.extract_worker import extraction_failure, fetch


class ExtractorTests(unittest.TestCase):
    def test_byte_headers_survive_the_json_transport(self):
        output = io.BytesIO()
        reply = {'status': 200, 'body': base64.b64encode(b'reply').decode()}
        stdin = SimpleNamespace(buffer=io.BytesIO(json.dumps(reply).encode() + b'\n'))
        with patch('tgdrive.offline.extract_worker._output', output), \
                patch('tgdrive.offline.extract_worker.sys.stdin', stdin):
            result, body = fetch('https://x.com/i/api/graphql/test/TweetDetail', 'GET',
                {b'x-client-transaction-id': b'YWJjZA==', 'X-Latin1': b'caf\xe9',
                 'Cookie': 'auth_token=test-only'}, b'request')
        sent = json.loads(output.getvalue())['fetch']
        self.assertEqual(dict(sent['headers']), {
            'x-client-transaction-id': 'YWJjZA==', 'X-Latin1': 'caf\xe9',
            'Cookie': 'auth_token=test-only'})
        self.assertEqual(base64.b64decode(sent['body']), b'request')
        self.assertEqual((result, body), (reply, b'reply'))

    def test_errors_are_classified_without_exposing_details(self):
        for message, expected in (("'Unavailable'", "unavailable"), ("NSFW Tweet", "login"),
            ("Protected Tweet", "login"), ("Could not authenticate you", "cookie"),
            ("429 Too Many Requests", "rate_limit"), ("403 Forbidden", "forbidden"),
            ("Sign in to confirm you're not a bot", "bot"),
            ("Signature extraction failed", "js")):
            with self.subTest(message=message):
                error = ValueError(message + ' secret=private https://signed.example/?token=private')
                result = extraction_failure(error)
                self.assertEqual(result['error'], expected)
                self.assertNotIn('private', str(result))
                self.assertNotIn('signed.example', str(result))
        auth = type('AuthRequired', (Exception,), {})('account credentials required')
        self.assertEqual(extraction_failure(auth)['error'], 'login')
        outer = RuntimeError('wrapped extraction failure')
        outer.__cause__ = ValueError('Invalid or expired token')
        self.assertEqual(extraction_failure(outer)['error'], 'cookie')

if __name__ == '__main__':
    unittest.main()
