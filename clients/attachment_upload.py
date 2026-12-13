"""Opt-in Windows transport; caller supplies a matched task and an already-downloaded approved file."""
import hashlib
import io
import os
import subprocess
import json
import re
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

MAX = 5 * 1024 * 1024
TOKEN = re.compile(r"^[A-Za-z0-9_@.:-]{1,128}$")

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

class CurlResponse(io.BytesIO):
    def __init__(self, data, status):
        super().__init__(data)
        self.status = status

def windows_curl_transport(req, timeout):
    """Use Windows' native curl, without HTTP proxy inheritance or redirects."""
    headers = dict(req.header_items())
    bearer = headers.pop("Authorization", "")
    if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{32,4096}", bearer):
        raise ValueError("invalid_attachment_credential")
    root = os.environ.get("SystemRoot", r"C:\Windows")
    curl = str(Path(root) / "System32" / "curl.exe")
    variable = "WECHAT_ATTACHMENT_CURL_BEARER"
    env = {**os.environ, variable: bearer[7:]}
    args = [curl, "--disable", "--noproxy", "*", "--proto", "=https", "--silent", "--show-error",
            "--variable", "%" + variable, "--expand-header", "Authorization: Bearer {{" + variable + "}}",
            "--connect-timeout", str(min(10, timeout)), "--max-time", str(timeout),
            "--max-filesize", "4096", "--write-out", "\n%{http_code}", "--request", "POST",
            "--data-binary", "@-"]
    for name, value in headers.items():
        args.extend(("--header", name + ": " + value))
    try:
        completed = subprocess.run([*args, "--", req.full_url], input=req.data, env=env,
                                   capture_output=True, timeout=timeout + 2)
    except subprocess.TimeoutExpired:
        raise TimeoutError("attachment_transport_timeout") from None
    if completed.returncode != 0:
        raise OSError("attachment_curl_failed")
    payload, status = completed.stdout.rsplit(b"\n", 1)
    status = int(status)
    if status < 200 or status >= 300:
        raise HTTPError(req.full_url, status, "attachment_http_error", {}, io.BytesIO(payload))
    return CurlResponse(payload, status)

def send_pdf(path, allowed_root, origin, token, chat, message, project, task, message_at, *, transport=None):
    host = urlsplit(origin)
    if (host.scheme != "https" or not host.hostname or host.username or host.password
            or host.path not in ("", "/") or host.query or host.fragment):
        raise ValueError("invalid_attachment_origin")
    vals = {"chat":chat,"message":message,"project":project,"task":task,"message-at":str(message_at)}
    if not all(isinstance(v, str) and TOKEN.fullmatch(v) for v in vals.values()):
        raise ValueError("invalid_attachment_metadata")
    root = Path(allowed_root).resolve(strict=True)
    candidate = Path(path).resolve(strict=True)
    if root not in candidate.parents or candidate.suffix.lower() != ".pdf" or not candidate.is_file():
        raise ValueError("attachment_file_not_approved")
    before = candidate.stat()
    if not 5 <= before.st_size <= MAX:
        raise ValueError("attachment_size_invalid")
    with candidate.open("rb") as source:
        data = source.read(MAX + 1)
    after = candidate.stat()
    if (before.st_mtime_ns, before.st_size, before.st_ino) != (after.st_mtime_ns, after.st_size, after.st_ino) or len(data) != before.st_size:
        return {"status":"retry", "reason":"attachment_file_still_changing"}
    if not data.startswith(b"%PDF-"):
        raise ValueError("attachment_not_pdf")
    vals["sha256"] = hashlib.sha256(data).hexdigest()
    headers = {"Authorization":"Bearer "+token, "Content-Type":"application/pdf",
               **{"X-Attachment-"+k:v for k,v in vals.items()}}
    req = Request(origin.rstrip("/")+"/v1/attachments", data, headers, method="POST")
    transport = transport or (windows_curl_transport if os.name == "nt" else build_opener(ProxyHandler({}), NoRedirect()).open)
    try:
        with transport(req, timeout=25) as response:
            payload = json.loads(response.read(4097))
            if response.status not in (200, 201) or not isinstance(payload.get("id"), str):
                return {"status":"retry", "reason":"unexpected_response"}
            return {"status":"accepted", "id":payload["id"], "state":payload.get("status")}
    except HTTPError as err:
        with err:
            try:
                reason = json.loads(err.read(4097)).get("error", {}).get("code")
            except (TypeError, ValueError, AttributeError):
                reason = None
        if err.code == 503 and reason == "attachments_disabled":
            return {"status":"disabled"}
        if err.code == 409 and reason == "attachment_target_conflict":
            return {"status":"needs_confirm", "reason":reason}
        if err.code >= 500 or err.code in (408, 425, 429) or (err.code == 409 and reason == "attachment_upload_in_progress"):
            return {"status":"retry", "reason":reason or "upstream_unavailable"}
        return {"status":"rejected","reason":reason or "attachment_request_rejected"}
    except (OSError, ValueError, AttributeError):
        return {"status":"retry","reason":"attachment_transport_unavailable"}
