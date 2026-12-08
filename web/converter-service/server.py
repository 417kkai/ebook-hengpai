"""HTTP adapter for trusted proxies to run local Calibre format conversions."""

from hmac import compare_digest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
from tempfile import TemporaryDirectory
from threading import BoundedSemaphore
from time import monotonic
from urllib.parse import parse_qs, urlsplit


ROUTE = "/api/format-convert"
MAX_UPLOAD_BYTES = 20 * 1024 * 1024
UPLOAD_TIMEOUT = 30
CONVERSION_TIMEOUT = 75
BUFFER_SIZE = 64 * 1024
REJECTION_DRAIN_TIMEOUT = 0.15
MIME_TYPES = {
    "epub": "application/epub+zip",
    "azw3": "application/vnd.amazon.ebook",
    "mobi": "application/x-mobipocket-ebook",
    "pdf": "application/pdf",
    "txt": "text/plain; charset=utf-8",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def convert(executable, source, output):
    environment = os.environ.copy()
    environment.pop("CONVERTER_TOKEN", None)
    for variable, directory in (
        ("CALIBRE_CONFIG_DIRECTORY", "config"),
        ("CALIBRE_CACHE_DIRECTORY", "cache"),
        ("CALIBRE_TEMP_DIR", "temp"),
    ):
        path = source.parent / directory
        path.mkdir()
        environment[variable] = str(path)

    arguments = [executable, str(source), str(output)]
    pdf_font = environment.get("CONVERTER_PDF_FONT")
    if output.suffix == ".pdf" and pdf_font:
        arguments.extend(["--pdf-serif-family", pdf_font, "--pdf-sans-family", pdf_font])
    with subprocess.Popen(
        arguments,
        cwd=source.parent,
        env=environment,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=os.name == "posix",
    ) as process:
        try:
            returncode = process.wait(CONVERSION_TIMEOUT)
        except subprocess.TimeoutExpired:
            if os.name == "posix":
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                process.kill()
            process.wait()
            raise
        if returncode or not output.is_file() or output.stat().st_size == 0:
            raise RequestError(422, "无法转换这份文件，请确认它可以正常打开且没有 DRM 保护。")


class ConverterHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        self.request.settimeout(UPLOAD_TIMEOUT)
        super().setup()

    def log_message(self, format, *args):
        # Avoid emitting request metadata or connection details to application logs.
        pass

    def send_error(self, code, message=None, explain=None):
        self.respond_json(code, {"error": message or "无法处理此请求。"})
        if self.command == "POST":
            # Unread request bytes can reset the connection before the client receives our error.
            # Send the response and FIN first, then discard a bounded amount of the pending upload.
            try:
                self.wfile.flush()
                self.connection.shutdown(socket.SHUT_WR)
                deadline = monotonic() + REJECTION_DRAIN_TIMEOUT
                remaining = BUFFER_SIZE
                while remaining:
                    data = self.read_before(deadline, self.rfile.read1, remaining)
                    if not data:
                        break
                    remaining -= len(data)
            except OSError:
                pass

    def respond(self, status, content_type, size):
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        if status == 429:
            self.send_header("Retry-After", "5")
        self.end_headers()

    def respond_json(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.respond(status, "application/json; charset=utf-8", len(data))
            if self.command != "HEAD":
                self.wfile.write(data)
        except (ConnectionError, TimeoutError):
            pass

    def authorize(self):
        token = self.headers.get("X-Converter-Token", "")
        if self.server.token and not compare_digest(token.encode(), self.server.token.encode()):
            self.send_error(401, "转换服务需要授权。")
            return False
        if urlsplit(self.path).path != ROUTE:
            self.send_error(404, "找不到转换接口。")
            return False
        return True

    def do_GET(self):
        if self.authorize():
            self.respond_json(200, {"available": True})

    def read_before(self, deadline, reader, size):
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError
        self.connection.settimeout(remaining)
        return reader(size)

    def copy_exact(self, output, count, deadline):
        while count:
            data = self.read_before(deadline, self.rfile.read1, min(count, BUFFER_SIZE))
            if not data:
                raise RequestError(400, "上传文件不完整。")
            output.write(data)
            count -= len(data)

    def upload(self, output):
        deadline = monotonic() + UPLOAD_TIMEOUT
        lengths = self.headers.get_all("Content-Length", [])
        encodings = self.headers.get_all("Transfer-Encoding", [])
        if encodings:
            if lengths or len(encodings) != 1 or encodings[0].lower().strip() != "chunked":
                raise RequestError(400, "无法读取上传的数据。")
            total = 0
            while True:
                line = self.read_before(deadline, self.rfile.readline, 128)
                size = line.removesuffix(b"\r\n").split(b";", 1)[0]
                if not line.endswith(b"\r\n") or not re.fullmatch(rb"[0-9a-fA-F]{1,16}", size):
                    raise RequestError(400, "上传文件不完整。")
                count = int(size, 16)
                if count == 0:
                    break
                total += count
                if total > MAX_UPLOAD_BYTES:
                    raise RequestError(413, "请选择 20 MB 以内的文件。")
                self.copy_exact(output, count, deadline)
                if self.read_before(deadline, self.rfile.read, 2) != b"\r\n":
                    raise RequestError(400, "上传文件不完整。")
        else:
            if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,20}", lengths[0]):
                raise RequestError(400, "无法确定上传文件的大小。")
            total = int(lengths[0])
            if total > MAX_UPLOAD_BYTES:
                raise RequestError(413, "请选择 20 MB 以内的文件。")
            self.copy_exact(output, total, deadline)
        if total == 0:
            raise RequestError(400, "请选择非空文件。")

    def do_POST(self):
        if not self.authorize():
            return
        query = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
        sources, targets = query.get("from", []), query.get("to", [])
        if (len(sources) != 1 or len(targets) != 1 or sources[0] not in MIME_TYPES
                or targets[0] not in MIME_TYPES or sources[0] == targets[0]):
            self.send_error(400, "请选择两种不同且受支持的文件格式。")
            return
        if not self.server.slots.acquire(blocking=False):
            self.send_error(429, "正在转换其他文件，请稍后重试。")
            return
        try:
            with TemporaryDirectory(prefix="ebook-conversion-") as directory:
                source = Path(directory) / f"source.{sources[0]}"
                output = Path(directory) / f"converted.{targets[0]}"
                with source.open("wb") as stream:
                    self.upload(stream)
                convert(self.server.executable, source, output)
                self.connection.settimeout(UPLOAD_TIMEOUT)
                with output.open("rb") as stream:
                    try:
                        self.respond(200, MIME_TYPES[targets[0]], os.fstat(stream.fileno()).st_size)
                        shutil.copyfileobj(stream, self.wfile, length=BUFFER_SIZE)
                    except (ConnectionError, TimeoutError):
                        pass
        except RequestError as error:
            self.send_error(error.status, str(error))
        except subprocess.TimeoutExpired:
            self.send_error(504, "转换时间过长，请缩小文件后重试。")
        except TimeoutError:
            self.send_error(408, "上传超时，请重试。")
        except ConnectionError:
            pass
        except OSError:
            self.send_error(503, "暂时无法处理文件，请稍后重试。")
        finally:
            self.server.slots.release()


class ConverterServer(ThreadingHTTPServer):
    def __init__(self, address, executable, token=""):
        self.executable = executable
        self.token = token
        self.slots = BoundedSemaphore(1)
        super().__init__(address, ConverterHandler)


def main():
    token = os.environ.get("CONVERTER_TOKEN", "")
    if os.environ.get("RENDER") and not token:
        raise SystemExit("CONVERTER_TOKEN is required on Render.")
    executable = shutil.which(os.environ.get("CALIBRE_EXECUTABLE", "ebook-convert"))
    if not executable:
        raise SystemExit("Install Calibre and put ebook-convert on PATH or set CALIBRE_EXECUTABLE.")
    bind = "0.0.0.0" if token else "127.0.0.1"
    port = int(os.environ.get("PORT", "8080"))
    with ConverterServer((bind, port), str(Path(executable).resolve()), token) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
