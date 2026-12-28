"""Multi-source verified manufacturer search & card enrichment (OpenAI web_search / Gemini Grounding + URL verifier + disk cache)."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, wait
from copy import deepcopy
from datetime import date
from decimal import Decimal, InvalidOperation
import hashlib
import html as html_lib
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
from threading import Lock
import time
from typing import Any
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
from uuid import uuid4

import httpx

from .price_ledger import brand_slug, convert_quote_to_m2, record_price_evidence
from .manufacturer_registry import (
    Manufacturer,
    aggregator_label_for,
    build_field_queries,
    is_official_domain,
    lookup_brand_by_name,
    parse_brief,
    source_registry_stats,
)

PENDING = "待补充"
CACHE_VERSION = 2  # Bumped to v2: verified URLs, explicit fire citations, price ranges, colorways, PDF brochures
DEFAULT_CACHE_TTL = 7 * 24 * 3600  # 7 days (default compatibility window)
SPEC_CACHE_TTL = 30 * 24 * 3600  # 30 days for content-hashed technical datasheets
PRICE_CACHE_TTL = 24 * 3600  # 24 hours for retail/market price snapshots
DEFAULT_TIMEOUT = 35.0
URL_PROBE_TIMEOUT = 4.5
MAX_PDF_BYTES = 8 * 1024 * 1024
MAX_HTML_BYTES = 2 * 1024 * 1024
MAX_SNIPPET_CHARS = 14000
SURFACE_ZH = {"floor": "地面", "wall": "墙面", "ceiling": "吊顶"}
FIELDS = (
    "color", "domain", "spec", "thickness", "packSizeM2", "coverage",
    "fireRating", "slipGrade", "nrc", "unitPrice", "sourceUrl",
)

_CACHE_LOCK = Lock()
_NEUTRAL_SWATCHES = ("#B8B4AC", "#9E9B94", "#7F8388", "#C8C3B8", "#6C7177", "#D4D0C7")
_VALID_GRAINS = ("matte", "speckle", "ribbed", "gloss", "wood")
_TRACKING_PARAMS = {"utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "ref", "fbclid", "gclid"}
_SOFT_404_RE = re.compile(
    r"(?:404\s*not\s*found|page\s*not\s*found|页面不存在|找不到页面|您访问的页面不存在|很抱歉.*不存在)",
    re.I,
)
_CAPTCHA_OR_WALL_RE = re.compile(
    r"(?:请完成安全验证|滑动拼图|人机验证|verify\s+you\s+are\s+human|attention\s+required!\s*\|\s*cloudflare|just\s+a\s+moment\.\.\.|请先登录|请登录|扫码登录|用户登录|会员登录|账号登录|登录账号|立即登录|访问受限|权限不足)",
    re.I,
)
_LOGIN_TITLE_RE = re.compile(
    r"(?:\b(?:sign[\s-]*in|log[\s-]*in|login|signin|sign[\s-]*up|register|authenticate|authorization|access\s+denied|forbidden|unauthorized|security\s+check|bot\s+verification)\b|登录|註冊|注册|身份验证|安全验证)",
    re.I,
)
_PASSWORD_INPUT_RE = re.compile(
    r"<input\b[^>]*\btype\s*=\s*(?:[\"']?password[\"']?)(?=[\s/>])",
    re.I,
)
_LOGIN_FORM_ACTION_RE = re.compile(
    r"<form\b[^>]*\baction\s*=\s*[\"'][^\"']*(?:login|signin|sign-in|auth|passport|session)[^\"']*[\"']",
    re.I,
)
_META_REFRESH_LOGIN_RE = re.compile(
    r"<meta\b[^>]*http-equiv\s*=\s*[\"']?refresh[\"']?[^>]*content\s*=\s*[\"'][^\"']*(?:login|signin|sign-in|passport|auth)[^\"']*[\"']",
    re.I,
)
_CONTENT_RANGE_RE = re.compile(r"^bytes\s+0-(\d+)/(\d+|\*)$", re.I)
_HTML_SCRIPT_STYLE_RE = re.compile(r"<(?:script|style|noscript)\b[^>]*>[\s\S]*?</(?:script|style|noscript)>", re.I)
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def _evidence(state: str, basis: str) -> dict[str, str]:
    return {"state": state, "basis": basis}


def live_providers_available() -> list[str]:
    """Return configured zero-extra-fee search providers (existing OpenAI / Gemini keys only; paid third-party APIs removed).
    Set AURORA_STRICT_FREE=1 to strictly disable even local OpenAI/Gemini LLM API calls."""
    if os.getenv("AURORA_STRICT_FREE") == "1":
        return []
    providers: list[str] = []
    if os.getenv("OPENAI_API_KEY"):
        providers.append("openai")
    if os.getenv("GEMINI_API_KEY"):
        providers.append("gemini")
    return providers


def provider_status() -> dict[str, Any]:
    """Report active free zero-key sources & existing LLM search readiness without ever leaking credentials."""
    providers = live_providers_available()
    strict_free = os.getenv("AURORA_STRICT_FREE") == "1"
    return {
        "freeZeroKeyMode": len(providers) == 0,
        "zeroCostLibraryReady": True,
        "strictFreeEnv": strict_free,
        "paidThirdPartyRemoved": ["serper", "baidu_search", "baidu_ocr"],
        "freeSources": [
            "4-node EN 15804 Open EPD (ÖKOBAUDAT / Environdec / IBU / EPD Norway)",
            "4-brand CN Official Direct (科定 / 简一 / 立邦 / 可耐福阿姆斯壮中国)",
            "Guangzhou Municipal Pre-Tax Info Prices PDF",
            "ambientCG CC0 1.0 PBR Textures",
        ],
        "searchProviders": providers,
        "openaiSearch": "openai" in providers,
        "geminiSearch": "gemini" in providers,
        "sourceRegistry": source_registry_stats(),
    }


def normalize_price_quote(
    *,
    price_kind: str,
    amount: float | None = None,
    price_low: float | None = None,
    price_high: float | None = None,
    price_unit: str = "m2",
    currency: str = "CNY",
    region: str = "",
    quoted_on: str = "",
    valid_until: str | None = None,
    tax_mode: str = "unknown",
    freight_included: bool | None = None,
    min_order_qty: str | None = None,
    source_label: str = "",
    source_url: str | None = None,
    note: str = "",
) -> dict[str, Any]:
    """Canonical multi-record price ledger entry separating quote type, unit, tax/freight scope, and comparability."""
    valid_kinds = (
        "project_quote",
        "vendor_quote",
        "manufacturer_list",
        "gov_info",
        "bid_line",
        "retail_snapshot",
        "wholesale_reference",
        "public_reference",
        "reference_range",
    )
    kind = price_kind if price_kind in valid_kinds else "vendor_quote"
    cur = (currency or "CNY").strip().upper()[:8] or "CNY"
    unit = (price_unit or "m2").strip().lower()[:16] or "m2"
    t_mode = tax_mode if tax_mode in ("included", "excluded", "unknown") else "unknown"
    if valid_until is None or (isinstance(valid_until, str) and not valid_until.strip()):
        v_until = None
    elif isinstance(valid_until, str):
        v_until = valid_until.strip()[:20]
    else:
        v_until = str(valid_until)[:20]
    moq_clean = min_order_qty.strip()[:40] if isinstance(min_order_qty, str) and min_order_qty.strip() else None
    clean_src = _clean_url(source_url)
    if quoted_on is None or (isinstance(quoted_on, str) and not quoted_on.strip()):
        quoted_explicit = False
        q_date = date.today().isoformat()
    elif isinstance(quoted_on, str):
        quoted_explicit = True
        q_date = quoted_on.strip()[:20]
    else:
        quoted_explicit = True
        q_date = str(quoted_on)[:20]
    comparable_m2 = bool(cur == "CNY" and unit == "m2" and amount is not None and amount > 0)
    seed = f"{kind}|{cur}|{unit}|{amount}|{price_low}|{price_high}|{region}|{q_date}|{v_until or ''}|{t_mode}|{moq_clean or ''}|{source_label}|{clean_src or ''}"
    qid = "pq-" + hashlib.sha1(seed.encode("utf-8")).hexdigest()[:10]
    return {
        "id": qid,
        "priceKind": kind,
        "amount": amount,
        "priceLow": price_low,
        "priceHigh": price_high,
        "priceUnit": unit,
        "currency": cur,
        "region": region.strip()[:40],
        "quotedOn": q_date,
        "quotedOnExplicit": quoted_explicit,
        "validUntil": v_until,
        "taxMode": t_mode,
        "freightIncluded": freight_included,
        "minOrderQty": moq_clean,
        "sourceLabel": source_label.strip()[:120],
        "sourceUrl": clean_src,
        "comparableM2": comparable_m2,
        "note": note.strip()[:200],
    }


def _clean_url(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned or len(cleaned) > 2000 or any(ord(ch) < 32 for ch in cleaned):
        return None
    parts = urlsplit(cleaned)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    host = parts.hostname.casefold()
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local"):
        return None
    try:
        ip = ipaddress.ip_address(host)
        if not ip.is_global:
            return None
    except ValueError:
        pass
    # Strip tracking query params (e.g. ?utm_source=openai)
    kept_q = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k.lower() not in _TRACKING_PARAMS]
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(kept_q), ""))


_FAKE_IP_NET = ipaddress.ip_network("198.18.0.0/15")


def _is_public_host(host: str) -> bool:
    """Reject loopback, link-local, RFC1918 private, or DNS-resolved internal IP targets (SSRF guard; tolerates local TUN Fake-IP DNS)."""
    h = (host or "").strip().casefold()
    if not h or h in ("localhost", "localhost.localdomain") or h.endswith(".local") or h.endswith(".internal"):
        return False
    try:
        ip = ipaddress.ip_address(h)
        # Literal IPs must always be strictly global (blocks literal 127.0.0.1, 10.x, 169.254.x, 198.18.x)
        return ip.is_global
    except ValueError:
        pass
    if os.getenv("AURORA_SKIP_URL_VERIFY") == "1":
        return True
    try:
        infos = socket.getaddrinfo(h, None, type=socket.SOCK_STREAM)
    except OSError:
        return False
    if not infos:
        return False
    for info in infos:
        addr = info[4][0]
        try:
            ip = ipaddress.ip_address(addr)
            if ip.is_global:
                continue
            # Local TUN/Clash Fake-IP DNS assigns 198.18.0.0/15 to public domains; still strictly block loopback/LAN/metadata!
            if isinstance(ip, ipaddress.IPv4Address) and ip in _FAKE_IP_NET:
                continue
            return False
        except ValueError:
            return False
    return True


_deadline_workers = ThreadPoolExecutor(max_workers=16, thread_name_prefix="manufacturer-step")


def bounded_call(deadline, fn, *args, **kwargs):
    # Socket timeouts apply per read. Bound the caller even during DNS, slow streams or PDF parsing.
    if deadline is None:
        return fn(*args, **kwargs)
    step_timeout(float("inf"), deadline)
    future = _deadline_workers.submit(fn, *args, **kwargs)
    try:
        return future.result(timeout=max(0, deadline - time.monotonic()))
    finally:
        future.cancel()


def step_timeout(seconds: float, deadline_monotonic: float | None) -> float:
    if deadline_monotonic is None:
        return seconds
    remaining = deadline_monotonic - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("deadline_exceeded")
    return min(seconds, remaining)


def deadline_options(deadline):
    # Omit the optional argument for legacy search and extraction adapters.
    return {} if deadline is None else {"deadline_monotonic": deadline}


def provider_reason(exc):
    if isinstance(exc, (httpx.TimeoutException, TimeoutError)):
        return "deadline_exceeded"
    if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 429:
        return "rate_limited"
    return "provider_error"


def _probe_url(url: str, deadline_monotonic: float | None = None) -> dict[str, Any]:
    """Stream-bounded, SSRF-safe URL verifier checking every redirect hop, PDF magic bytes, and soft-404/login walls."""
    if os.getenv("AURORA_SKIP_URL_VERIFY") == "1":
        return {"ok": True, "status": 200, "finalUrl": url, "isPdf": url.lower().endswith(".pdf")}
    current = _clean_url(url)
    if not current:
        return {"ok": False, "status": 0, "finalUrl": url, "isPdf": False, "blockedReason": "invalid_url"}
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/pdf,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Range": "bytes=0-8191",
    }
    try:
        with httpx.Client(follow_redirects=False, timeout=step_timeout(URL_PROBE_TIMEOUT, deadline_monotonic), headers=headers) as cli:
            for _ in range(5):
                parts = urlsplit(current)
                if not _is_public_host(parts.hostname or ""):
                    return {"ok": False, "status": 403, "finalUrl": current, "isPdf": False, "blockedReason": "private_host"}
                options = {} if deadline_monotonic is None else {"timeout": step_timeout(URL_PROBE_TIMEOUT, deadline_monotonic)}
                with cli.stream("GET", current, **options) as res:
                    if res.status_code in (301, 302, 303, 307, 308):
                        loc = res.headers.get("location")
                        if not loc:
                            return {"ok": False, "status": res.status_code, "finalUrl": current, "isPdf": False}
                        nxt = _clean_url(urljoin(current, loc))
                        if not nxt:
                            return {"ok": False, "status": 403, "finalUrl": current, "isPdf": False, "blockedReason": "unsafe_redirect"}
                        current = nxt
                        continue
                    ct = (res.headers.get("content-type") or "").lower()
                    final_parts = urlsplit(current)
                    if re.search(r"/(?:login|signin|sign-in|register|passport)(?:[/?#]|$)", final_parts.path, re.I) or "passport." in (final_parts.hostname or "").casefold():
                        return {"ok": False, "status": 401, "finalUrl": current, "isPdf": False, "blockedReason": "login_wall"}
                    if res.status_code == 204:
                        return {"ok": False, "status": 204, "finalUrl": current, "isPdf": False, "blockedReason": "no_content"}
                    range_expected_len: int | None = None
                    if res.status_code == 206:
                        cr = (res.headers.get("content-range") or "").strip()
                        m_cr = _CONTENT_RANGE_RE.match(cr)
                        if not m_cr:
                            return {"ok": False, "status": 206, "finalUrl": current, "isPdf": False, "blockedReason": "invalid_partial_content"}
                        end_byte = int(m_cr.group(1))
                        total_raw = m_cr.group(2)
                        if total_raw != "*" and int(total_raw) <= 0:
                            return {"ok": False, "status": 206, "finalUrl": current, "isPdf": False, "blockedReason": "empty_content"}
                        range_expected_len = min(end_byte + 1, 8192)
                    elif res.status_code != 200:
                        return {"ok": False, "status": res.status_code, "finalUrl": current, "isPdf": False, "blockedReason": "non_200_status"}
                    chunks: list[bytes] = []
                    got = 0
                    for chunk in res.iter_bytes(4096):
                        if deadline_monotonic is not None:
                            step_timeout(URL_PROBE_TIMEOUT, deadline_monotonic)
                        if not chunk:
                            continue
                        take = min(len(chunk), 8192 - got)
                        chunks.append(chunk[:take])
                        got += take
                        if got >= 8192:
                            break
                    sample = b"".join(chunks)
                    if not sample or not sample.strip():
                        return {"ok": False, "status": res.status_code, "finalUrl": current, "isPdf": False, "blockedReason": "empty_body"}
                    if range_expected_len is not None and len(sample) < range_expected_len:
                        return {"ok": False, "status": 206, "finalUrl": current, "isPdf": False, "blockedReason": "truncated_partial_content"}
                    url_looks_pdf = current.lower().split("?")[0].endswith(".pdf")
                    is_pdf = ("application/pdf" in ct) or url_looks_pdf
                    if url_looks_pdf and "text/html" in ct:
                        return {"ok": False, "status": res.status_code, "finalUrl": current, "isPdf": False, "blockedReason": "html_not_pdf"}
                    if is_pdf:
                        if not sample.lstrip().startswith(b"%PDF"):
                            return {"ok": False, "status": res.status_code, "finalUrl": current, "isPdf": False, "blockedReason": "invalid_pdf_header"}
                    elif "html" in ct or not ct:
                        sample_txt = sample.decode("utf-8", errors="ignore")
                        if _META_REFRESH_LOGIN_RE.search(sample_txt):
                            return {"ok": False, "status": 401, "finalUrl": current, "isPdf": False, "blockedReason": "login_wall"}
                        title_hit = re.search(r"<title[^>]*>([\s\S]*?)</title>", sample_txt, re.I)
                        title_txt = title_hit.group(1) if title_hit else sample_txt[:400]
                        if _SOFT_404_RE.search(title_txt):
                            return {"ok": False, "status": 404, "finalUrl": current, "isPdf": False, "blockedReason": "soft_404"}
                        if _CAPTCHA_OR_WALL_RE.search(title_txt) or (title_hit and _LOGIN_TITLE_RE.search(title_hit.group(1))):
                            return {"ok": False, "status": 403, "finalUrl": current, "isPdf": False, "blockedReason": "captcha_or_login"}
                        visible_txt = re.sub(
                            r"\s+",
                            " ",
                            _HTML_TAG_RE.sub(" ", _HTML_SCRIPT_STYLE_RE.sub(" ", sample_txt)),
                        ).strip()
                        has_pwd_input = bool(_PASSWORD_INPUT_RE.search(sample_txt))
                        has_login_form = bool(_LOGIN_FORM_ACTION_RE.search(sample_txt))
                        if has_pwd_input and (len(visible_txt) < 1200 or has_login_form or _CAPTCHA_OR_WALL_RE.search(visible_txt)):
                            return {"ok": False, "status": 401, "finalUrl": current, "isPdf": False, "blockedReason": "login_form"}
                        if has_login_form and len(visible_txt) < 600:
                            return {"ok": False, "status": 401, "finalUrl": current, "isPdf": False, "blockedReason": "login_form"}
                        if _CAPTCHA_OR_WALL_RE.search(visible_txt) and len(visible_txt) < 600:
                            return {"ok": False, "status": 403, "finalUrl": current, "isPdf": False, "blockedReason": "captcha_or_login"}
                        has_meta_desc = bool(
                            re.search(r"<meta\b[^>]*name\s*=\s*[\"']?description[\"']?[^>]*content\s*=\s*[\"'][^\"']{8,}", sample_txt, re.I)
                        )
                        if len(visible_txt) < 10 and not has_meta_desc:
                            return {"ok": False, "status": res.status_code, "finalUrl": current, "isPdf": False, "blockedReason": "empty_html_content"}
                    return {
                        "ok": True,
                        "status": res.status_code,
                        "finalUrl": current,
                        "isPdf": is_pdf,
                        "contentType": ct,
                        "partialRange": res.status_code == 206,
                    }
            return {"ok": False, "status": 310, "finalUrl": current, "isPdf": False, "blockedReason": "too_many_redirects"}
    except (httpx.HTTPError, ValueError):
        return {"ok": False, "status": 0, "finalUrl": current, "isPdf": False}


def verify_urls(urls: list[str], deadline_monotonic: float | None = None) -> dict[str, dict[str, Any]]:
    """Verify a batch of candidate URLs concurrently so broken 404s never reach the user."""
    unique = list(dict.fromkeys(u for u in urls if u))
    if not unique:
        return {}
    if os.getenv("AURORA_SKIP_URL_VERIFY") == "1":
        return {u: {"ok": True, "status": 200, "finalUrl": u, "isPdf": u.lower().endswith(".pdf")} for u in unique}
    results: dict[str, dict[str, Any]] = {}
    if deadline_monotonic is not None:
        pool = ThreadPoolExecutor(max_workers=min(8, len(unique)))
        try:
            probes = {pool.submit(_probe_url, url, deadline_monotonic): url for url in unique}
            done, _ = wait(probes, timeout=max(0, deadline_monotonic - time.monotonic()))
            return {probes[f]: f.result() for f in done if f.exception() is None}
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
    with ThreadPoolExecutor(max_workers=min(8, len(unique))) as pool:
        for url, info in zip(unique, pool.map(_probe_url, unique)):
            results[url] = info
    return results


def _cache_key(brief: str, surface: str, brand: Manufacturer | None, residual: str) -> str:
    norm_residual = re.sub(r"\s+", " ", residual.casefold()).strip()
    identity = f"brand:{brand.id}" if brand else f"raw:{re.sub(r'\s+', ' ', brief.casefold()).strip()}"
    payload = f"v{CACHE_VERSION}|{surface}|{identity}|{norm_residual}"
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
    prefix = re.sub(r"[^a-z0-9-]+", "", (brand.id if brand else "query"))[:20] or "query"
    return f"{surface}-{prefix}-{digest}"


def _read_cache_entry(cache_dir: Path, key: str, ttl: int = DEFAULT_CACHE_TTL) -> dict | None:
    path = cache_dir / f"{key}.json"
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != CACHE_VERSION:
        return None
    created = data.get("created_at", 0)
    if not isinstance(created, (int, float)) or time.time() - created > ttl:
        return None
    items = data.get("items")
    if not isinstance(items, list) or not items:
        return None
    return data


def _write_cache_entry(cache_dir: Path, key: str, entry: dict) -> None:
    cache_dir.mkdir(parents=True, exist_ok=True)
    dest = cache_dir / f"{key}.json"
    content = json.dumps(entry, ensure_ascii=False)
    staging = cache_dir / f"{uuid4().hex}.tmp"
    with _CACHE_LOCK:
        try:
            staging.write_text(content, encoding="utf-8")
            staging.replace(dest)
        finally:
            staging.unlink(missing_ok=True)


def cached_cards_for_surface(cache_dir: Path, surface: str, ttl: int = DEFAULT_CACHE_TTL) -> list[dict]:
    """Load all fresh v2 persisted web-manufacturer cards for a surface so L1 search hits them at ~0ms."""
    if not cache_dir.is_dir():
        return []
    now_ts = time.time()
    seen: dict[str, dict] = {}
    prefix = f"{surface}-"
    for path in sorted(cache_dir.glob(f"{prefix}*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or data.get("version") != CACHE_VERSION:
            continue
        created = data.get("created_at", 0)
        if not isinstance(created, (int, float)) or now_ts - created > ttl:
            continue
        for item in data.get("items", []):
            if isinstance(item, dict) and item.get("id") and item.get("domain") == surface:
                seen.setdefault(item["id"], item)
    return list(seen.values())


def _extract_json_array(text: str) -> list[dict]:
    if not text:
        return []
    cleaned = text.strip()
    candidates = [cleaned]
    for block in re.findall(r"```(?:json)?\s*([\s\S]*?)```", cleaned, re.I):
        candidates.insert(0, block.strip())
    start = cleaned.find("[")
    end = cleaned.rfind("]")
    if start != -1 and end > start:
        candidates.append(cleaned[start:end + 1])
    for snippet in candidates:
        fixed = re.sub(r",\s*([}\]])", r"\1", snippet)
        try:
            parsed = json.loads(fixed)
        except ValueError:
            continue
        if isinstance(parsed, list):
            return [row for row in parsed if isinstance(row, dict)]
        if isinstance(parsed, dict) and isinstance(parsed.get("items"), list):
            return [row for row in parsed["items"] if isinstance(row, dict)]
    # Fallback: salvage complete JSON objects if the trailing end of the array was truncated
    decoder = json.JSONDecoder()
    salvaged: list[dict] = []
    pos = cleaned.find("{")
    while pos != -1 and pos < len(cleaned):
        try:
            obj, next_pos = decoder.raw_decode(cleaned, pos)
            if isinstance(obj, dict) and obj.get("name"):
                salvaged.append(obj)
            pos = cleaned.find("{", next_pos)
        except ValueError:
            pos = cleaned.find("{", pos + 1)
    return salvaged


def _extract_json_object(text: str) -> dict | None:
    if not text:
        return None
    cleaned = text.strip()
    candidates = [cleaned]
    for block in re.findall(r"```(?:json)?\s*([\s\S]*?)```", cleaned, re.I):
        candidates.insert(0, block.strip())
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        candidates.append(cleaned[start:end + 1])
    for snippet in candidates:
        try:
            parsed = json.loads(snippet)
        except ValueError:
            continue
        if isinstance(parsed, dict):
            return parsed
    return None


def _clean_text(value: Any, max_len: int = 200) -> str:
    if not isinstance(value, str):
        return ""
    s = re.sub(r"\s+", " ", value).strip()
    if s.casefold() in ("null", "none", "n/a", "na", "unknown", "未公开", "未知", "待补充", "无", "-", "待核"):
        return ""
    return s[:max_len]


def _parse_positive_float(value: Any, *, max_val: float) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    raw = str(value).strip()
    hit = re.search(r"(\d+(?:\.\d+)?)", raw)
    if not hit:
        return None
    try:
        dec = Decimal(hit.group(1))
    except InvalidOperation:
        return None
    if not dec.is_finite() or dec <= 0 or dec > Decimal(str(max_val)):
        return None
    return float(dec)


def _is_cross_standard_fire_mismatch(std: str, rating: str) -> bool:
    """Detect invalid standard-rating cross-pairings such as EN 13501-1 paired with GB/ASTM 'Class A' or 'B1级'."""
    s = (std or "").strip()
    r = (rating or "").strip()
    if not s or not r:
        return False
    if re.search(r"EN\s*13501", s, re.I) and re.search(r"(?<![A-Za-z0-9])(?:Class\s*A|A级|B1级?)(?![A-Za-z0-9])", r, re.I):
        return True
    if re.search(r"ASTM\s*E\s*84|UL\s*723", s, re.I) and re.search(r"(?<![A-Za-z0-9])(?:A1fl|A2fl-s1|A2-s1,d[0o]|Bfl-s1|B-s1,d[0o])", r, re.I):
        return True
    return False


def _parse_fire(raw: str, standard: str = "") -> tuple[str, str]:
    if not raw:
        return "unknown", PENDING
    upper = raw.upper()
    std_upper = f"{standard} {raw}".upper()
    # ASTM E84 / UL 723 Class A measures surface flame-spread index (Section 4.3.3), NOT GB 8624 / EN 13501 non-combustibility!
    is_e84_only = bool(re.search(r"ASTM\s*E\s*84|UL\s*723|NFPA\s*255", std_upper)) and not bool(
        re.search(r"GB\s*8624|EN\s*13501", std_upper)
    )
    if is_e84_only:
        return "unknown", raw[:48]
    if re.search(r"(?<![A-Z0-9])A(?:1FL|1|2|级|\b)", upper) or "不燃" in raw:
        return "A", raw[:48]
    if (
        re.search(r"(?<![A-Z0-9])B1(?![A-Z0-9])", upper)
        or re.search(r"\bB(?:FL)?-S1", upper)
        or "难燃" in raw
    ):
        return "B1", raw[:48]
    return "unknown", raw[:40] if len(raw) <= 32 else PENDING


def _parse_slip(raw: str) -> tuple[str, str]:
    if not raw:
        return "unknown", PENDING
    hit = re.search(r"(?<![A-Za-z0-9])(R(?:9|10|11|12))(?!\d)", raw, re.I)
    if hit:
        grade = hit.group(1).upper()
        return grade, grade
    return "unknown", PENDING


def _parse_thickness(raw: str) -> str:
    if not raw:
        return PENDING
    hit = re.search(r"(\d+(?:\.\d+)?)\s*mm(?![A-Za-z])", raw, re.I)
    if not hit:
        return PENDING
    val = _parse_positive_float(hit.group(1), max_val=100)
    return f"{hit.group(1)} mm" if val is not None else PENDING


def _parse_nrc(value: Any) -> str | None:
    val = _parse_positive_float(value, max_val=1.0)
    if val is None or val <= 0 or val > 1.0:
        return None
    return f"{val:.2f}".rstrip("0").rstrip(".")


def _parse_color_hex(value: Any, seed: str) -> str:
    if isinstance(value, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", value.strip()):
        return value.strip().upper()
    idx = int(hashlib.md5(seed.encode("utf-8")).hexdigest()[:6], 16) % len(_NEUTRAL_SWATCHES)
    return _NEUTRAL_SWATCHES[idx]


def _normalize_finishes(raw_finishes: Any, *, default_grain: str, seed: str) -> list[dict[str, str]]:
    if not isinstance(raw_finishes, list):
        return []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for idx, f in enumerate(raw_finishes[:8]):
        if not isinstance(f, dict):
            continue
        label = _clean_text(f.get("label") or f.get("name"), 40)
        if not label or label.casefold() in seen:
            continue
        seen.add(label.casefold())
        code = _clean_text(f.get("code") or f.get("sku"), 32)
        color = _parse_color_hex(f.get("color") or f.get("colorHex"), f"{seed}-{label}-{idx}")
        raw_grain = _clean_text(f.get("grain"), 20).casefold()
        grain = raw_grain if raw_grain in _VALID_GRAINS else default_grain
        feel = _clean_text(f.get("feelNote") or f.get("finish"), 60) or label
        out.append({
            "id": f"fin-{idx + 1}",
            "label": label,
            "code": code,
            "color": color,
            "grain": grain,
            "slipGrade": "unknown",
            "feelNote": feel,
        })
    return out


def _default_grain_for(text: str) -> str:
    if re.search(r"木|竹|橡|oak|wood|bamboo", text, re.I):
        return "wood"
    if re.search(r"水磨石|麻|石英|颗粒|terrazzo|granite", text, re.I):
        return "speckle"
    if re.search(r"亮|抛|釉|gloss", text, re.I):
        return "gloss"
    if re.search(r"格栅|条纹|布纹|编织|ribbed|fabric", text, re.I):
        return "ribbed"
    return "matte"


def _source_kind_label(url: str, brand: Manufacturer | None, is_pdf: bool) -> str:
    agg = aggregator_label_for(url)
    if is_pdf:
        if brand and is_official_domain(url, brand.domains):
            return "官方手册 PDF"
        return "技术手册 PDF"
    if brand and is_official_domain(url, brand.domains):
        return "官方官网"
    if agg:
        return agg.split(" · ")[0]
    return "联网核验页"


def _normalize_price_range(raw: Any) -> str | None:
    s = _clean_text(raw, 80)
    if not s:
        return None
    if not re.search(r"\d", s):
        return None
    return s


def _normalize_card(
    raw: dict,
    *,
    surface: str,
    brand: Manufacturer | None,
    verified_map: dict[str, dict[str, Any]],
    citations: list[dict[str, str]],
    checked_at: str,
) -> dict | None:
    name = _clean_text(raw.get("name"), 140)
    if not name or len(name) < 2:
        return None
    brand_name = _clean_text(raw.get("brand"), 80) or (brand.name if brand else "公开厂家")
    card_brand = lookup_brand_by_name(brand_name) or brand
    sku = _clean_text(raw.get("sku"), 60)
    material_type = _clean_text(raw.get("materialType") or raw.get("category"), 80) or (
        card_brand.categories[0] if card_brand and card_brand.categories else "建筑主材"
    )
    material_comp = _clean_text(raw.get("materialComposition") or raw.get("composition"), 120)
    spec = _clean_text(raw.get("spec"), 160) or PENDING
    thickness = _parse_thickness(_clean_text(raw.get("thickness"), 40))
    pack_size = _parse_positive_float(raw.get("packSizeM2"), max_val=1000)
    pack_unit = _clean_text(raw.get("packUnit"), 20)
    if pack_size is not None and not pack_unit:
        pack_unit = "桶" if re.search(r"漆|涂料|paint", name + material_type, re.I) else "箱"
    elif not pack_unit:
        pack_unit = PENDING

    # Strict verified URL resolution: NEVER expose a 404/unreachable URL
    sources: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    brochure_url: str | None = None
    brochure_title: str | None = None

    def _is_deep_url(u: str | None) -> bool:
        if not u:
            return False
        path = urlsplit(u).path.strip("/")
        return bool(path) and path.casefold() not in ("index.html", "index.htm", "cn", "en", "zh", "zh-cn", "zh_cn")

    def _looks_like_brochure(u: str, is_pdf: bool) -> bool:
        if is_pdf:
            return True
        if not _is_deep_url(u):
            return False
        return bool(re.search(r"pdf|brochure|catalog|catalogue|manual|tds|datasheet|download|swatch|color|booklet", u, re.I))

    def try_add_url(raw_url: Any, title: str, prefer_brochure: bool = False) -> str | None:
        nonlocal brochure_url, brochure_title
        u = _clean_url(raw_url)
        if not u:
            return None
        probe = verified_map.get(u)
        if not probe or not probe.get("ok"):
            return None
        final_u = _clean_url(probe.get("finalUrl")) or u
        is_pdf = bool(probe.get("isPdf"))
        if (is_pdf or (prefer_brochure and _looks_like_brochure(final_u, is_pdf))) and not brochure_url:
            brochure_url = final_u
            brochure_title = title or f"{brand_name} 官方电子样册 / TDS"
        if final_u not in seen_urls:
            seen_urls.add(final_u)
            host = (urlsplit(final_u).hostname or "").casefold()
            kind = _source_kind_label(final_u, card_brand, is_pdf)
            sources.append({
                "title": (title or f"{brand_name} · {host}")[:180],
                "url": final_u,
                "date": checked_at,
                "kind": kind,
                "verified": True,
                "isPdf": is_pdf,
            })
        return final_u

    # 1. Item's own claimed URLs (only if HTTP-200 verified!)
    primary_verified = try_add_url(raw.get("url"), _clean_text(raw.get("sourceTitle"), 120) or f"{brand_name} · {name}")
    brochure_verified = try_add_url(raw.get("brochureUrl"), _clean_text(raw.get("brochureTitle"), 120) or f"{brand_name} 电子样册 / 色卡", prefer_brochure=True)
    fire_cite_url = try_add_url(raw.get("fireCiteUrl") or raw.get("url"), f"{brand_name} 防火/技术参数来源")
    price_source_url = try_add_url(raw.get("priceSourceUrl"), _clean_text(raw.get("priceCite"), 100) or "公开市场参考价来源")

    # 2. Match verified search citations (from OpenAI url_citation or Gemini chunks)
    for cite in citations:
        cu = _clean_url(cite.get("url"))
        if not cu or cu in seen_urls:
            continue
        probe = verified_map.get(cu)
        if not probe or not probe.get("ok"):
            continue
        is_pdf = bool(probe.get("isPdf"))
        if is_pdf and not brochure_url:
            try_add_url(cu, cite.get("title") or f"{brand_name} 技术手册 PDF", prefer_brochure=True)
        elif len(sources) < 3:
            # Prefer citations whose domain matches this card's brand or an aggregator
            if (card_brand and is_official_domain(cu, card_brand.domains)) or aggregator_label_for(cu) or not primary_verified:
                try_add_url(cu, cite.get("title") or brand_name)

    # 3. Safe fallback to verified official brand homepage (never a fabricated deep path!)
    if not sources and card_brand and card_brand.official_url:
        try_add_url(card_brand.official_url, f"{card_brand.name} 官网主页")

    primary_url = sources[0]["url"] if sources else None
    primary_kind = sources[0]["kind"] if sources else "联网检索"
    primary_host = (urlsplit(primary_url).hostname or "") if primary_url else ""
    basis = f"{primary_kind} · {primary_host}" if primary_host else "联网检索（来源链接待核）"

    # Explicit Fire Rating Citation Guardrail: MUST be backed by a verified deep TDS/product/PDF URL, valid standard + excerpt, not a bare homepage!
    raw_fire = _clean_text(raw.get("fireRating") or raw.get("fireClass"), 60)
    fire_std = _clean_text(raw.get("fireStandard"), 60)
    fire_cite_text = _clean_text(raw.get("fireCite"), 160)
    if _is_cross_standard_fire_mismatch(fire_std, raw_fire):
        fire_std = ""
        raw_fire = ""
    fire_class, fire_rating = _parse_fire(raw_fire, fire_std)
    deep_fire_url = fire_cite_url if _is_deep_url(fire_cite_url) else (brochure_url if _is_deep_url(brochure_url) else None)
    has_fire_cite = bool(fire_rating != PENDING and fire_std and fire_cite_text and deep_fire_url)
    if fire_rating == PENDING:
        fire_evidence = "unknown"
        fire_cite_summary = ""
    elif has_fire_cite:
        fire_evidence = "cited"
        parts_txt = [p for p in (fire_std, fire_cite_text) if p]
        fire_cite_summary = " · ".join(parts_txt)
        if fire_std and fire_std.upper() not in fire_rating.upper():
            fire_rating = f"{fire_rating} ({fire_std})"
    else:
        # Honest downgrade: do NOT pretend a homepage or uncited claim is a verified fire test report!
        fire_evidence = "unverified"
        fire_cite_summary = (
            f"{fire_std} · 仅见概览未核对检测页，采购前须核验官方 TDS" if fire_std else "未见检测标准/报告出处，须核验官方 TDS"
        )

    # Explicit Slip Rating Citation Guardrail
    slip_grade, slip_rating = _parse_slip(_clean_text(raw.get("slipGrade") or raw.get("slipRating"), 40))
    slip_cite_text = _clean_text(raw.get("slipCite"), 140)
    if slip_grade == "unknown":
        slip_evidence = "unknown"
    elif slip_cite_text and primary_url:
        slip_evidence = "cited"
    else:
        slip_evidence = "unverified"

    nrc = _parse_nrc(raw.get("nrc"))
    coverage = _clean_text(raw.get("coverage"), 60) or None

    # Price Box: exact numeric unitPrice (if explicit) + honest market priceRangeNote + typed priceQuotes ledger
    unit_price = _parse_positive_float(raw.get("unitPrice"), max_val=100000)
    price_range_note = _normalize_price_range(raw.get("priceRangeNote") or raw.get("priceRange"))
    price_cite = _clean_text(raw.get("priceCite"), 100)
    price_quotes: list[dict[str, Any]] = []
    line = _clean_text(raw.get("verbatimPriceLine"), 500)
    currency = raw.get("currency") or "CNY"
    physical_card = dict(name=name, materialType=material_type, spec=spec, coverage=coverage, packSizeM2=pack_size)
    raw_amount = _parse_positive_float(raw.get("rawPrice"), max_val=1000000)
    raw_unit = raw.get("rawPriceUnit") or "m2"
    scope = raw.get("priceScope") if raw.get("priceScope") in ("material_only", "with_subframe", "installed") else "material_only"
    tax = raw.get("priceTaxMode") or "unknown"
    if raw_amount is not None:
        unit_price = None
        q = normalize_price_quote(price_kind="manufacturer_list" if card_brand and price_source_url and
                                  is_official_domain(price_source_url, card_brand.domains) else "retail_snapshot",
                                  amount=raw_amount, price_unit=raw_unit, currency=currency, tax_mode=tax,
                                  source_label=price_cite, source_url=price_source_url or primary_verified,
                                  quoted_on=checked_at, note=line)
        q.update(scope=scope, verbatimLine=line)
        conversion = convert_quote_to_m2(q, physical_card)
        if conversion and line and q["sourceUrl"] and _line_has_amount(line, raw_amount):
            price_quotes.append(q)
            if conversion["formulaNote"] is None:
                unit_price = raw_amount
    elif unit_price and not convert_quote_to_m2(dict(amount=unit_price, priceUnit="m2", currency=currency,
                                                      verbatimLine=line), physical_card):
        unit_price = None
    if price_quotes:
        price_basis = price_cite or "公开原单位报价"
    elif unit_price is not None:
        price_basis = price_cite or "公开参考价"
        inferred_kind = "manufacturer_list" if (price_source_url and card_brand and is_official_domain(price_source_url, card_brand.domains)) else "retail_snapshot"
        price_quotes.append(normalize_price_quote(
            price_kind=inferred_kind,
            amount=unit_price,
            price_unit="m2", currency=currency, tax_mode=tax,
            quoted_on=checked_at,
            source_label=price_basis,
            source_url=price_source_url,
            note=price_range_note or "",
        ))
    elif price_range_note:
        price_basis = f"参考区间 · {price_range_note}"
        nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", price_range_note)][:2]
        price_quotes.append(normalize_price_quote(
            price_kind="retail_snapshot",
            amount=None,
            price_low=min(nums) if len(nums) >= 2 else (nums[0] if nums else None),
            price_high=max(nums) if len(nums) >= 2 else None,
            price_unit="m2",
            quoted_on=checked_at,
            source_label=price_cite or "公开参考区间",
            source_url=price_source_url,
            note=price_range_note,
        ))
    else:
        price_basis = "待补价"

    notes = _clean_text(raw.get("notes"), 300)
    id_seed = f"{surface}|{brand_name.casefold()}|{sku.casefold() or name.casefold()}|{spec.casefold()}"
    mid = f"web-{surface}-{hashlib.sha1(id_seed.encode('utf-8')).hexdigest()[:12]}"

    # Multi-colorway / standard finishes palette
    default_grain = _default_grain_for(f"{name} {material_type} {material_comp}")
    finishes = _normalize_finishes(raw.get("finishes") or raw.get("colorways"), default_grain=default_grain, seed=mid)
    color = _parse_color_hex(raw.get("colorHex") or (finishes[0]["color"] if finishes else raw.get("color")), mid + name)

    card = {
        "id": mid,
        "material_id": mid,
        "applyToken": mid,
        "domain": surface,
        "name": name,
        "sourceKind": "web_manufacturer",
        "brand": brand_name,
        "sku": sku or mid[-8:].upper(),
        "hasProductSource": bool(sku and (_is_deep_url(primary_verified) or _is_deep_url(brochure_verified))),
        "materialType": material_type,
        "materialComposition": material_comp,
        "spec": spec,
        "thickness": thickness,
        "packSizeM2": pack_size,
        "packUnit": pack_unit,
        "unitPrice": unit_price,
        "priceRangeNote": price_range_note,
        "priceSourceUrl": price_source_url,
        "priceBasis": price_basis,
        "priceScope": scope,
        "priceTaxMode": tax,
        "priceQuotes": price_quotes,
        "packSizeDerived": False,
        "packSizeFormula": None,
        "packPiecesPerBox": None,
        "evidenceItems": [],
        "evidenceConflicts": [],
        "color": color,
        "finishes": finishes,
        "brochureUrl": brochure_url,
        "brochureTitle": brochure_title if brochure_url else None,
        "sources": sources,
        "fireClass": fire_class,
        "slipGrade": slip_grade,
        "fireEvidence": fire_evidence,
        "slipEvidence": slip_evidence,
        "fireRating": fire_rating,
        "fireStandard": fire_std or None,
        "fireCite": fire_cite_summary or None,
        "fireCiteUrl": deep_fire_url if has_fire_cite else None,
        "slipRating": slip_rating,
        "slipCite": slip_cite_text or None,
        "nrc": nrc,
        "coverage": coverage,
        "sourceUrl": primary_url,
        "wearAndJoint": notes or f"{primary_kind}抽取 · 正式采购以检测报告与封样报价为准。",
        "notes": notes,
        "recommendedDetailId": "",
        "provenance": {field: _evidence("pending", PENDING) for field in FIELDS},
    }

    for field in FIELDS:
        if field == "color":
            continue
        if field == "fireRating":
            if fire_evidence == "cited":
                card["provenance"]["fireRating"] = _evidence("researched", f"明确引用 · {fire_cite_summary}")
            elif fire_evidence == "unverified":
                card["provenance"]["fireRating"] = _evidence("pending", "未核检测出处 · 待核报告")
            continue
        if field == "slipGrade":
            if slip_evidence == "cited":
                card["provenance"]["slipGrade"] = _evidence("researched", f"明确引用 · {slip_cite_text}")
            elif slip_evidence == "unverified":
                card["provenance"]["slipGrade"] = _evidence("pending", "未核防滑检测出处")
            continue
        if field == "unitPrice":
            if unit_price is not None:
                card["provenance"]["unitPrice"] = _evidence("researched", price_cite or basis)
            elif price_range_note:
                card["provenance"]["unitPrice"] = _evidence("researched", f"参考区间 · {price_range_note}")
            continue
        if card.get(field) not in (None, "", PENDING, "unknown", "待核", "—"):
            card["provenance"][field] = _evidence("researched", basis)
    return card


def _build_prompt(brief: str, surface: str, brand: Manufacturer | None, residual: str, limit: int) -> str:
    surface_zh = SURFACE_ZH.get(surface, "建筑室内")
    count = max(3, min(limit, 5))
    registry_hints: list[str] = []
    if brand:
        site_clause = " OR ".join(f"site:{d}" for d in brand.domains[:2])
        target_desc = (
            f"厂家「{brand.name}」（别名：{', '.join(brand.aliases[:4])}；官网优先 `{site_clause}`）"
        )
        if brand.download_urls:
            registry_hints.append(f"优先核查官方产品/下载中心入口：{', '.join(brand.download_urls[:2])}")
        if brand.price_list_urls:
            registry_hints.append(f"该品牌有公开官方价表入口，请核对具体型号与基材列：{', '.join(brand.price_list_urls[:2])}")
        if brand.standards:
            registry_hints.append(f"检测报告优先按标准号检索：{', '.join(brand.standards[:4])}")
    else:
        target_desc = f"「{brief}」相关主流建材厂家"
    extra = f"\n补充要求：{residual}" if residual else ""
    hint_block = ("\n【品牌官方源注册表提示】\n- " + "\n- ".join(registry_hints) + "\n") if registry_hints else ""
    return (
        f"你是资深建筑选材与造价调研专家。请使用实时网页搜索，从多类真实可访问来源综合调研 {target_desc} 适用于「{surface_zh}」的 {count} 款代表性产品，尽量补全所有关键字段。{extra}{hint_block}\n"
        "【多源调研策略（非常重要，优先免登录可直开渠道）】\n"
        "1. 官方产品页 & 官方 PDF 技术手册/电子色卡册（检索 `filetype:pdf` / TDS / 产品目录册，拿真实尺寸、厚度、包装面积、完整标准花色列表与检测标准）；\n"
        "2. 国内免登录选材与建材库：金盘网 (kinpan.com)、金生吉 (jinshengji.com)、九正建材 (jc001.cn)、建材网 (bmlink.com)、土巴兔 (to8to.com)、齐家 (jia.com)；\n"
        "3. 国际免登录建筑材料库：Architonic、ArchDaily、MaterialDistrict、SpecifiedBy、ARCAT、BIMsmith；\n"
        "4. 避开需要登录/注册才能查看详情的链接（如 gldjc.com/login 等跳转登录页），所有返回的 URL 必须是无需登录即可直接打开的页面或 PDF。\n\n"
        "【严格输出要求】\n"
        "1. 只输出纯 JSON 数组，不要任何多余解释。\n"
        "2. 每个元素字段：\n"
        "   - name: 产品系列与型号名称\n"
        "   - brand: 规范厂家/品牌名\n"
        "   - sku: 型号编码（无则 null）\n"
        "   - materialType: 品类（如重竹地板/竹木纤维墙板/哑光瓷砖/岩板/矿棉吸音板）\n"
        "   - materialComposition: 材质构成简述（如竹粉+钙粉+PVC微发泡 / 全通体瓷质）\n"
        "   - spec: 常见尺寸规格（如 1220×185 mm）\n"
        "   - thickness: 厚度（如 9.5 mm，切勿填平面尺寸，无则 null）\n"
        "   - packSizeM2: 每箱/每包覆盖面积纯数字 m²（无则 null）\n"
        "   - packUnit: 箱/包/桶/张（无则 null）\n"
        "   - unitPrice: 仅当页面明确列出单一公开单价(人民币元/㎡)时填纯数字，否则 null\n"
        "   - 可选 rawPrice, rawPriceUnit(m2/sheet/piece/pack/bucket/L), currency, priceScope(material_only/with_subframe/installed), priceTaxMode(included/excluded/unknown), verbatimPriceLine(逐字价格行)。\n"
        "   - priceRangeNote: 从广材网/造价通/市场公开资料查到的参考价格区间（如 `¥95–150/m²`，查不到填 null）\n"
        "   - priceCite: 价格参考来源简称（如 `广材网公开参考` / `金生吉材价参考`）\n"
        "   - priceSourceUrl: 价格来源的真实可访问 https 链接（必须来自本次检索结果，禁止猜测）\n"
        "   - fireRating: 仅当检索到的页面/PDF明确写出燃烧性能等级时填写（如 `B1级` / `Bfl-s1` / `A1fl`），严禁靠品类常识猜测！\n"
        "   - fireStandard: 对应的检测标准号（如 `GB 8624-2012` / `EN 13501-1`，未明确见到填 null）\n"
        "   - fireCite: 防火等级出处摘录（如 `EN 13501-1 Bfl-s1，引自官方 TDS 手册第4页`，未见到填 null）\n"
        "   - fireCiteUrl: 明确写有该防火等级的真实 https 链接（必须来自检索结果）\n"
        "   - slipGrade: 仅限页面明确标示的 `R9`/`R10`/`R11`/`R12`，否则 null\n"
        "   - slipCite: 防滑标准出处（如 `DIN 51130 R10`，无则 null）\n"
        "   - nrc: 声学吸声系数 0-1 纯数字（无则 null）\n"
        "   - coverage: 涂料理论涂布率（无则 null）\n"
        "   - colorHex: 主代表色 `#RRGGBB`\n"
        "   - finishes: 该系列可选的标准花色/纹样数组（3-6项，每项含 `label` 名称、`code` 色号或空、`color` `#RRGGBB`、`grain` 取 matte/wood/speckle/ribbed/gloss、`feelNote` 表面肌理）\n"
        "   - brochureUrl: 官方电子样册/色卡/TDS 的真实 https PDF 或目录页链接（必须来自检索结果，禁止猜测！）\n"
        "   - brochureTitle: 样册标题\n"
        "   - notes: 性能亮点（耐磨/环保等级如E0或ENF/耐水防潮等，<=70字）\n"
        "   - url: 该产品真实可访问的 https 页面链接（必须严格复制本次检索到的真实 URL，严禁编造或猜测路径！）\n"
        "   - sourceTitle: 来源页面标题\n"
    )


def _build_enrich_prompt(card: dict) -> str:
    surface_zh = SURFACE_ZH.get(card.get("domain", "floor"), "室内")
    brand = card.get("brand") or ""
    name = card.get("name") or ""
    sku = card.get("sku") or ""
    brand_obj = lookup_brand_by_name(brand)
    missing: list[str] = []
    if card.get("packSizeM2") is None and not card.get("coverage"):
        missing.append("packSizeM2")
    if card.get("fireEvidence") != "cited":
        missing.append("fireRating")
    if card.get("domain") == "floor" and card.get("slipEvidence") != "cited":
        missing.append("slipGrade")
    if card.get("domain") == "ceiling" and not card.get("nrc"):
        missing.append("nrc")
    if card.get("unitPrice") is None and not card.get("priceRangeNote"):
        missing.append("unitPrice")
    targeted = build_field_queries(brand_obj, f"{brand} {name} {sku}".strip(), card.get("domain", "floor"), missing)
    query_hint = ""
    if targeted:
        # Allocate query budget across ALL distinct query purposes (manufacturer_registry emits `purpose`, not `field`)
        picked: list[dict[str, str]] = []
        seen_purposes: set[str] = set()
        for q in targeted:
            p = q.get("purpose") or ""
            if p in ("fire_report", "price_list", "gov_bid", "packSizeM2", "coverage", "std_report") and p not in seen_purposes:
                picked.append(q)
                seen_purposes.add(p)
        for q in targeted:
            if len(picked) >= 5:
                break
            if q not in picked:
                picked.append(q)
        query_hint = "\n建议定向检索词：" + " ; ".join(q["query"] for q in picked[:5])
    if brand_obj and brand_obj.download_urls:
        query_hint += f"\n官方下载中心入口：{', '.join(brand_obj.download_urls[:2])}"
    return (
        f"请使用实时网页搜索，针对建筑材料「{brand} {name} {sku}」（适用部位：{surface_zh}），"
        "检索官方 PDF 技术手册 (TDS)/电子色卡册，以及免登录选材与材价平台（金盘网 kinpan.com、金生吉 jinshengji.com、九正建材 jc001.cn、建材网 bmlink.com、土巴兔 to8to.com、Architonic、ArchDaily、MaterialDistrict、SpecifiedBy、ARCAT；避开需登录的跳转页），补全以下缺失信息。"
        f"{query_hint}\n"
        "只输出一个纯 JSON 对象（不要数组、不要解释文字），包含字段：\n"
        "materialComposition, spec, thickness, packSizeM2, packUnit, unitPrice, priceRangeNote, priceCite, priceSourceUrl, "
        "rawPrice, rawPriceUnit(m2/sheet/piece/pack/bucket/L), currency, priceScope(material_only/with_subframe/installed), priceTaxMode(included/excluded/unknown), verbatimPriceLine(逐字价格行), "
        "fireRating, fireStandard, fireCite, fireCiteUrl, slipGrade, slipCite, nrc, coverage, "
        "brochureUrl, brochureTitle, finishes（3-6个该系列标准花色/纹样，每项含 label, code, color(#RRGGBB), grain(matte/wood/speckle/ribbed/gloss), feelNote）, notes。\n"
        "严格要求：\n"
        "1. 所有 URL 必须是本次搜索真实打开过的 https 链接，严禁编造或猜测路径。\n"
        "2. fireRating 必须有真实检索到的 fireStandard + fireCite + fireCiteUrl 才能填写，严禁按品类常识臆测；查不到就填 null。\n"
        "3. priceRangeNote 优先填工程材价平台或公开市场参考区间（如 `¥120–185/m²`），严禁编造。"
    )


def _call_openai(prompt: str, timeout: float) -> tuple[str, list[dict[str, str]], list[str]]:
    api_key = os.getenv("OPENAI_API_KEY")
    if not api_key:
        return "", [], []
    model = os.getenv("AURORA_SEARCH_MODEL", "gpt-4.1-mini")
    response = httpx.post(
        "https://api.openai.com/v1/responses",
        headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
        json={
            "model": model,
            "tools": [{"type": "web_search"}],
            "input": prompt,
            "max_output_tokens": 3200,
            "store": False,
        },
        timeout=timeout,
    )
    payload = response.raise_for_status().json()
    outputs = payload.get("output") or []
    texts: list[str] = []
    citations: list[dict[str, str]] = []
    for out in outputs:
        if not isinstance(out, dict):
            continue
        for block in out.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "output_text" and isinstance(block.get("text"), str):
                texts.append(block["text"])
            for ann in block.get("annotations") or []:
                if isinstance(ann, dict) and ann.get("type") == "url_citation" and isinstance(ann.get("url"), str):
                    u = _clean_url(ann["url"])
                    if u:
                        citations.append({"url": u, "title": str(ann.get("title") or "")})
    return "\n".join(texts), citations, []


def _call_gemini(prompt: str, timeout: float) -> tuple[str, list[dict[str, str]], list[str]]:
    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        return "", [], []
    model = os.getenv("AURORA_GEMINI_SEARCH_MODEL", "gemini-3-flash-preview")
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    response = httpx.post(
        url,
        headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
        json={
            "contents": [{"parts": [{"text": prompt}]}],
            "tools": [{"google_search": {}}],
            "generationConfig": {"temperature": 0.1},
        },
        timeout=timeout,
    )
    payload = response.raise_for_status().json()
    candidates = payload.get("candidates") or []
    if not candidates:
        return "", [], []
    cand = candidates[0]
    parts = cand.get("content", {}).get("parts") or []
    text = "\n".join(p.get("text", "") for p in parts if isinstance(p, dict))
    gm = cand.get("groundingMetadata") or {}
    queries = [str(q) for q in gm.get("webSearchQueries", []) if isinstance(q, str)][:8]
    citations: list[dict[str, str]] = []
    for chunk in gm.get("groundingChunks") or []:
        web = chunk.get("web") if isinstance(chunk, dict) else None
        if isinstance(web, dict) and isinstance(web.get("uri"), str):
            u = _clean_url(web["uri"])
            if u:
                citations.append({"url": u, "title": str(web.get("title") or "")})
    return text, citations, queries


def _collect_candidate_urls(rows: list[dict], citations: list[dict[str, str]], brand: Manufacturer | None) -> list[str]:
    urls: list[str] = []
    for row in rows:
        for k in ("url", "brochureUrl", "fireCiteUrl", "priceSourceUrl"):
            u = _clean_url(row.get(k))
            if u:
                urls.append(u)
        rb = lookup_brand_by_name(_clean_text(row.get("brand"), 80))
        if rb:
            for du in rb.download_urls[:1]:
                urls.append(du)
            if rb.official_url:
                urls.append(rb.official_url)
    for cite in citations:
        u = _clean_url(cite.get("url"))
        if u:
            urls.append(u)
    if brand:
        for du in brand.download_urls[:2]:
            urls.append(du)
        if brand.official_url:
            urls.append(brand.official_url)
    return list(dict.fromkeys(urls))


def _fetch_url_bytes(url: str, *, max_bytes: int, timeout: float = 12.0, deadline_monotonic: float | None = None) -> tuple[bytes, str, str]:
    current = _clean_url(url)
    if not current:
        raise ValueError("invalid url")
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/pdf,application/xhtml+xml;q=0.9,*/*;q=0.8",
    }
    with httpx.Client(follow_redirects=False, timeout=timeout, headers=headers) as cli:
        for _ in range(5):
            if not _is_public_host(urlsplit(current).hostname or ""):
                raise ValueError("private host blocked")
            options = {} if deadline_monotonic is None else {"timeout": step_timeout(timeout, deadline_monotonic)}
            with cli.stream("GET", current, **options) as res:
                if res.status_code in (301, 302, 303, 307, 308):
                    loc = res.headers.get("location")
                    nxt = _clean_url(urljoin(current, loc)) if loc else None
                    if not nxt:
                        raise ValueError("unsafe redirect")
                    current = nxt
                    continue
                res.raise_for_status()
                ct = (res.headers.get("content-type") or "").lower()
                enc = res.encoding or "utf-8"
                chunks: list[bytes] = []
                total = 0
                for chunk in res.iter_bytes(65536):
                    if deadline_monotonic is not None:
                        step_timeout(timeout, deadline_monotonic)
                    if not chunk:
                        continue
                    remaining = max_bytes - total
                    if remaining <= 0:
                        break
                    chunks.append(chunk[:remaining])
                    total += min(len(chunk), remaining)
                    if total >= max_bytes:
                        break
                return b"".join(chunks), ct, enc
    raise ValueError("too many redirects")


def extract_pdf_pages_from_bytes(raw: bytes, *, max_pages: int = 10) -> tuple[list[tuple[int, str]], bool]:
    """Extract (1-indexed page_no, text) tuples from PDF bytes via local pdfplumber (zero paid cloud OCR)."""
    if not raw or not raw.lstrip().startswith(b"%PDF"):
        return [], False
    try:
        import pdfplumber

        pages: list[tuple[int, str]] = []
        total_chars = 0
        page_count = 0
        with pdfplumber.open(io.BytesIO(raw)) as pdf:
            page_count = len(pdf.pages)
            for idx, page in enumerate(pdf.pages[:max_pages], start=1):
                txt = (page.extract_text() or "").strip()
                if txt:
                    pages.append((idx, txt))
                    total_chars += len(txt)
                if total_chars >= MAX_SNIPPET_CHARS:
                    break
        is_scanned = page_count > 0 and total_chars < 60
        return pages, is_scanned
    except Exception:
        return [], False


def _default_extract_pdf_text_snippet(url: str, *, max_pages: int = 8) -> str:
    pages, _ = extract_pdf_pages_snippet(url, max_pages=max_pages)
    return "\n".join(txt for _, txt in pages)[:MAX_SNIPPET_CHARS]


def extract_pdf_text_snippet(url: str, *, max_pages: int = 8) -> str:
    """Download up to MAX_PDF_BYTES of a verified PDF and extract text locally via pdfplumber."""
    return _default_extract_pdf_text_snippet(url, max_pages=max_pages)


_ORIG_EXTRACT_PDF_TEXT_SNIPPET = extract_pdf_text_snippet


def _resolve_pdf_pages(url: str, *, max_pages: int = 8, deadline_monotonic: float | None = None) -> tuple[list[tuple[int, str]], str]:
    """Use page-aware extraction by default while honoring monkeypatched extract_pdf_text_snippet hooks."""
    if extract_pdf_text_snippet is not _ORIG_EXTRACT_PDF_TEXT_SNIPPET:
        txt = extract_pdf_text_snippet(url, max_pages=max_pages)
        return ([(1, txt)] if txt else []), "pdfplumber"
    return extract_pdf_pages_snippet(url, max_pages=max_pages, **deadline_options(deadline_monotonic))


def extract_pdf_pages_snippet(url: str, *, max_pages: int = 8, deadline_monotonic: float | None = None) -> tuple[list[tuple[int, str]], str]:
    """Download a verified PDF URL and return ([(page_no, text), ...], extraction_method) using local pdfplumber only."""
    try:
        raw, _, _ = _fetch_url_bytes(url, max_bytes=MAX_PDF_BYTES, timeout=step_timeout(14.0, deadline_monotonic), **deadline_options(deadline_monotonic))
        if not raw or not raw.lstrip().startswith(b"%PDF"):
            return [], "none"
        pages, is_scanned = extract_pdf_pages_from_bytes(raw, max_pages=max_pages)
        if pages:
            return pages, "pdfplumber"
        return [], "scanned_unreadable" if is_scanned else "none"
    except Exception:
        return [], "none"


def _extract_embedded_json_snippets(html_doc: str) -> str:
    """Extract readable text from JSON-LD and SPA embedded states (__NEXT_DATA__ / __NUXT__ / __INITIAL_STATE__)."""
    parts: list[str] = []
    # 1. JSON-LD blocks (Product / Offer / Brand specs)
    for m in re.finditer(r'<script[^>]+type=["\']application/ld\+json["\'][^>]*>([\s\S]{2,60000}?)</script>', html_doc, re.I):
        blob = m.group(1).strip()
        if blob:
            parts.append(blob[:4000])
    # 2. __NEXT_DATA__ JSON script
    nd = re.search(r'<script[^>]+id=["\']__NEXT_DATA__["\'][^>]*>([\s\S]{2,120000}?)</script>', html_doc, re.I)
    if nd:
        parts.append(nd.group(1).strip()[:5000])
    # 3. window.__INITIAL_STATE__ / __NUXT__ compact key-value strings
    for pat in (
        r"window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]{2,60000}?\})\s*;",
        r"window\.__NUXT__\s*=\s*(\{[\s\S]{2,60000}?\})\s*;",
    ):
        st = re.search(pat, html_doc, re.I)
        if st:
            parts.append(st.group(1).strip()[:4000])
    if not parts:
        return ""
    # Flatten JSON syntax lightly so verbatim regexes can read key-value pairs cleanly
    combined = " ".join(parts)
    combined = re.sub(r'["{}\[\]]+', " ", combined)
    combined = re.sub(r"\s+", " ", combined).strip()
    return combined[:6000]


def extract_html_text_snippet(url: str) -> tuple[str, str]:
    """Download up to MAX_HTML_BYTES of an HTML page and return (title, cleaned plain text + embedded SPA/JSON-LD)."""
    try:
        raw, _, enc = _fetch_url_bytes(url, max_bytes=MAX_HTML_BYTES, timeout=12.0)
        if not raw:
            return "", ""
        decoded = ""
        for codec in (enc, "utf-8", "gb18030", "latin-1"):
            try:
                decoded = raw.decode(codec, errors="strict")
                break
            except (LookupError, UnicodeDecodeError):
                continue
        if not decoded:
            decoded = raw.decode("utf-8", errors="replace")
        title_hit = re.search(r"<title[^>]*>([\s\S]*?)</title>", decoded, re.I)
        title = html_lib.unescape(re.sub(r"\s+", " ", title_hit.group(1)).strip()) if title_hit else ""
        embedded = _extract_embedded_json_snippets(decoded)
        cleaned = re.sub(r"<(?:script|style|noscript|svg|template)[^>]*>[\s\S]*?</(?:script|style|noscript|svg|template)>", " ", decoded, flags=re.I)
        # Preserve row/block boundaries as newlines so fire/spec rows never merge across standards!
        cleaned = re.sub(r"</?(?:p|div|tr|li|br|h[1-6]|section|article|dt|dd|th|td)\b[^>]*>", "\n", cleaned, flags=re.I)
        cleaned = re.sub(r"<[^>]+>", " ", cleaned)
        cleaned = html_lib.unescape(cleaned)
        lines = [re.sub(r"[ \t\r]+", " ", ln).strip() for ln in cleaned.splitlines()]
        body_text = "\n".join(ln for ln in lines if ln)
        if embedded:
            # Reserve dedicated tail budget so long nav HTML never truncates extracted SPA JSON
            emb_block = f"\n[EMBEDDED_JSON]\n{embedded[:4500]}"
            body_budget = max(2000, MAX_SNIPPET_CHARS - len(emb_block))
            combined = body_text[:body_budget] + emb_block
            return title[:180], combined
        return title[:180], body_text[:MAX_SNIPPET_CHARS]
    except Exception:
        return "", ""


def _locate_page_for_quote(quote: str, pages: list[tuple[int, str]] | None) -> int | None:
    if not quote or not pages:
        return None
    parts = [p.strip() for p in quote.split(" · ") if p.strip()] or [quote]
    needles = [re.sub(r"\s+", " ", p).strip().casefold()[:40] for p in parts if p.strip()]
    if not needles:
        return None
    for page_no, page_txt in pages:
        norm_page = re.sub(r"\s+", " ", page_txt).casefold()
        if all(n in norm_page for n in needles):
            return page_no
    for page_no, page_txt in pages:
        norm_page = re.sub(r"\s+", " ", page_txt).casefold()
        if any(n in norm_page for n in needles):
            return page_no
    return None


def _extract_verbatim_facts(
    text: str,
    *,
    pages: list[tuple[int, str]] | None = None,
    method: str = "verbatim",
) -> dict[str, Any]:
    """Deterministically pull verbatim cited fire/slip/pack/coverage/NRC facts with strict unit guards & conflict retention."""
    facts: dict[str, Any] = {}
    if not text:
        return facts
    evidence_items: list[dict[str, Any]] = []
    conflicts: list[dict[str, Any]] = []

    def add_ev(field: str, value: Any, quote: str, *, unit: str = "", derived: bool = False) -> None:
        clean_q = re.sub(r"\s+", " ", quote).strip()[:120]
        evidence_items.append({
            "field": field,
            "value": value,
            "unit": unit,
            "page": _locate_page_for_quote(clean_q, pages),
            "quote": clean_q,
            "method": method,
            "derived": derived,
        })

    # 1. Fire rating paired with explicit test standard on the SAME line (forbids cross-line standard splicing!)
    _FIRE_STD = r"(EN\s*13501(?:-1)?|GB\s*8624(?:-\d{4})?|ASTM\s*E84|DIN\s*4102(?:-1)?)"
    _FIRE_VAL = r"(A1fl|A2fl-s1|A2-s1,d[0o]|A1(?![A-Za-z0-9])|Bfl-s1|B-s1,d[0o]|Cfl-s1|B1级?|A级|不燃A级|Class\s*A)"
    fire_match: tuple[str, str, str] | None = None
    for line in text.splitlines():
        ln = line.strip()
        if not ln:
            continue
        p1 = re.search(rf"{_FIRE_STD}[^\n;。]{{0,45}}?{_FIRE_VAL}", ln, re.I)
        p2 = re.search(rf"{_FIRE_VAL}[^\n;。]{{0,35}}?{_FIRE_STD}", ln, re.I)
        cand = None
        if p1:
            std = re.sub(r"\s+", " ", p1.group(1)).strip().upper()
            rating = re.sub(r"d[oO]\b", "d0", re.sub(r"\s+", " ", p1.group(2)).strip())
            excerpt = re.sub(r"\s+", " ", p1.group(0)).strip()[:90]
            cand = (std, rating, excerpt)
        elif p2:
            rating = re.sub(r"d[oO]\b", "d0", re.sub(r"\s+", " ", p2.group(1)).strip())
            std = re.sub(r"\s+", " ", p2.group(2)).strip().upper()
            excerpt = re.sub(r"\s+", " ", p2.group(0)).strip()[:90]
            cand = (std, rating, excerpt)
        if cand:
            std_c, rat_c, _ = cand
            # Reject invalid standard-rating cross-pairing (including compact 'EN13501-1 Class A')
            if _is_cross_standard_fire_mismatch(std_c, rat_c):
                continue
            fire_match = cand
            break
    if fire_match:
        std, rating, excerpt = fire_match
        facts["fireStandard"] = std
        facts["fireRating"] = rating
        facts["fireCite"] = f"{std} {rating}（原文：{excerpt}）"
        add_ev("fireRating", f"{std} {rating}", excerpt)

    # 2. Slip rating paired with standard or slip keyword (same line)
    slip_p1 = re.search(
        r"(DIN\s*51130|EN\s*16165|GB/T\s*4100|DIN\s*EN\s*16165)[^\n;。]{0,40}?(R(?:9|10|11|12))(?!\d)",
        text,
        re.I,
    )
    slip_p2 = re.search(
        r"(R(?:9|10|11|12))(?!\d)[^\n;。]{0,30}?(DIN\s*51130|EN\s*16165|防滑|slip)",
        text,
        re.I,
    )
    if slip_p1:
        std = re.sub(r"\s+", " ", slip_p1.group(1)).strip().upper()
        grade = slip_p1.group(2).upper()
        facts["slipGrade"] = grade
        facts["slipCite"] = f"{std} {grade}"
        add_ev("slipGrade", grade, slip_p1.group(0))
    elif slip_p2:
        grade = slip_p2.group(1).upper()
        ctx = re.sub(r"\s+", " ", slip_p2.group(2)).strip()
        facts["slipGrade"] = grade
        facts["slipCite"] = f"{ctx} {grade}"
        add_ev("slipGrade", grade, slip_p2.group(0))

    # 3. Paint theoretical spreading rate (must stay in `coverage`, NEVER jammed into `packSizeM2`)
    cov_hit = re.search(
        r"(\d+(?:\.\d+)?(?:\s*[-–~至]\s*\d+(?:\.\d+)?)?)\s*(?:m²|m2|㎡|平米|平方米)\s*/\s*(L|升|kg|公斤)(?:\s*/\s*(单遍|遍|层|coat))?",
        text,
        re.I,
    )
    if cov_hit:
        rate_str = re.sub(r"\s+", "", cov_hit.group(1))
        unit_str = cov_hit.group(2)
        coat_str = f"/{cov_hit.group(3)}" if cov_hit.group(3) else ""
        tail = text[cov_hit.end(): cov_hit.end() + 40]
        dft_hit = re.search(r"(\d+(?:\.\d+)?\s*(?:μm|um|微米)(?:干膜)?)", tail, re.I)
        cov_val = f"{rate_str} m²/{unit_str}{coat_str}" + (f" ({dft_hit.group(1)})" if dft_hit else "")
        facts["coverage"] = cov_val
        add_ev("coverage", cov_val, cov_hit.group(0) + (f" {dft_hit.group(1)}" if dft_hit else ""), unit=f"m²/{unit_str}")

    # 4. Pack coverage m² per box/pack — STRICT atomic number + area-unit guard!
    # `(?![0-9.])` prevents regex backtracking ("32 kg" can NEVER backtrack to "3" + "2 kg"!)
    _NUM_ATOM = r"(\d+(?:\.\d+)?)(?![0-9.])"
    _NON_AREA_FOLLOW = r"(?!\s*(?:(?:m²|m2|㎡|平米|平方米|sqm)\s*[/／]\s*(?:kg|公斤|千克|L\b|升)|片|块|张|根|条|支|套|pcs?\b|pieces?|sheets?|tiles?|planks?|kg|公斤|千克|斤|克|g\b|吨|ton|升|公升|L\b|ml|毫升|mm|毫米|cm|厘米|m[³3]|立方))"
    pack_p1 = re.search(
        rf"{_NUM_ATOM}\s*(?:m²|m2|㎡|平米|平方米|sqm)\s*/\s*(?:箱|包|盒|box|pack|carton|ctn)",
        text,
        re.I,
    )
    pack_p2 = re.search(
        rf"(?:每箱面积|每包面积|包装面积|box\s*coverage|pack\s*coverage|m²\s*/\s*box|m2\s*/\s*box|㎡\s*/\s*箱)"
        rf"[^0-9\n]{{0,16}}{_NUM_ATOM}(?:\s*(?:m²|m2|㎡|平米|平方米|sqm)(?!\s*[/／]\s*(?:kg|公斤|千克|L\b|升)))?{_NON_AREA_FOLLOW}",
        text,
        re.I,
    )
    pack_p3 = re.search(
        rf"(?:每箱|每包|每盒|box\s*(?:size|content))[^0-9\n]{{0,16}}{_NUM_ATOM}\s*(?:m²|m2|㎡|平米|平方米|sqm)(?!\s*[/／]\s*(?:kg|公斤|千克|L\b|升))",
        text,
        re.I,
    )
    pack_hit = pack_p1 or pack_p2 or pack_p3
    if pack_hit:
        pv = _parse_positive_float(pack_hit.group(1), max_val=200)
        if pv is not None:
            facts["packSizeM2"] = pv
            facts["packSizeDerived"] = False
            add_ev("packSizeM2", pv, pack_hit.group(0), unit="m²/箱", derived=False)

    # 4b. Piece count per box + SAME-CLAUSE dual-track derived packSizeM2 (never cross-pairs two different SKUs/sentences!)
    _PCS_PAT1 = re.compile(r"(?:每箱|每包|每盒)\s*[:：=约]?\s*(\d{1,3})(?![0-9.])\s*(?:片|块|张|根|条|支|pcs?\b|pieces?|tiles?|planks?)", re.I)
    _PCS_PAT2 = re.compile(r"(\d{1,3})(?![0-9.])\s*(?:片|块|张|根|条|pcs?\b|pieces?|tiles?|planks?)\s*/\s*(?:箱|包|盒|box|pack|carton|ctn)", re.I)
    _DIM_PAT = re.compile(r"(\d{2,4}(?:\.\d+)?)\s*[x×\*]\s*(\d{2,4}(?:\.\d+)?)\s*mm(?![A-Za-z])", re.I)
    _MODEL_MARKER = re.compile(r"(?<![A-Za-z0-9])([A-Za-z0-9]{1,6}[型款号]|型号\s*[A-Za-z0-9\-]+|Model\s+[A-Za-z0-9\-]+|Type\s+[A-Za-z0-9\-]+)", re.I)
    for clause in re.split(r"[\n。；;]+|\.(?:\s+|$)", text):
        pcs_hit = _PCS_PAT1.search(clause) or _PCS_PAT2.search(clause)
        if not pcs_hit:
            continue
        pcs = int(pcs_hit.group(1))
        if not (1 <= pcs <= 500):
            continue
        if "packPiecesPerBox" not in facts:
            facts["packPiecesPerBox"] = pcs
            add_ev("packPiecesPerBox", pcs, pcs_hit.group(0), unit="片/箱")
        # Reject cross-SKU clauses like "A型 600×600 mm，B型每箱4片"
        models_in_clause = {m.group(1).casefold() for m in _MODEL_MARKER.finditer(clause)}
        is_cross_model = len(models_in_clause) >= 2
        is_irregular_or_paint = bool(re.search(r"锁扣|企口|马赛克|网片|涂料|乳胶漆|真石漆|mosaic|click-?lock|paint", clause, re.I))
        if "packSizeM2" not in facts and not is_irregular_or_paint and not is_cross_model:
            dim_hit = _DIM_PAT.search(clause)
            if dim_hit:
                w_mm = _parse_positive_float(dim_hit.group(1), max_val=5000)
                h_mm = _parse_positive_float(dim_hit.group(2), max_val=5000)
                if w_mm and h_mm and w_mm >= 50 and h_mm >= 50:
                    derived = round((w_mm / 1000.0) * (h_mm / 1000.0) * pcs, 4)
                    if 0.05 <= derived <= 200:
                        formula = f"{dim_hit.group(1)}×{dim_hit.group(2)}mm × {pcs}片/箱 = {derived:g} m²"
                        facts["packSizeM2"] = derived
                        facts["packSizeDerived"] = True
                        facts["packSizeFormula"] = formula
                        add_ev("packSizeM2", derived, f"{dim_hit.group(0)} · {pcs_hit.group(0)}", unit="m²/箱", derived=True)
                        break

    # 5. Acoustic NRC — detect BOTH explicit ranges (NRC 0.50–0.70 / 0.50—0.70 / 0.50 to 0.70) AND multiple conflicting values!
    nrc_seen: dict[str, str] = {}
    for rm in re.finditer(r"(?<![A-Za-z0-9])NRC\s*[:=≈≥]?\s*(0\.\d{1,2}|1\.00?)\s*(?:[-–—~至到]|\bto\b)\s*(0\.\d{1,2}|1\.00?)(?![0-9])", text, re.I):
        ctx = re.sub(r"\s+", " ", text[max(0, rm.start() - 12) : min(len(text), rm.end() + 12)]).strip()
        for g in (rm.group(1), rm.group(2)):
            nv = _parse_nrc(g)
            if nv and nv not in nrc_seen:
                nrc_seen[nv] = ctx
    for nm in re.finditer(r"(?<![A-Za-z0-9])NRC\s*[:=≈≥]?\s*(0\.\d{1,2}|1\.00?)(?![0-9])", text, re.I):
        nv = _parse_nrc(nm.group(1))
        if nv and nv not in nrc_seen:
            ctx = text[max(0, nm.start() - 18) : min(len(text), nm.end() + 18)]
            nrc_seen[nv] = re.sub(r"\s+", " ", ctx).strip()
    if len(nrc_seen) == 1:
        only_val, only_quote = next(iter(nrc_seen.items()))
        facts["nrc"] = only_val
        add_ev("nrc", only_val, only_quote)
    elif len(nrc_seen) > 1:
        cands = [{"value": val, "quote": q} for val, q in nrc_seen.items()]
        facts["nrcCandidates"] = cands
        conflicts.append({
            "field": "nrc",
            "values": list(nrc_seen.keys()),
            "candidates": cands,
            "note": f"同一文档存在多个 NRC 值（{' / '.join(nrc_seen.keys())}），可能对应不同厚度或安装构造，须人工核对原件",
        })

    if evidence_items:
        facts["evidenceItems"] = evidence_items
    if conflicts:
        facts["evidenceConflicts"] = conflicts

    return facts


def _apply_verbatim_facts(card: dict, facts: dict[str, Any], source_url: str, *, is_pdf: bool) -> list[str]:
    """Upgrade a card in-place using verbatim facts verified directly from a fetched PDF or webpage."""
    if not facts:
        return []
    upgraded: list[str] = []
    prov = card.setdefault("provenance", {field: _evidence("pending", PENDING) for field in FIELDS})
    tag = "PDF原文核验" if is_pdf else "网页原文核验"

    if facts.get("fireRating"):
        std = facts.get("fireStandard") or ""
        fc, fr = _parse_fire(facts["fireRating"], std)
        if std and std.upper() not in fr.upper():
            fr = f"{fr} ({std})"
        existing_bad = _is_cross_standard_fire_mismatch(str(card.get("fireStandard") or ""), str(card.get("fireRating") or ""))
        if card.get("fireEvidence") != "cited" or existing_bad:
            card["fireClass"] = fc
            card["fireRating"] = fr
            card["fireStandard"] = std or card.get("fireStandard")
            card["fireCite"] = facts["fireCite"]
            card["fireCiteUrl"] = source_url
            card["fireEvidence"] = "cited"
            prov["fireRating"] = _evidence("researched", f"{tag} · {facts['fireCite']}")
            upgraded.append("防火等级(原文核验)")
        else:
            # Verify existing cited fire rating against newly observed verbatim text; downgrade on genuine mismatch
            old_std = re.sub(r"\s+", "", str(card.get("fireStandard") or "")).upper()
            new_std = re.sub(r"\s+", "", std).upper()
            old_fc = card.get("fireClass")
            if (old_std and new_std and old_std == new_std and old_fc != fc) or (
                not existing_bad and old_fc != fc and fc != "unknown" and old_fc != "unknown"
            ):
                card["fireClass"] = "unknown"
                card["fireEvidence"] = "unverified"
                prov["fireRating"] = _evidence("pending", f"防火原文冲突：{card.get('fireRating')} vs {fr}")
                card.setdefault("evidenceConflicts", []).append({
                    "field": "fireRating",
                    "values": [str(card.get("fireRating") or ""), fr],
                    "note": f"已有引证（{card.get('fireRating')}）与新核验原文（{fr}）不一致，已降级待核",
                    "sourceUrl": source_url,
                })

    if facts.get("slipGrade") and card.get("slipEvidence") != "cited":
        sg, sr = _parse_slip(facts["slipGrade"])
        if sg != "unknown":
            card["slipGrade"] = sg
            card["slipRating"] = sr
            card["slipCite"] = facts.get("slipCite")
            card["slipEvidence"] = "cited"
            prov["slipGrade"] = _evidence("researched", f"{tag} · {facts.get('slipCite') or sg}")
            upgraded.append("防滑等级(原文核验)")

    if facts.get("coverage") and not card.get("coverage"):
        card["coverage"] = facts["coverage"]
        prov["coverage"] = _evidence("researched", f"{tag} · {facts['coverage']}")
        upgraded.append("理论涂布率")

    if facts.get("packPiecesPerBox") is not None and card.get("packPiecesPerBox") is None:
        card["packPiecesPerBox"] = facts["packPiecesPerBox"]

    if facts.get("packSizeM2") is not None and card.get("packSizeM2") is None:
        card["packSizeM2"] = facts["packSizeM2"]
        card["packSizeDerived"] = bool(facts.get("packSizeDerived"))
        card["packSizeFormula"] = facts.get("packSizeFormula")
        if card.get("packUnit") in (None, "", PENDING):
            card["packUnit"] = "箱"
        if facts.get("packSizeDerived"):
            prov["packSizeM2"] = _evidence("researched", f"{tag}(推算) · {facts.get('packSizeFormula')}")
            upgraded.append("包装面积(原文推算)")
        else:
            prov["packSizeM2"] = _evidence("researched", f"{tag} · {facts['packSizeM2']} m²/{card['packUnit']}")
            upgraded.append("包装面积")

    existing_nrc_cf = next(
        (cf for cf in (card.get("evidenceConflicts") or []) if isinstance(cf, dict) and cf.get("field") == "nrc"),
        None,
    )
    if facts.get("nrc"):
        new_nrc = facts["nrc"]
        if existing_nrc_cf is not None:
            # Never restore a single NRC once an active conflict exists; accumulate candidate & keep nrc=None
            vals = list(existing_nrc_cf.get("values") or [])
            if new_nrc not in vals:
                vals.append(new_nrc)
                existing_nrc_cf["values"] = vals
                existing_nrc_cf.setdefault("candidates", []).append({"value": new_nrc, "quote": f"{tag} · NRC {new_nrc}"})
                existing_nrc_cf["note"] = f"跨来源存在多个 NRC 值（{' / '.join(vals)}），可能对应不同厚度或安装构造，须人工核对原件"
            card["nrc"] = None
            prov["nrc"] = _evidence("pending", existing_nrc_cf["note"])
        elif card.get("nrc") and str(card.get("nrc")) != str(new_nrc):
            old_nrc = str(card.get("nrc"))
            cf = {
                "field": "nrc",
                "values": [old_nrc, str(new_nrc)],
                "candidates": [
                    {"value": old_nrc, "quote": f"原记录 NRC {old_nrc}"},
                    {"value": str(new_nrc), "quote": f"{tag} · NRC {new_nrc}"},
                ],
                "note": f"跨来源存在多个 NRC 值（{old_nrc} / {new_nrc}），可能对应不同厚度或安装构造，须人工核对原件",
                "sourceUrl": source_url,
            }
            card.setdefault("evidenceConflicts", []).append(cf)
            card["nrc"] = None
            prov["nrc"] = _evidence("pending", cf["note"])
        elif not card.get("nrc"):
            card["nrc"] = new_nrc
            prov["nrc"] = _evidence("researched", f"{tag} · NRC {new_nrc}")
            upgraded.append("吸声 NRC")

    if facts.get("evidenceItems"):
        existing_ev = card.setdefault("evidenceItems", [])
        for ev in facts["evidenceItems"]:
            item = {**ev, "sourceUrl": source_url}
            if item not in existing_ev:
                existing_ev.append(item)

    if facts.get("evidenceConflicts"):
        existing_cf = card.setdefault("evidenceConflicts", [])
        for cf in facts["evidenceConflicts"]:
            item = {**cf, "sourceUrl": source_url}
            if item not in existing_cf:
                existing_cf.append(item)
            if cf.get("field") == "nrc":
                # Always downgrade single NRC when document contains conflicting/range values so filter thresholds aren't misled
                card["nrc"] = None
                prov["nrc"] = _evidence("pending", cf.get("note") or "多值冲突待核")

    return upgraded


def verify_pdf_facts_on_card(card: dict, *, deadline_monotonic: float | None = None, pdf_text_cache: dict[str, tuple[list[tuple[int, str]], str]] | None = None) -> list[str]:
    """Inspect a card's verified PDF brochure via pdfplumber (and optional cloud OCR) to upgrade uncited specs."""
    brochure_url = card.get("brochureUrl")
    if not brochure_url:
        return []
    is_pdf = brochure_url.lower().split("?")[0].endswith(".pdf") or any(
        isinstance(s, dict) and s.get("url") == brochure_url and s.get("isPdf")
        for s in card.get("sources") or []
    )
    if not is_pdf:
        return []
    existing_bad_fire = _is_cross_standard_fire_mismatch(
        str(card.get("fireStandard") or ""), str(card.get("fireRating") or "")
    )
    needs_check = (
        card.get("fireEvidence") != "cited"
        or existing_bad_fire
        or (card.get("domain") == "floor" and card.get("slipEvidence") != "cited")
        or card.get("packSizeM2") is None
        or (card.get("domain") == "ceiling" and not card.get("nrc"))
    )
    if not needs_check:
        return []
    if pdf_text_cache is not None and brochure_url in pdf_text_cache:
        pages, method = pdf_text_cache[brochure_url]
    else:
        pages, method = _resolve_pdf_pages(brochure_url, **deadline_options(deadline_monotonic))
        if pdf_text_cache is not None:
            pdf_text_cache[brochure_url] = (pages, method)
    text = "\n".join(txt for _, txt in pages)[:MAX_SNIPPET_CHARS]
    if not text:
        return []
    facts = _extract_verbatim_facts(text, pages=pages, method=method)
    upgraded = _apply_verbatim_facts(card, facts, brochure_url, is_pdf=True)
    # If the card previously held an invalid cross-standard fire citation and verbatim text provided no valid replacement, downgrade it!
    if existing_bad_fire and not facts.get("fireRating"):
        card["fireClass"] = "unknown"
        card["fireEvidence"] = "unverified"
        card.setdefault("provenance", {})["fireRating"] = _evidence("pending", "原防火标准与等级不匹配，且原文未核出有效标准等级，已降级待核")
    return upgraded


def _call_openai_text(prompt: str, timeout: float = 25.0) -> str:
    api_key = os.getenv("OPENAI_API_KEY")
    if not api_key:
        return ""
    model = os.getenv("AURORA_SEARCH_MODEL", "gpt-4.1-mini")
    res = httpx.post(
        "https://api.openai.com/v1/chat/completions",
        headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
        json={
            "model": model,
            "temperature": 0.1,
            "max_tokens": 1800,
            "messages": [
                {"role": "system", "content": "你是建筑选材参数抽取器。只基于用户提供的网页/PDF原文抽取 JSON，严禁编造任何原文未出现的参数、价格或防火等级。"},
                {"role": "user", "content": prompt},
            ],
        },
        timeout=timeout,
    )
    payload = res.raise_for_status().json()
    choices = payload.get("choices") or []
    return str(choices[0].get("message", {}).get("content") or "") if choices else ""


def _call_gemini_text(prompt: str, timeout: float = 25.0) -> str:
    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        return ""
    model = os.getenv("AURORA_GEMINI_SEARCH_MODEL", "gemini-3-flash-preview")
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    res = httpx.post(
        url,
        headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
        json={
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"temperature": 0.1},
        },
        timeout=timeout,
    )
    payload = res.raise_for_status().json()
    candidates = payload.get("candidates") or []
    if not candidates:
        return ""
    parts = candidates[0].get("content", {}).get("parts") or []
    return "\n".join(p.get("text", "") for p in parts if isinstance(p, dict))


def import_material_from_url(raw_url: str, surface: str, cache_dir: Path) -> tuple[dict, dict[str, Any]]:
    """Directly ingest a manufacturer product page or PDF brochure URL into a verified material card."""
    cleaned_url = _clean_url(raw_url)
    if not cleaned_url:
        raise ValueError("仅支持公开可访问的 http/https 官网或 PDF 链接。")

    probe = _probe_url(cleaned_url)
    if not probe.get("ok"):
        raise ValueError(f"链接无法访问或需要登录（HTTP {probe.get('status', 0)}）。")

    final_url = _clean_url(probe.get("finalUrl")) or cleaned_url
    is_pdf = bool(probe.get("isPdf"))
    title = ""
    pdf_pages: list[tuple[int, str]] | None = None
    extract_method = "html"
    if is_pdf:
        pdf_pages, extract_method = _resolve_pdf_pages(final_url, max_pages=8)
        text = "\n".join(txt for _, txt in pdf_pages)[:MAX_SNIPPET_CHARS]
        title = Path(urlsplit(final_url).path).name or "官方技术手册 PDF"
    else:
        title, text = extract_html_text_snippet(final_url)

    facts = _extract_verbatim_facts(text, pages=pdf_pages, method=extract_method)
    host = (urlsplit(final_url).hostname or "").casefold()
    brand = lookup_brand_by_name(host)
    if brand is None and title:
        brand = parse_brief(title).brand

    raw_obj: dict[str, Any] | None = None
    used_provider: str | None = None
    providers = live_providers_available()
    if text and providers:
        surface_zh = SURFACE_ZH.get(surface, "建筑室内")
        doc_kind = "官方 PDF 技术手册/电子样册" if is_pdf else "产品官网/选材网页"
        prompt = (
            f"请严格依据以下抓取自 {final_url}（{doc_kind}，页面标题：{title or '无'}）的原文内容，"
            f"抽取适用于「{surface_zh}」的主推建筑材料产品信息，只输出一个纯 JSON 对象（不要数组、不要解释文字）。\n"
            "字段：name, brand, sku, materialType, materialComposition, spec, thickness, packSizeM2, packUnit, "
            "unitPrice, priceRangeNote, priceCite, fireRating, fireStandard, fireCite, slipGrade, slipCite, nrc, coverage, "
            "colorHex, finishes（若原文列出标准色号/花色则取3-6项，每项含 label, code, color(#RRGGBB), grain, feelNote）, notes。\n"
            "严格禁止编造任何原文未明确出现的参数、价格或防火等级，原文未提及一律填 null。\n\n"
            f"【原文节选】\n{text[:9500]}"
        )
        for prov_name, fn in (("openai", _call_openai_text), ("gemini", _call_gemini_text)):
            if prov_name not in providers:
                continue
            try:
                out_text = fn(prompt, 25.0)
                obj = _extract_json_object(out_text)
                if obj and obj.get("name"):
                    raw_obj = obj
                    used_provider = prov_name
                    break
            except (httpx.HTTPError, ValueError, KeyError, TypeError):
                continue

    if not raw_obj:
        fallback_name = re.sub(r"\.pdf$", "", title, flags=re.I).strip() or f"{host} 建筑材料"
        raw_obj = {
            "name": fallback_name[:120],
            "brand": brand.name if brand else host,
            "notes": f"已从{'PDF 手册' if is_pdf else '网页'}直接抽取原文参数，正式采购前请核对封样报价。",
        }

    # Anchor URLs firmly to the real fetched final_url
    raw_obj["url"] = final_url
    raw_obj["sourceTitle"] = title or raw_obj.get("name")
    if is_pdf:
        raw_obj["brochureUrl"] = final_url
        raw_obj["brochureTitle"] = title or f"{raw_obj.get('brand') or ''} 官方 PDF 手册".strip()
    if raw_obj.get("fireRating"):
        raw_obj["fireCiteUrl"] = final_url
    if raw_obj.get("unitPrice") or raw_obj.get("priceRangeNote"):
        raw_obj["priceSourceUrl"] = final_url

    verified_map = {cleaned_url: probe, final_url: probe}
    checked_at = date.today().isoformat()
    card = _normalize_card(
        raw_obj,
        surface=surface,
        brand=brand,
        verified_map=verified_map,
        citations=[{"url": final_url, "title": title}],
        checked_at=checked_at,
    )
    if not card:
        raise ValueError("未能从该链接提取有效材料信息。")

    upgraded = _apply_verbatim_facts(card, facts, final_url, is_pdf=is_pdf)

    # Persist into manufacturer_cache so local L1 search also hits it immediately
    url_hash = hashlib.sha256(f"v{CACHE_VERSION}|{surface}|{final_url}".encode("utf-8")).hexdigest()[:16]
    cache_key = f"{surface}-url-{url_hash}"
    _write_cache_entry(cache_dir, cache_key, {
        "version": CACHE_VERSION,
        "created_at": time.time(),
        "checked_at": checked_at,
        "brief": final_url,
        "brand_id": brand.id if brand else None,
        "surface": surface,
        "provider": used_provider or "verbatim",
        "search_queries": [final_url],
        "verified_url_count": 1,
        "dropped_url_count": 0,
        "items": [card],
    })

    meta = {
        "ok": True,
        "url": final_url,
        "isPdf": is_pdf,
        "textLength": len(text),
        "provider": used_provider or "verbatim",
        "verbatimUpgraded": upgraded,
        "checkedAt": checked_at,
    }
    return card, meta


def search_manufacturer_live(
    brief: str,
    surface: str,
    cache_dir: Path,
    *,
    limit: int = 5,
    refresh: bool = False,
    ttl: int = DEFAULT_CACHE_TTL,
    deadline_monotonic: float | None = None,
) -> dict[str, Any]:
    """Run v2 L2 live multi-source manufacturer search with real HTTP URL verification & persistent cache."""
    cleaned = (brief or "").strip()
    if not cleaned:
        return {"items": [], "cacheHit": False, "provider": None, "searchQueries": [], "error": None}

    parsed = parse_brief(cleaned)
    key = _cache_key(cleaned, surface, parsed.brand, parsed.residual)
    if not refresh:
        cached = _read_cache_entry(cache_dir, key, ttl=ttl)
        if cached is not None:
            return {
                "items": cached["items"][:limit],
                "cacheHit": True,
                "provider": cached.get("provider"),
                "searchQueries": cached.get("search_queries", []),
                "checkedAt": cached.get("checked_at"),
                "verifiedUrlCount": cached.get("verified_url_count", 0),
                "droppedUrlCount": cached.get("dropped_url_count", 0),
                "error": None,
            }

    providers = live_providers_available()
    if not providers:
        return {
            "items": [],
            "cacheHit": False,
            "provider": None,
            "searchQueries": [],
            "reason": "no_provider_key",
            "error": "未检测到 OPENAI_API_KEY 或 GEMINI_API_KEY，无法执行多源联网检索（可使用本地 L1 / 4 节点免费 EPD 检索）。",
        }

    prompt = _build_prompt(cleaned, surface, parsed.brand, parsed.residual, limit)
    timeout = float(os.getenv("AURORA_LIVE_SEARCH_TIMEOUT", str(DEFAULT_TIMEOUT)))
    checked_at = date.today().isoformat()

    raw_items: list[dict] = []
    citations: list[dict[str, str]] = []
    queries: list[str] = []
    used_provider: str | None = None
    last_error: str | None = None

    reason = "provider_error"
    deadline_args = deadline_options(deadline_monotonic)
    llm_dispatch = {"openai": _call_openai, "gemini": _call_gemini}
    for provider_name in providers:
        try:
            text, cites, qs = bounded_call(
                deadline_monotonic, llm_dispatch[provider_name], prompt, step_timeout(timeout, deadline_monotonic))
            rows = _extract_json_array(text)
            if rows:
                raw_items, citations, queries = rows, cites, qs
                used_provider = provider_name
                break
            last_error = f"{provider_name} 未返回可解析的结构化产品列表"
        except (httpx.HTTPError, TimeoutError, ValueError, KeyError, TypeError) as exc:
            reason = provider_reason(exc)
            last_error = f"{provider_name} 联网检索失败：{type(exc).__name__}"
            continue

    candidate_urls = _collect_candidate_urls(raw_items, citations, parsed.brand)
    verified_map = verify_urls(candidate_urls, **deadline_args)
    verified_ok = sum(1 for v in verified_map.values() if v.get("ok"))
    dropped_bad = sum(1 for v in verified_map.values() if not v.get("ok"))

    normalized: list[dict] = []
    seen_ids: set[str] = set()
    pdf_text_cache: dict[str, tuple[list[tuple[int, str]], str]] = {}
    for row in raw_items:
        c = _normalize_card(
            row,
            surface=surface,
            brand=parsed.brand,
            verified_map=verified_map,
            citations=citations,
            checked_at=checked_at,
        )
        if c and c["id"] not in seen_ids:
            if os.getenv("AURORA_SKIP_URL_VERIFY") != "1" and (deadline_monotonic is None or time.monotonic() < deadline_monotonic):
                checked = deepcopy(c)
                try:
                    bounded_call(deadline_monotonic, verify_pdf_facts_on_card, checked,
                                 pdf_text_cache=pdf_text_cache, **deadline_args)
                    c = checked
                except TimeoutError:
                    pass
            seen_ids.add(c["id"])
            normalized.append(c)

    expired = deadline_monotonic is not None and time.monotonic() >= deadline_monotonic
    if normalized and not expired:
        entry = {
            "version": CACHE_VERSION,
            "created_at": time.time(),
            "checked_at": checked_at,
            "brief": cleaned,
            "brand_id": parsed.brand.id if parsed.brand else None,
            "surface": surface,
            "provider": used_provider,
            "search_queries": queries,
            "verified_url_count": verified_ok,
            "dropped_url_count": dropped_bad,
            "items": normalized,
        }
        _write_cache_entry(cache_dir, key, entry)

    return {
        "items": normalized[:limit],
        "cacheHit": False,
        "provider": used_provider,
        "searchQueries": queries,
        "checkedAt": checked_at,
        "verifiedUrlCount": verified_ok,
        "droppedUrlCount": dropped_bad,
        "reason": "deadline_exceeded" if expired else None if normalized or used_provider else reason,
        "error": None if normalized else (last_error or "未检索到匹配的公开产品规格。"),
    }


def enrich_material_card(card: dict, cache_dir: Path | None) -> tuple[dict, dict[str, Any]]:
    """Fill missing boxes (price range, cited fire/slip rating, colorways, PDF brochure) on ANY existing card."""
    providers = live_providers_available()
    if not providers:
        return card, {"ok": False, "provider": None, "filled": [], "error": "未配置联网搜索 API Key"}

    prompt = _build_enrich_prompt(card)
    timeout = float(os.getenv("AURORA_LIVE_SEARCH_TIMEOUT", str(DEFAULT_TIMEOUT)))
    checked_at = date.today().isoformat()
    brand = lookup_brand_by_name(card.get("brand"))

    raw_obj: dict | None = None
    citations: list[dict[str, str]] = []
    used_provider: str | None = None
    last_error: str | None = None

    dispatch = {"openai": _call_openai, "gemini": _call_gemini}
    for provider_name in [p for p in ("openai", "gemini") if p in providers]:
        try:
            text, cites, _ = dispatch[provider_name](prompt, timeout)
            obj = _extract_json_object(text)
            if obj:
                raw_obj, citations, used_provider = obj, cites, provider_name
                break
            last_error = f"{provider_name} 未返回可解析的补全对象"
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            last_error = f"{provider_name} 补全失败：{type(exc).__name__}"
            continue

    if not raw_obj:
        return card, {"ok": False, "provider": None, "filled": [], "error": last_error or "未检索到可补全的公开资料"}

    candidate_urls = _collect_candidate_urls([raw_obj], citations, brand)
    verified_map = verify_urls(candidate_urls)

    # Normalize via the exact same strict anti-hallucination validator!
    synth_raw = {
        "name": card["name"],
        "brand": card.get("brand") or "",
        "sku": card.get("sku") or "",
        "materialType": card.get("materialType") or "",
        **raw_obj,
    }
    for field in ("spec", "coverage", "packSizeM2"):
        if card.get(field) not in (None, "", PENDING):
            synth_raw[field] = card[field]
    norm = _normalize_card(
        synth_raw,
        surface=card["domain"],
        brand=brand,
        verified_map=verified_map,
        citations=citations,
        checked_at=checked_at,
    )
    if not norm:
        return card, {"ok": False, "provider": used_provider, "filled": [], "error": "补全结果未通过字段校验"}
    if os.getenv("AURORA_SKIP_URL_VERIFY") != "1":
        verify_pdf_facts_on_card(norm)

    updated = deepcopy(card)
    prov = updated.setdefault("provenance", {field: _evidence("pending", PENDING) for field in FIELDS})
    filled: list[str] = []

    def fill_if_missing(field: str, label: str, empty_vals=(None, "", PENDING, "unknown")):
        if updated.get(field) in empty_vals and norm.get(field) not in empty_vals:
            updated[field] = norm[field]
            if field in prov and field in norm["provenance"]:
                prov[field] = norm["provenance"][field]
            filled.append(label)

    fill_if_missing("materialComposition", "材质构成")
    fill_if_missing("spec", "规格尺寸")
    fill_if_missing("thickness", "厚度")
    fill_if_missing("packSizeM2", "包装面积")
    if updated.get("packSizeM2") is not None and updated.get("packUnit") in (None, "", PENDING):
        updated["packUnit"] = norm["packUnit"]
    fill_if_missing("nrc", "吸声 NRC")
    fill_if_missing("coverage", "理论涂布率")

    if norm.get("priceQuotes") and not updated.get("priceQuotes"):
        updated["priceQuotes"] = norm["priceQuotes"]
        filled.append("公开报价记录")

    # Price range & exact unit price (only fill if missing)
    if updated.get("unitPrice") is None and norm.get("unitPrice") is not None:
        updated["unitPrice"] = norm["unitPrice"]
        updated["priceBasis"] = norm["priceBasis"]
        prov["unitPrice"] = norm["provenance"]["unitPrice"]
        filled.append("公开参考单价")
    if not updated.get("priceRangeNote") and norm.get("priceRangeNote"):
        updated["priceRangeNote"] = norm["priceRangeNote"]
        updated["priceSourceUrl"] = norm.get("priceSourceUrl")
        if updated.get("unitPrice") is None:
            updated["priceBasis"] = f"参考区间 · {norm['priceRangeNote']}"
            prov["unitPrice"] = norm["provenance"]["unitPrice"]
        filled.append("参考价区间")

    # Fire rating: upgrade if newly explicitly cited, or fill if previously unknown
    if norm.get("fireEvidence") == "cited" and updated.get("fireEvidence") != "cited":
        updated["fireClass"] = norm["fireClass"]
        updated["fireRating"] = norm["fireRating"]
        updated["fireStandard"] = norm.get("fireStandard")
        updated["fireCite"] = norm.get("fireCite")
        updated["fireCiteUrl"] = norm.get("fireCiteUrl")
        updated["fireEvidence"] = "cited"
        prov["fireRating"] = norm["provenance"]["fireRating"]
        filled.append("防火等级(明确引用)")
    elif updated.get("fireRating") in (None, "", PENDING) and norm.get("fireRating") not in (None, "", PENDING):
        updated["fireClass"] = norm["fireClass"]
        updated["fireRating"] = norm["fireRating"]
        updated["fireEvidence"] = norm["fireEvidence"]
        updated["fireCite"] = norm.get("fireCite")
        prov["fireRating"] = norm["provenance"]["fireRating"]
        filled.append("防火等级")

    # Slip grade: upgrade if explicitly cited or fill if unknown
    if norm.get("slipEvidence") == "cited" and updated.get("slipEvidence") != "cited":
        updated["slipGrade"] = norm["slipGrade"]
        updated["slipRating"] = norm["slipRating"]
        updated["slipCite"] = norm.get("slipCite")
        updated["slipEvidence"] = "cited"
        prov["slipGrade"] = norm["provenance"]["slipGrade"]
        filled.append("防滑等级(明确引用)")
    elif updated.get("slipGrade") in (None, "", "unknown") and norm.get("slipGrade") not in (None, "", "unknown"):
        updated["slipGrade"] = norm["slipGrade"]
        updated["slipRating"] = norm["slipRating"]
        updated["slipEvidence"] = norm["slipEvidence"]
        prov["slipGrade"] = norm["provenance"]["slipGrade"]
        filled.append("防滑等级")

    # Multi-colorway swatches & official PDF brochure
    if norm.get("finishes") and len(norm["finishes"]) > len(updated.get("finishes") or []):
        updated["finishes"] = norm["finishes"]
        filled.append(f"{len(norm['finishes'])}种标准色卡")
    if not updated.get("brochureUrl") and norm.get("brochureUrl"):
        updated["brochureUrl"] = norm["brochureUrl"]
        updated["brochureTitle"] = norm.get("brochureTitle")
        filled.append("官方样册 PDF")

    # Merge verified new sources without duplicates
    existing_urls = {s.get("url") for s in updated.get("sources", []) if isinstance(s, dict)}
    for s in norm.get("sources", []):
        if s.get("url") and s["url"] not in existing_urls:
            updated.setdefault("sources", []).append(s)
            existing_urls.add(s["url"])
    if not updated.get("sourceUrl") and updated.get("sources"):
        first_url = next((s.get("url") for s in updated["sources"] if isinstance(s, dict) and s.get("url")), None)
        if first_url:
            updated["sourceUrl"] = first_url
            prov["sourceUrl"] = _evidence("researched", first_url)

    # Also write enriched snapshot to cache dir so future lookups benefit
    if cache_dir is not None:
        save_enriched_snapshot(cache_dir, updated, used_provider)

    return updated, {
        "ok": True,
        "provider": used_provider,
        "filled": filled,
        "verifiedUrls": sum(1 for v in verified_map.values() if v.get("ok")),
        "error": None,
    }


def save_enriched_snapshot(cache_dir: Path, card: dict, provider: str | None):
    _write_cache_entry(cache_dir, f"enrich-{card['id']}", {
        "version": CACHE_VERSION, "created_at": time.time(), "checked_at": date.today().isoformat(),
        "provider": provider, "items": [card],
    })


def _line_has_amount(line, amount):
    nums = re.findall(r"(?<![\d.])\d+(?:\.\d+)?(?![\d.])", line.replace(",", ""))
    return any(float(n) == amount for n in nums)


def harvest_live_prices(query_or_card: str | dict, surface: str, cache_dir: Path, *,
                        db_path: Path | None = None, workspace: str = "poc", refresh: bool = False,
                        deadline_monotonic: float | None = None) -> dict:
    """Search and persist separately from the shared manufacturer catalog."""
    target = query_or_card if isinstance(query_or_card, dict) else {}
    identity = {k: target.get(k) for k in ("id", "brand", "sku", "name", "spec", "coverage", "packSizeM2")} if target else query_or_card
    subject = json.dumps(identity, ensure_ascii=False, sort_keys=True)
    key = "price-hunt-" + hashlib.sha1(f"{workspace}|{surface}|{subject}".encode()).hexdigest()
    result = {"quotes": [], "addedCount": 0, "meta": {"cacheHit": False, "provider": None, "error": None}}
    cache_dir = Path(cache_dir)
    if not refresh:
        cached = _read_cache_entry(cache_dir, key, PRICE_CACHE_TTL)
        if cached:
            result["quotes"] = cached["items"]
            result["meta"].update(cacheHit=True, provider=cached.get("provider"))
            # Cache can outlive a rebuilt database.
            if db_path:
                for q in cached["items"]:
                    result["addedCount"] += record_price_evidence(db_path, workspace, target or q["matchedCard"], q)
            return result
    prompt = (
        f"Track B 公开材价取证。查找适用于{surface}的产品：{subject}。按品牌、SKU、规格逐一核对。"
        "检索品牌价目表/pricelist、kinpan.com、jinshengji.com、jc001.cn、bmlink.com、to8to.com、jia.com、"
        "公开电商旗舰店SKU页，以及政府采购中标结果公告 标的 单价 规格。仅用免登录页面。"
        "返回最多8条纯JSON数组，每条含 brand,name,sku,spec,rawAmount,rawUnit(m2/sheet/piece/pack/bucket/L),"
        "currency,priceLowM2,priceHighM2,scope(material_only/with_subframe/installed),taxMode(included/excluded/unknown),"
        "region,sourceLabel,sourceUrl,verbatimPriceLine。逐字复制含人民币价格及单位的原文。区间未知填null，"
        "禁止推测币种、单价、包装量或商品身份。无实证返回[]。"
    )
    timeout = float(os.getenv("AURORA_LIVE_SEARCH_TIMEOUT", str(DEFAULT_TIMEOUT)))
    providers = live_providers_available()
    for provider in providers:
        try:
            call = {"openai": _call_openai, "gemini": _call_gemini}[provider]
            output, _, _ = bounded_call(deadline_monotonic, call, prompt, step_timeout(timeout, deadline_monotonic))
            rows = _extract_json_array(output)[:8]
        except (httpx.HTTPError, TimeoutError, ValueError, TypeError, KeyError) as exc:
            result["meta"]["reason"] = provider_reason(exc)
            result["meta"]["error"] = f"{provider} 检索失败：{type(exc).__name__}"
            continue
        probes = verify_urls(list(dict.fromkeys(u for row in rows if (u := _clean_url(row.get("sourceUrl"))))),
                             **deadline_options(deadline_monotonic))
        for row in rows:
            if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
                result["meta"]["reason"] = "deadline_exceeded"
                return result
            url = _clean_url(row.get("sourceUrl"))
            probe = probes.get(url) or {}
            if not probe.get("ok") or probe.get("status") not in (200, 206):
                continue
            line = _clean_text(row.get("verbatimPriceLine"), 600)
            name = _clean_text(row.get("name"), 140)
            brand = _clean_text(row.get("brand"), 80)
            sku = _clean_text(row.get("sku"), 100)
            spec = _clean_text(row.get("spec"), 160)
            if not all((name, brand, spec, line, row.get("sourceLabel"))) or not url:
                continue
            if target:
                if brand_slug(brand) != brand_slug(target.get("brand")):
                    continue
                wanted = str(target.get("sku") or "").casefold()
                if sku and wanted and sku.casefold() != wanted:
                    continue
                if not (wanted and (wanted == sku.casefold() or wanted in name.casefold()) or
                        name.casefold() == str(target.get("name") or "").casefold()):
                    continue
            elif not sku:
                sku = name
            matched = target or dict(brand=brand, name=name, sku=sku, spec=spec, domain=surface,
                                     coverage=row.get("coverage"), packSizeM2=row.get("packSizeM2"))
            amount = _parse_positive_float(row.get("rawAmount"), max_val=1000000)
            if not amount or not _line_has_amount(line, amount) or re.search(r"HK\$|US\$|[$€£]|港[币元幣]|美元|日元", line, re.I):
                continue
            if not row.get("currency") and not re.search(r"人民币|CNY|RMB|[¥￥元]", line, re.I):
                continue
            if row.get("scope") not in ("material_only", "with_subframe", "installed"):
                continue
            if row.get("taxMode") not in ("unknown", "included", "excluded"):
                continue
            q = {k: row.get(k) for k in ("rawUnit", "priceLowM2", "priceHighM2", "scope", "taxMode", "region", "priceKind")}
            q.update(brand=brand, name=name, sku=sku, spec=spec, rawAmount=amount, currency=row.get("currency") or "CNY",
                     sourceLabel=_clean_text(row["sourceLabel"], 160), sourceUrl=probe.get("finalUrl") or url,
                     quotedOn=row.get("quotedOn") or date.today().isoformat(), verbatimPriceLine=line, note=spec)
            normalized = convert_quote_to_m2(q, matched)
            if not normalized or not convert_quote_to_m2(dict(q, verbatimPriceLine=spec), matched):
                continue
            # Keep explicit comparable ranges only. Ignore endpoints absent from the quoted line.
            for field in ("priceLowM2", "priceHighM2"):
                val = _parse_positive_float(q[field], max_val=1000000)
                if normalized["formulaNote"] or not val or not _line_has_amount(line, val):
                    q[field] = None
            q.update(normalized)
            if not target:
                q["matchedCard"] = matched
            if q not in result["quotes"]:
                if db_path:
                    result["addedCount"] += record_price_evidence(db_path, workspace, matched, q)
                result["quotes"].append(q)
        if result["quotes"]:
            result["meta"].update(provider=provider, error=None, reason=None)
            _write_cache_entry(cache_dir, key, dict(version=CACHE_VERSION, created_at=time.time(),
                               provider=provider, items=result["quotes"]))
            return result
    if not providers:
        result["meta"].update(error="未配置联网搜索 API Key", reason="no_provider_key")
    return result

