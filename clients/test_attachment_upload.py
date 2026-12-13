import io
import json
from pathlib import Path
import tempfile
import unittest
from urllib.error import HTTPError

from attachment_upload import send_pdf

class TestUpload(unittest.TestCase):
    def test_bytes_only_and_disable_is_skip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            file = root / "sample.pdf"
            content = b"%PDF-1.4\nsynthetic\n"
            file.write_bytes(content)
            def disabled(req, timeout):
                self.assertEqual(req.data, content)
                self.assertEqual(req.host, "dorm.example.test")
                raise HTTPError(req.full_url, 503, "", {}, io.BytesIO(b'{"error":{"code":"attachments_disabled"}}'))
            result = send_pdf(file, root, "https://dorm.example.test", "token", "chat", "message", "project", "task", 1797000000, transport=disabled)
            self.assertEqual(result, {"status":"disabled"})
            self.assertEqual(file.read_bytes(), content)

    def test_outside_root_is_not_read_or_uploaded(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sibling = root / "another.pdf"
            sibling.write_bytes(b"%PDF-")
            allowed = root / "allowed"
            allowed.mkdir()
            with self.assertRaises(ValueError):
                send_pdf(sibling, allowed, "https://dorm.example.test", "token", "chat", "message", "project", "task", 1797000000)

class TestWindowsTransport(unittest.TestCase):
    def test_passes_binary_as_stdin_and_secret_never_on_command_line(self):
        from unittest.mock import patch
        from types import SimpleNamespace
        from urllib.request import Request
        from attachment_upload import windows_curl_transport
        secret = "x" * 43
        request = Request("https://dorm.example.test/v1/attachments", data=b"%PDF-test",
                          headers={"Authorization":"Bearer "+secret,"X-Attachment-Chat":"synthetic"},method="POST")
        def launch(args, **kw):
            self.assertIn("--noproxy", args)
            self.assertIn("--expand-header", args)
            self.assertNotIn(secret, repr(args))
            self.assertEqual(kw["env"]["WECHAT_ATTACHMENT_CURL_BEARER"], secret)
            self.assertEqual(kw["input"], b"%PDF-test")
            self.assertNotIn("--location", args)
            return SimpleNamespace(returncode=0,stdout=b'{"id":"p0"}\n201')
        with patch("attachment_upload.subprocess.run",side_effect=launch):
            with windows_curl_transport(request, 2) as resp:
                self.assertEqual(resp.status,201)
                self.assertEqual(json.loads(resp.read())["id"],"p0")

if __name__ == "__main__":
    unittest.main()
