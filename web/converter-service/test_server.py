from contextlib import closing
from http.client import HTTPConnection
import json
import subprocess
import threading
from time import sleep
import unittest
from unittest.mock import patch

from server import ConverterServer, MAX_UPLOAD_BYTES


ROUTE = "/api/format-convert"
TOKEN = "test-only-secret"


class ConversionTest(unittest.TestCase):
    def setUp(self):
        self.server = ConverterServer(("127.0.0.1", 0), "ebook-convert", TOKEN)
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.shutdown)

    def request(self, method="POST", query="?from=txt&to=epub", body=None, headers=None, token=TOKEN):
        headers = dict(headers or {})
        if token:
            headers["X-Converter-Token"] = token
        with closing(HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)) as connection:
            connection.request(method, ROUTE + query, body=body, headers=headers)
            response = connection.getresponse()
            return response.status, response.getheader("Content-Type"), response.read()

    def test_health_requires_token(self):
        status, _, body = self.request("GET", "", token=None)
        self.assertEqual(status, 401)
        self.assertIn("error", json.loads(body))
        status, _, body = self.request("GET", "")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"available": True})

    def test_streams_upload_and_removes_workspace_after_download(self):
        workspaces = []

        def convert(executable, source, output):
            workspaces.append(source.parent)
            self.assertEqual(executable, "ebook-convert")
            self.assertEqual(source.name, "source.txt")
            self.assertEqual(output.name, "converted.epub")
            self.assertEqual(source.read_text(encoding="utf-8"), "原文\n")
            output.write_bytes(b"converted book")

        with patch("server.convert", convert):
            status, content_type, body = self.request(body=iter(["原".encode(), "文\n".encode()]))
        self.assertEqual((status, content_type, body), (200, "application/epub+zip", b"converted book"))
        self.assertTrue(self.server.slots.acquire(timeout=2))
        self.server.slots.release()
        self.assertFalse(workspaces[0].exists())

    def test_rejects_unknown_duplicate_and_identical_formats(self):
        for query in ("?from=exe&to=epub", "?from=pdf&to=pdf", "?from=txt&from=epub&to=pdf"):
            with self.subTest(query=query):
                status, _, body = self.request(query=query, body=b"sample")
                self.assertEqual(status, 400)
                self.assertIn("error", json.loads(body))

    def test_rejects_oversized_upload_from_length_or_chunk_header(self):
        with patch("server.convert") as convert:
            oversized = str(MAX_UPLOAD_BYTES + 1)
            status, _, body = self.request(headers={"Content-Length": oversized})
            self.assertEqual(status, 413)
            self.assertIn("error", json.loads(body))
            oversized_chunk = f"{MAX_UPLOAD_BYTES + 1:x}\r\n".encode()
            status, _, body = self.request(body=oversized_chunk, headers={"Transfer-Encoding": "chunked"})
            self.assertEqual(status, 413)
            self.assertIn("error", json.loads(body))
            convert.assert_not_called()

    def test_declines_second_conversion_without_starting_converter(self):
        def upload_in_chunks():
            yield b"first part"
            sleep(0.05)
            yield b"second part"

        self.server.slots.acquire()
        self.addCleanup(self.server.slots.release)
        with patch("server.convert") as convert:
            status, _, body = self.request(body=upload_in_chunks())
            self.assertEqual(status, 429)
            self.assertIn("error", json.loads(body))
            convert.assert_not_called()

    def test_timeout_cleans_up_and_returns_json(self):
        workspaces = []

        def convert(executable, source, output):
            workspaces.append(source.parent)
            raise subprocess.TimeoutExpired(executable, 1)

        with patch("server.convert", convert):
            status, _, body = self.request(body=b"sample")
        self.assertEqual(status, 504)
        self.assertIn("error", json.loads(body))
        self.assertFalse(workspaces[0].exists())


if __name__ == "__main__":
    unittest.main()
