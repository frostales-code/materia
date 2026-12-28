"""Bounded evidence parsing, spreadsheet safety and single-source public fetching."""
import csv
import hashlib
import http.client
import io
import ipaddress
import socket
import ssl
from pathlib import Path
from urllib.parse import urljoin, urlsplit, urlunsplit

MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_FETCH_BYTES = 2 * 1024 * 1024
CSV_COLUMNS = ["material_name", "supplier_name", "source_id", "unit_price", "price_unit", "price_kind",
               "quoted_on", "valid_until", "region", "moq", "tax_mode", "tax_rate", "freight", "scope", "locator"]


def digest(data):
    return hashlib.sha256(data).hexdigest()


def csv_cell(value):
    """Neutralize spreadsheet formula prefixes, including prefixes after whitespace."""
    text = "" if value is None else str(value)
    if text.lstrip().startswith(("=", "+", "-", "@")) or text.startswith(("\t", "\r", "\n")):
        return "'" + text
    return text


def decode_csv(data):
    if not data:
        raise ValueError("CSV 文件为空。")
    if len(data) > MAX_FILE_BYTES:
        raise ValueError("CSV 文件超过 20 MB。")
    try:
        decoded = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ValueError("CSV 须为 UTF-8 编码。") from exc
    if "\x00" in decoded:
        raise ValueError("CSV 含无效二进制内容。")
    reader = csv.DictReader(io.StringIO(decoded), strict=True)
    try:
        headers = reader.fieldnames
        if not headers or len(set(headers)) != len(headers):
            raise ValueError("CSV 表头为空或含重复字段。")
        if not {"unit_price", "price_unit", "quoted_on"}.issubset(headers):
            raise ValueError("CSV 缺少 unit_price、price_unit 或 quoted_on。")
        rows = []
        for row in reader:
            if len(rows) >= 10000:
                raise ValueError("单次最多导入 10,000 行。")
            rows.append((reader.line_num, row))
        return decoded, rows
    except csv.Error as exc:
        raise ValueError(f"CSV 结构无效：{exc}") from exc


def extract_document(path, kind):
    suffix = path.suffix.lower()
    if suffix in {".txt", ".csv", ".md", ".json"}:
        try:
            text = path.read_text(encoding="utf-8-sig")
            return {"text": text[:500000], "extraction_status": "parsed",
                    "locator": "原文行号", "warnings": ["文本预览截断"] if len(text) > 500000 else []}
        except UnicodeDecodeError:
            return {"text": "", "extraction_status": "unreadable", "locator": "原文件", "warnings": ["文本不是 UTF-8；保留原件。"]}
    if suffix == ".pdf":
        try:
            import pdfplumber
            chunks = []
            with pdfplumber.open(path) as pdf:
                if len(pdf.pages) > 100:
                    return {"text": "", "extraction_status": "unsupported", "locator": "原文件",
                            "warnings": ["超过 100 页；保留原件，未提取。"]}
                for i, page in enumerate(pdf.pages, 1):
                    chunks.append(f"--- 第 {i} 页 ---\n{page.extract_text() or ''}")
            text = "\n".join(chunks)[:500000]
            has_content = any(chunk.split("\n", 1)[1].strip() for chunk in chunks)
            return {"text": text, "extraction_status": "parsed" if has_content else "needs_manual",
                    "locator": "PDF 页码", "warnings": [] if has_content else ["扫描件或无可提取文字，需人工定位。"]}
        except Exception as exc:
            return {"text": "", "extraction_status": "unreadable", "locator": "原文件", "warnings": [f"PDF 提取失败：{type(exc).__name__}"]}
    return {"text": "", "extraction_status": "stored_only", "locator": "原文件", "warnings": ["此格式只保存原件。"]}


def validate_public_url(url):
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError("仅支持公共 HTTP(S) 来源。")
        if parsed.username or parsed.password:
            raise ValueError("来源 URL 不允许凭据。")
        host = parsed.hostname.encode("idna").decode("ascii").lower().rstrip(".")
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if port not in {80, 443}:
            raise ValueError("仅允许 80/443 端口。")
        if host == "localhost" or host.endswith((".localhost", ".local", ".internal", ".test")):
            raise ValueError("不允许访问本地或内部域名。")
        resolved = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        addresses = sorted({item[4][0] for item in resolved})
        if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
            raise ValueError("来源解析到非公共地址，已阻止。")
        clean = urlunsplit((parsed.scheme, parsed.netloc, parsed.path or "/", parsed.query, ""))
        return clean, host, port, addresses[0]
    except (UnicodeError, socket.gaierror, OverflowError) as exc:
        raise ValueError("来源域名无法安全解析。") from exc


class PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, port, address):
        super().__init__(host, port, timeout=8, context=ssl.create_default_context())
        self.address = address

    def connect(self):
        sock = socket.create_connection((self.address, self.port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def fetch_public(url, save_body):
    """Every redirect is resolved and checked; connect to that exact approved IP.

    No cookies, auth, proxy environment, scripts, subresources, or automatic crawl.
    link_only/unknown performs HEAD and never downloads the response body.
    """
    current = url
    for hop in range(4):
        clean, host, port, address = validate_public_url(current)
        parsed = urlsplit(clean)
        if parsed.scheme == "https":
            conn = PinnedHTTPS(host, port, address)
        else:
            conn = http.client.HTTPConnection(address, port, timeout=8)
        try:
            target = parsed.path + ("?" + parsed.query if parsed.query else "")
            conn.request("GET" if save_body else "HEAD", target,
                         headers={"Host": parsed.netloc, "User-Agent": "MaterialResearchLocalAlpha/1.0",
                                  "Accept": "text/html,text/plain", "Accept-Encoding": "identity"})
            response = conn.getresponse()
            if response.status in {301, 302, 303, 307, 308}:
                location = response.getheader("Location")
                if not location or hop == 3:
                    raise ValueError("来源重定向为空或超过 3 次。")
                current = urljoin(clean, location)
                continue
            if not 200 <= response.status < 300:
                raise ValueError(f"来源返回 HTTP {response.status}。")
            content_type = (response.getheader("Content-Type") or "").split(";", 1)[0].lower()
            metadata = {"url": clean, "http_status": response.status, "content_type": content_type,
                        "etag": response.getheader("ETag"), "last_modified": response.getheader("Last-Modified")}
            if not save_body:
                return {**metadata, "body": None, "sha256": None, "mode": "link_only"}
            if content_type not in {"text/html", "text/plain", "application/xhtml+xml"}:
                raise ValueError("联网仅保存 HTML 或纯文本；其他文件请手动导入。")
            length = response.getheader("Content-Length")
            if length and int(length) > MAX_FETCH_BYTES:
                raise ValueError("来源内容超过 2 MB。")
            body = response.read(MAX_FETCH_BYTES + 1)
            if len(body) > MAX_FETCH_BYTES:
                raise ValueError("来源内容超过 2 MB。")
            return {**metadata, "body": body, "sha256": digest(body), "mode": "private_copy"}
        except (OSError, http.client.HTTPException) as exc:
            raise ValueError(f"来源读取失败：{type(exc).__name__}") from exc
        finally:
            conn.close()
    raise ValueError("来源重定向次数超限。")
