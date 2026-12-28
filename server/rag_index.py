"""Read-only corpus and disposable, content-addressed retrieval index."""
from __future__ import annotations

import calendar
from collections import Counter
from contextlib import closing
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from functools import lru_cache
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import threading
import time
import unicodedata
from uuid import uuid4
import zlib

import numpy as np
import pdfplumber

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = ROOT / "verification/phase1_samples"
RESOURCES = ROOT / "resources"
FILES = [RESOURCES / name for name in (
    "poc-catalog-v1.json", "verified-pdf-knowledge-v1.json",
    "domestic-official-knowledge-v1.json", "open-knowledge-oekobaudat-v1.json",
    "gov-info-prices-gz-v1.json", "tectonic_catalog_v1.json",
)] + [SAMPLES / "ingested_real_tile_stone_skus_v1.json"]
NO_VALUE = (None, "", "unknown", "待补充", "na")
UNITS = {"m2": "元/m²", "piece": "元/块", "sheet": "元/张", "box": "元/箱"}


def norm(text):
    text = unicodedata.normalize("NFKC", text).casefold()
    return re.sub(r"(?<=\d)\s*[x×*]\s*(?=\d)", "x", text)


def tokens(text):
    for word in re.findall(r"[a-z0-9]+(?:[-._][a-z0-9]+)*|[\u3400-\u9fff]+", norm(text)):
        if word[0] >= "\u3400":
            yield from word
            yield from (word[i:i+2] for i in range(len(word)-1))
        else:
            yield word
            if "-" in word:
                yield from word.split("-")


def dimensions(text):
    for a, b, unit in re.findall(r"(\d{2,5})x(\d{2,5})\s*(cm|mm)?", norm(text)):
        va, vb = int(a), int(b)
        is_implicit_cm = not unit and 15 <= min(va, vb) and max(va, vb) <= 150 and va % 5 == 0 and vb % 5 == 0
        factor = 10 if (unit == "cm" or is_implicit_cm) else 1
        yield "x".join(str(v * factor) for v in sorted([va, vb]))


def _parse_iso_date_strict(value) -> tuple[date | None, bool]:
    """Strict ISO date parser: returns (parsed_date, is_malformed).

    None or blank string -> (None, False).
    Non-string falsy/truthy values (e.g. 0, False, []) -> (None, True) fail-closed.
    Valid YYYY-MM -> (last day of month, False).
    Valid YYYY-MM-DD -> (date, False).
    Any other non-empty string (e.g. '2026/01/31', '2026-02-30', '0000-01') -> (None, True).
    """
    if value is None:
        return None, False
    if isinstance(value, bool) or not isinstance(value, str):
        return None, True
    s = value.strip()
    if not s:
        return None, False
    if re.fullmatch(r"\d{4}-\d{2}", s):
        y, m = int(s[:4]), int(s[5:7])
        if 1 <= y <= 9999 and 1 <= m <= 12:
            return date(y, m, calendar.monthrange(y, m)[1]), False
        return None, True
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        try:
            return date.fromisoformat(s), False
        except ValueError:
            return None, True
    return None, True


def _quote_is_active_on(q: dict, as_of_date: date) -> bool:
    """Fail-closed date window check: quotedOn <= as_of <= validUntil; malformed dates are ineligible."""
    q_on, bad_on = _parse_iso_date_strict(q.get("quotedOn"))
    v_until, bad_until = _parse_iso_date_strict(q.get("validUntil"))
    if bad_on or bad_until:
        return False
    if q_on is not None and q_on > as_of_date:
        return False
    if v_until is not None and v_until < as_of_date:
        return False
    return True


def price_fields(row, as_of):
    """Formal amounts require an active, matching quote. Never promote ledger anchors."""
    as_of_date, bad_as_of = _parse_iso_date_strict(as_of)
    if as_of_date is None or bad_as_of:
        as_of_date = date.today()
    quotes = [item for item in (row.get("priceQuotes") or []) if isinstance(item, dict)]
    amount = row.get("unitPrice")
    active = row.get("activeQuoteId")
    matching = [q for q in quotes if (not active or q.get("id") == active)
                and q.get("amount") is not None and amount is not None
                and Decimal(str(q["amount"])) == Decimal(str(amount))]
    q = max(
        matching or quotes,
        key=lambda v: (_parse_iso_date_strict(v.get("quotedOn"))[0] or date.min, str(v.get("id") or "")),
        default={},
    )
    kind = q.get("priceKind") or row.get("priceKind")
    unit = q.get("priceUnit") or row.get("priceUnit") or row.get("unit")
    if unit in ("块", "元/块", "pcs"):
        unit = "piece"
    if unit in ("m²", "元/m²", "㎡"):
        unit = "m2"
    tier, formal, ref = "unpriced", None, None
    if kind == "gov_info":
        tier, ref = "gov_info", row.get("price", q.get("amount"))
    elif row.get("priceTier") in ("range", "range_only") or kind == "reference_range" or row.get("priceRangeLow"):
        # P1-10: If a ledger exists, derive active range exclusively from eligible non-expired range quotes
        # and bind quote metadata (quotedOn/validUntil/region/taxMode) to the selected range quote.
        if quotes:
            range_quotes = [
                item for item in quotes
                if item.get("priceLow") is not None and item.get("priceHigh") is not None
                and _quote_is_active_on(item, as_of_date)
            ]
            if range_quotes:
                q = max(
                    range_quotes,
                    key=lambda v: (_parse_iso_date_strict(v.get("quotedOn"))[0] or date.min, str(v.get("id") or "")),
                )
                kind = q.get("priceKind") or kind
                unit = q.get("priceUnit") or unit
                if unit in ("块", "元/块", "pcs"):
                    unit = "piece"
                if unit in ("m²", "元/m²", "㎡"):
                    unit = "m2"
                tier = "range_only"
                ref = f"{q.get('priceLow')}–{q.get('priceHigh')}"
        elif row.get("priceRangeLow") is not None and row.get("priceRangeHigh") is not None:
            tier = "range_only"
            ref = f"{row.get('priceRangeLow')}–{row.get('priceRangeHigh')}"
    elif kind in ("manufacturer_list", "wholesale_reference", "public_reference", "retail_reference") or row.get("priceTier") in ("public", "public_reference"):
        tier, ref = "public_reference", q.get("amount", amount)
        # Multiple list prices may be different backings or finishes.
        if not matching and len({item.get("amount") for item in quotes}) > 1:
            ref = None
    elif (matching and row.get("priceTier") == "formal" and kind == "project_quote"
          and not row.get("priceCleared") and q.get("currency") == "CNY" and unit == "m2"
          and q.get("comparableM2") and Decimal(str(amount)) > 0
          and _quote_is_active_on(q, as_of_date)):
        tier, formal = "formal", amount
    if q.get("currency") not in (None, "CNY") or row.get("priceCleared"):
        tier, formal, ref = "unpriced", None, None
    return dict(priceTier=tier, unitPrice=formal, referencePrice=ref, unit=unit,
                moq=q.get("minOrderQty") or row.get("moq"), region=q.get("region") or row.get("region"),
                quotedOn=q.get("quotedOn") or row.get("quotedOn"), validUntil=q.get("validUntil"),
                taxMode=q.get("taxMode") or row.get("taxMode"), priceKind=kind)


@dataclass
class Document:
    id: str
    source: str
    title: str
    text: str
    fields: dict
    page: int | None = None
    start: int | None = None
    end: int | None = None
    header: str = ""

    @property
    def is_pdf(self):
        return self.start is not None

    def search_text(self):
        return " ".join((self.source.replace("_", " ") if self.is_pdf else "",
                         self.header, self.text, *dimensions(self.text)))


def card(row, source, as_of):
    fields = {k: row.get(k) for k in (
        "name", "brand", "sku", "spec", "materialType", "thickness", "packSizeM2",
        "packPiecesPerBox", "packUnit", "fireStandard", "fireRating", "fireEvidence",
        "slipGrade", "slipStandard", "slipRating", "slipEvidence", "slipCite",
        "nrc", "materialComposition", "familyName", "facts",
        "sourceKind", "evidenceConflicts", "provenance",
    )}
    fields.update(price_fields(row, as_of))
    fields["sku"] = fields["sku"] or row.get("code")
    fields["surfaces"] = row.get("uses", [row.get("domain") or row.get("surface")])
    fields["id"] = row["id"]
    text = " · ".join(f"{key}={value}" for key, value in fields.items() if value not in NO_VALUE and value != [])
    # P1-21: Preserve pdfEvidence metadata on fields for citation verification checks without bloating text
    if isinstance(row.get("pdfEvidence"), dict):
        fields["pdfEvidence"] = row["pdfEvidence"]
    return Document(row["id"], source, row["name"], text, fields, row.get("page"))


def structured(path, as_of):
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if "configurations" in data:
        families = {f["id"]: f for f in data["families"]}
        for row in data["configurations"]:
            family = families[row["familyId"]]
            yield card(dict(row, brand=family["manufacturer"], familyName=family["name"],
                            sku=row["id"], materialType=row["material"],
                            facts=" / ".join(f"{f['metric']} {f['value']} {f.get('unit') or ''}" for f in row["facts"])),
                       path.name, as_of)
        for key in ("families", "sources", "standards"):
            for row in data[key]:
                title = row.get("name") or row.get("title") or row["id"]
                yield Document(row["id"], path.name, title, json.dumps(row, ensure_ascii=False), {"metadata": key})
    elif "assemblies" in data:
        # Only use construction descriptions. Design allowances are not quotes.
        for a in data["assemblies"]:
            yield card(dict(id=a["sku_id"], name=a["name"], materialType="构造参考",
                            materialComposition=" / ".join(a["assembly_layers"]), uses=[
                                s for s, term in (("wall", "墙"), ("floor", "地"), ("ceiling", "吊顶")) if term in a["name"]
                            ]), path.name, as_of)
    else:
        for row in data["items"]:
            yield card(row, path.name, as_of)


_TABLE_HEADER_COL_RE = re.compile(
    r"(?:format|size|dimension|thickness|pcs|box|carton|sq\.?\s*m|m²|㎡|kg|pallet|slip|fire|code|sku|item|"
    r"编码|编号|名称|品名|规格|型号|厚度|箱规|每箱|片数|单位|单价|税前|综合价|信息价|防滑|防火)",
    re.I,
)
_SCHEDULE_ROW_RE = re.compile(
    r"(?<!\d)(\d{12,20})\s+((?:(?!\d{12,20}).)+?)\s+(块|片|张|箱|m²|㎡)\s+(\d+\.\d+)(?![\d.])(?!\s*(?:kg|g\b|mm|cm|m\b|%|n\b|mpa))",
    re.I,
)
_GOV_PRICE_HEADER_RE = re.compile(r"信息价|除税信息价|造价管理|信息单价|政府指导价|综合信息价", re.I)
_PROSE_SECTION_RE = re.compile(
    r"^(?:installation|maintenance|cleaning|safety|disclaimer|warranty|notes|施工说明|铺贴说明|注意事项|维护保养)\b",
    re.I,
)
_SCHEDULE_UNIT_MAP = {"块": "piece", "片": "piece", "张": "sheet", "箱": "box", "m²": "m2", "㎡": "m2"}


def _detect_table_header(lines: list[str]) -> str:
    """Detect a column-header line in the top lines of a PDF page for cross-page table inheritance."""
    for ln in lines[:6]:
        cleaned = ln.strip()
        if not cleaned or len(cleaned) > 220:
            continue
        # Skip concrete data rows (long numeric schedule codes or pure price lines)
        if re.search(r"\d{12,}", cleaned):
            continue
        hits = _TABLE_HEADER_COL_RE.findall(cleaned)
        if len(set(h.casefold() for h in hits)) >= 2:
            return cleaned
    return ""


def pdf_chunks(path, *, ocr_runner=None):
    """Table-aware PDF chunker with cross-page header inheritance, multi-column schedule isolation, and OCR bypass (MIC-229)."""
    active_table_header = ""
    with pdfplumber.open(path) as pdf:
        for page in pdf.pages:
            raw_text = page.extract_text() or ""
            lines = [ln for ln in raw_text.splitlines() if ln.strip()]
            number = page.page_number
            prefix = f"{path.stem}:{number}"

            if not lines:
                # Scanned / image-only page: never silently drop; route through explicit OCR review bypass
                ocr_text = ""
                if callable(ocr_runner):
                    try:
                        ocr_text = str(ocr_runner(path, number, page) or "").strip()
                    except Exception:
                        ocr_text = ""
                page.close()
                ocr_lines = [ln.strip() for ln in ocr_text.splitlines() if ln.strip()]
                inherited = active_table_header
                if ocr_lines:
                    yield Document(
                        f"{prefix}:ocr:1",
                        path.name,
                        path.stem,
                        "\n".join(ocr_lines),
                        {
                            "reviewStatus": "ocr_unverified",
                            "ocrSource": True,
                            "priceTier": "unpriced",
                            "unitPrice": None,
                        },
                        number,
                        1,
                        len(ocr_lines),
                        inherited,
                    )
                else:
                    yield Document(
                        f"{prefix}:scanned:1",
                        path.name,
                        path.stem,
                        f"[扫描页 P.{number} · 无可选文本层，待人工 OCR 复核]",
                        {
                            "reviewStatus": "scanned_review",
                            "ocrSource": True,
                            "priceTier": "unpriced",
                            "unitPrice": None,
                        },
                        number,
                        1,
                        1,
                        inherited,
                    )
                continue

            page.close()
            detected_header = _detect_table_header(lines)
            # P2-03: Reset table header inheritance when a page starts a new non-table prose section
            has_tabular_rows = any(len(re.findall(r"\d+(?:[.,]\d+)?", ln)) >= 2 for ln in lines[:12])
            starts_prose = bool(lines and _PROSE_SECTION_RE.search(lines[0].strip()))
            if detected_header:
                active_table_header = detected_header
                header = "\n".join(lines[:3])
            elif active_table_header and (starts_prose or not has_tabular_rows):
                active_table_header = ""
                header = "\n".join(lines[:3])
            elif active_table_header:
                # Continuation page of a multi-page table: inherit previous table header in searchable header
                top_lines = "\n".join(lines[:3])
                header = f"{active_table_header}\n{top_lines}" if active_table_header not in top_lines else top_lines
            else:
                header = "\n".join(lines[:3])

            for i in range(0, len(lines), 9):
                block = lines[i:i+13]
                if block:
                    fields = {"tableHeaderInherited": True} if (not detected_header and active_table_header) else {}
                    yield Document(f"{prefix}:{i+1}", path.name, path.stem, "\n".join(block), fields,
                                   number, i+1, i+len(block), header)
                if i+13 >= len(lines):
                    break

            is_gz = path.stem.startswith("gz_gov_info")
            is_price_schedule = is_gz or bool(_GOV_PRICE_HEADER_RE.search(header + "\n" + active_table_header))
            if is_price_schedule:
                for i, line in enumerate(lines, 1):
                    for j, m in enumerate(_SCHEDULE_ROW_RE.finditer(line)):
                        code, name, unit, price = m.groups()
                        fields = dict(
                            id=f"{prefix}:{i}.{j}",
                            name=name.strip(),
                            sku=code,
                            priceTier="gov_info",
                            unitPrice=None,
                            unit=_SCHEDULE_UNIT_MAP.get(unit, "m2"),
                            referencePrice=price,
                            region="广州" if is_gz else "",
                            quotedOn="2025-09" if is_gz else "",
                            taxMode="excluded" if is_gz else "unknown",
                        )
                        yield Document(fields["id"], path.name, path.stem, m.group(), fields, number, i, i, header)


class EmbeddingBackend:
    """Pluggable dense embedding interface (MIC-231 / RAG-1).

    Default zero-dependency implementation is `LocalSVD` (`char-tfidf-svd`).
    External/bilingual backends can be selected via `MATERIA_EMBEDDING_BACKEND`
    or `Index(..., embedding_backend=...)` with automatic offline fallback.
    """
    name = "base"
    is_external = False
    vectors: np.ndarray

    def fit(self, texts: list[str]) -> None:  # pragma: no cover - abstract contract
        raise NotImplementedError

    def encode(self, text: str) -> np.ndarray:  # pragma: no cover - abstract contract
        raise NotImplementedError

    def save(self, path: Path) -> None:  # pragma: no cover - abstract contract
        raise NotImplementedError

    def load(self, path: Path) -> None:  # pragma: no cover - abstract contract
        raise NotImplementedError

    def metadata(self) -> dict:
        dims = int(self.vectors.shape[1]) if getattr(self, "vectors", None) is not None and self.vectors.ndim == 2 else 0
        return {"backend": self.name, "dimensions": dims}


class LocalSVD(EmbeddingBackend):
    """Hashed character TF-IDF, seeded randomized truncated SVD, unit-length rows."""
    name = "char-tfidf-svd"
    width = 4096

    def counts(self, text):
        s = " ".join(norm(text).split())
        return Counter(zlib.crc32(s[i:i+n].encode()) % self.width
                       for n in (2, 3, 4) for i in range(len(s)-n+1))

    @staticmethod
    def normalize(x):
        return x / np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-8)

    def fit(self, texts):
        x = np.zeros((len(texts), self.width), np.float32)
        for i, text in enumerate(texts):
            counts = self.counts(text)
            if counts:
                x[i, list(counts)] = list(counts.values())
        self.idf = np.log((len(x)+1) / (1 + np.count_nonzero(x, axis=0))).astype(np.float32) + 1
        x = self.normalize(np.log1p(x) * self.idf)
        rng = np.random.default_rng(731)
        y = x @ rng.standard_normal((self.width, min(112, len(x))), dtype=np.float32)
        basis, _ = np.linalg.qr(x @ (x.T @ y))
        _, _, vt = np.linalg.svd(basis.T @ x, full_matrices=False)
        self.projection = vt[:96].T.copy()
        self.vectors = self.normalize(x @ self.projection)

    def encode(self, text):
        c = self.counts(text)
        if not c:
            return np.zeros(self.projection.shape[1], dtype=np.float32)
        cols = list(c)
        weights = np.log1p(np.array(list(c.values()), dtype=np.float32)) * self.idf[cols]
        return self.normalize(np.einsum("i,ij->j", weights, self.projection[cols])[None, :])[0]

    def save(self, path):
        np.savez(path, idf=self.idf, projection=self.projection, vectors=self.vectors)

    def load(self, path):
        with np.load(path, allow_pickle=False) as data:
            self.idf, self.projection, self.vectors = data["idf"], data["projection"], data["vectors"]


_BILINGUAL_CONCEPTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("concept:terrazzo", ("terrazzo", "水磨石", "无机磨石", "磨石")),
    ("concept:porcelain", ("porcelain", "gres porcellanato", "porcellanato", "通体砖", "玻化砖", "瓷砖", "地砖", "墙砖", "tile", "tiles", "ceramic")),
    ("concept:sintered", ("sintered", "dekton", "neolith", "岩板", "烧结石")),
    ("concept:microcement", ("microcement", "微水泥", "艺术微水泥")),
    ("concept:mineral_wool", ("mineral wool", "mineral fiber", "矿棉", "矿棉板", "岩棉", "rockfon", "armstrong", "knauf", "sonar", "tavola")),
    ("concept:acoustic", ("acoustic", "sound absorption", "吸音", "吸声", "降噪", "nrc")),
    ("concept:slip", ("slip", "antislip", "anti-slip", "防滑", "din 51130", "dcof", "ptv", "r9", "r10", "r11", "r12", "r13")),
    ("concept:fire", ("fire", "flammability", "combustibility", "防火", "燃烧", "不燃", "难燃", "gb 8624", "en 13501", "astm e84", "a1fl", "bfl-s1")),
    ("concept:floor", ("floor", "flooring", "地面", "地砖", "地板", "铺地")),
    ("concept:wall", ("wall", "cladding", "墙面", "墙砖", "护墙", "内墙")),
    ("concept:ceiling", ("ceiling", "baffle", "吊顶", "天花", "顶棚", "格栅")),
    ("concept:packing", ("packing", "box", "carton", "pallet", "scatole", "imballi", "箱规", "包装", "每箱", "片/箱")),
    ("concept:thickness", ("thickness", "spessore", "厚度")),
    ("concept:absorption", ("water absorption", "吸水率", "iso 10545-3")),
    ("concept:density", ("density", "sds", "密度", "g/cm3")),
)


class BilingualConceptSVD(LocalSVD):
    """Zero-dependency bilingual char + architectural-concept hashed TF-IDF SVD (MIC-231 ablation candidate)."""
    name = "bilingual-concept-svd"

    def counts(self, text):
        base = super().counts(text)
        n = norm(text)
        for tag, triggers in _BILINGUAL_CONCEPTS:
            if any(tr in n for tr in triggers):
                bucket = zlib.crc32(tag.encode("utf-8")) % self.width
                base[bucket] += 3
        return base


class OpenAICompatibleEmbeddingBackend(EmbeddingBackend):
    """Pluggable OpenAI-compatible HTTP dense embedding backend (`bge-m3` / `text-embedding-3-small`) with offline SVD fallback."""
    is_external = True

    def __init__(
        self,
        *,
        model: str = "bge-m3",
        api_url: str | None = None,
        api_key: str | None = None,
        timeout: float = 12.0,
        fallback: EmbeddingBackend | None = None,
    ):
        self.model = model
        self.api_url = (api_url or os.getenv("MATERIA_EMBEDDING_URL") or "").strip()
        self.api_key = (api_key or os.getenv("MATERIA_EMBEDDING_API_KEY") or os.getenv("OPENAI_API_KEY") or "").strip()
        self.timeout = timeout
        self._fallback = fallback or LocalSVD()
        self._has_local_fallback = False
        self.fallback_reason: str | None = None
        self.active_fallback = False
        self.name = f"http:{model}"
        self.vectors = np.zeros((0, 0), dtype=np.float32)

    def _request_embeddings(self, texts: list[str], *, expected_dim: int | None = None) -> np.ndarray:
        if not self.api_url:
            raise RuntimeError("MATERIA_EMBEDDING_URL not configured")
        import urllib.request
        payload = json.dumps({"model": self.model, "input": texts}).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(self.api_url, data=payload, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        raw_rows = body.get("data")
        if not isinstance(raw_rows, list) or len(raw_rows) != len(texts):
            raise ValueError(f"Embedding response count mismatch: expected {len(texts)}, got {len(raw_rows) if isinstance(raw_rows, list) else type(raw_rows).__name__}")
        rows = sorted(raw_rows, key=lambda item: item.get("index", 0))
        vecs = [item.get("embedding") for item in rows]
        if any(not isinstance(v, list) or not v for v in vecs):
            raise ValueError("Malformed embedding vector row")
        dim = len(vecs[0])
        if any(len(v) != dim for v in vecs):
            raise ValueError("Inconsistent embedding dimensions in batch response")
        if expected_dim is not None and dim != expected_dim:
            raise ValueError(f"Embedding dimension mismatch: expected {expected_dim}, got {dim}")
        mat = np.array(vecs, dtype=np.float32)
        if mat.ndim != 2 or not np.all(np.isfinite(mat)):
            raise ValueError("Non-finite or invalid-rank embedding matrix")
        return LocalSVD.normalize(mat)

    def _activate_fallback(self, reason: str) -> None:
        self.active_fallback = True
        self.fallback_reason = reason
        if self._has_local_fallback and getattr(self._fallback, "vectors", None) is not None and self._fallback.vectors.size > 0:
            self.vectors = self._fallback.vectors

    def fit(self, texts: list[str]) -> None:
        self._fallback.fit(texts)
        self._has_local_fallback = True
        try:
            self.vectors = self._request_embeddings(texts)
            self.active_fallback = False
            self.fallback_reason = None
        except Exception as exc:
            self._activate_fallback(str(exc))

    def encode(self, text: str) -> np.ndarray:
        if self.active_fallback:
            return self._fallback.encode(text)
        expected_dim = int(self.vectors.shape[1]) if self.vectors.ndim == 2 and self.vectors.shape[1] > 0 else None
        try:
            return self._request_embeddings([text], expected_dim=expected_dim)[0]
        except Exception as exc:
            self._activate_fallback(str(exc))
            if self._has_local_fallback:
                return self._fallback.encode(text)
            return np.zeros(expected_dim or 1, dtype=np.float32)

    def save(self, path: Path) -> None:
        if self.active_fallback:
            self._fallback.save(path)
        else:
            payload = {"vectors": self.vectors, "active_fallback": np.array([0], dtype=np.int8)}
            if self._has_local_fallback:
                payload["fb_idf"] = self._fallback.idf
                payload["fb_projection"] = self._fallback.projection
                payload["fb_vectors"] = self._fallback.vectors
            np.savez(path, **payload)

    def load(self, path: Path) -> None:
        with np.load(path, allow_pickle=False) as data:
            if "idf" in data and "projection" in data:
                self._fallback.load(path)
                self._has_local_fallback = True
                self._activate_fallback(self.fallback_reason or "loaded_local_svd_fallback")
            else:
                if "fb_idf" in data and "fb_projection" in data and "fb_vectors" in data:
                    self._fallback.idf = data["fb_idf"]
                    self._fallback.projection = data["fb_projection"]
                    self._fallback.vectors = data["fb_vectors"]
                    self._has_local_fallback = True
                self.active_fallback = False
                self.vectors = data["vectors"]

    def metadata(self) -> dict:
        meta = super().metadata()
        meta["model"] = self.model
        meta["fallbackActive"] = self.active_fallback
        if self.active_fallback:
            meta["effectiveBackend"] = self._fallback.name
            meta["fallbackReason"] = self.fallback_reason
        return meta


def create_embedding_backend(backend: str | EmbeddingBackend | None = None) -> EmbeddingBackend:
    """Factory for pluggable dense embedding backends with deterministic offline fallback."""
    if isinstance(backend, EmbeddingBackend):
        return backend
    choice = (backend or os.getenv("MATERIA_EMBEDDING_BACKEND") or "char-tfidf-svd").strip().lower()
    if choice in ("", "default", "local", "char-tfidf-svd", "svd"):
        return LocalSVD()
    if choice in ("bilingual", "bilingual-concept-svd"):
        return BilingualConceptSVD()
    if choice in ("bge-m3", "text-embedding-3-small", "http") or choice.startswith("http:"):
        model = choice.split(":", 1)[1] if choice.startswith("http:") else (
            os.getenv("MATERIA_EMBEDDING_MODEL", "bge-m3") if choice == "http" else choice
        )
        return OpenAICompatibleEmbeddingBackend(model=model)
    raise ValueError(f"Unsupported embedding backend: {backend}")


def populate(db, texts):
    db.execute("CREATE VIRTUAL TABLE docs USING fts5(body, tokenize='unicode61 tokenchars ''-._''')")
    db.executemany("INSERT INTO docs(rowid,body) VALUES (?,?)",
                   ((i+1, " ".join(tokens(t))) for i, t in enumerate(texts)))
    db.commit()


def lexical(db, query):
    terms = list(dict.fromkeys(tokens(query)))[:400]
    if not terms:
        return {}
    expr = " OR ".join(f'"{t}"' for t in terms)
    return {i-1: -score for i, score in db.execute("SELECT rowid,bm25(docs) FROM docs WHERE docs MATCH ?", (expr,))}


def digest(paths, as_of):
    h = hashlib.sha256(as_of.encode())
    for p in [Path(__file__), *paths]:
        h.update(p.name.encode())
        h.update(hashlib.sha256(p.read_bytes()).digest())
    return h.hexdigest()


def _term_stats(texts: list[str]) -> tuple[dict[str, int], int]:
    """Compute document-frequency table and total token count for unified overlay BM25 calibration."""
    df: Counter[str] = Counter()
    total_tokens = 0
    for text in texts:
        toks = list(tokens(text))
        total_tokens += len(toks)
        for t in set(toks):
            df[t] += 1
    return dict(df), total_tokens


def _unified_overlay_bm25(
    query: str,
    overlay_texts: list[str],
    *,
    base_n: int,
    base_df: dict[str, int],
    base_total_tokens: int,
    k1: float = 1.2,
    b: float = 0.75,
) -> dict[int, float]:
    """Score overlay docs with Okapi BM25 on the combined (public + overlay) corpus statistics (MIC-228).

    Prevents the 10-30x IDF collapse caused by scoring 1-3 private cards inside an isolated :memory: FTS5 table.
    """
    q_terms = list(dict.fromkeys(tokens(query)))[:400]
    if not q_terms or not overlay_texts:
        return {}
    ov_tok_lists = [list(tokens(t)) for t in overlay_texts]
    ov_df: Counter[str] = Counter()
    ov_total_tokens = 0
    for toks in ov_tok_lists:
        ov_total_tokens += len(toks)
        for t in set(toks):
            ov_df[t] += 1
    n_total = max(1, base_n + len(overlay_texts))
    avgdl = max(1.0, (base_total_tokens + ov_total_tokens) / n_total)
    scores: dict[int, float] = {}
    for idx, toks in enumerate(ov_tok_lists):
        if not toks:
            continue
        tf = Counter(toks)
        dl = len(toks)
        denom_norm = k1 * (1.0 - b + b * (dl / avgdl))
        total = 0.0
        for term in q_terms:
            freq = tf.get(term, 0)
            if freq <= 0:
                continue
            df_t = base_df.get(term, 0) + ov_df.get(term, 0)
            idf = math.log((n_total - df_t + 0.5) / (df_t + 0.5) + 1.0)
            total += idf * (freq * (k1 + 1.0)) / (freq + denom_norm)
        if total > 0:
            scores[idx] = total
    return scores


def _doc_sha256(doc: Document) -> str:
    payload = json.dumps(vars(doc), ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


_PUBLIC_CORPUS_SOURCES: frozenset[str] = frozenset(p.name.lower() for p in FILES)


def _is_private_doc(doc: Document) -> bool:
    """Detect private workspace cards, private PDFs, or formal project quotes (P0-01 / P0-02)."""
    f = doc.fields or {}
    if f.get("isPrivate") or f.get("workspaceOrigin"):
        return True
    src = str(doc.source or "").lower()
    if src.startswith("team") or "private" in src:
        return True
    if f.get("priceTier") == "formal":
        return True
    if f.get("sourceKind") == "team_private" and src not in _PUBLIC_CORPUS_SOURCES:
        return True
    return False


_DELTA_LOCK_GUARD = threading.Lock()
_DELTA_FILE_LOCKS: dict[str, threading.RLock] = {}


def _delta_file_lock(path: Path) -> threading.RLock:
    key = str(path.resolve())
    with _DELTA_LOCK_GUARD:
        lock = _DELTA_FILE_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _DELTA_FILE_LOCKS[key] = lock
        return lock


def _reconcile_doc_for_as_of(doc: Document, as_of: str) -> Document:
    """Re-evaluate persisted/overlay quote dates against index.as_of so expired formal prices never resurrect or leak."""
    if doc.is_pdf or not isinstance(doc.fields, dict):
        return doc
    f = doc.fields
    if f.get("priceTier") not in ("formal", "range_only"):
        return doc
    as_of_date, bad_as_of = _parse_iso_date_strict(as_of)
    if as_of_date is None or bad_as_of:
        as_of_date = date.today()
    if _quote_is_active_on({"quotedOn": f.get("quotedOn"), "validUntil": f.get("validUntil")}, as_of_date):
        return doc
    was_formal = f.get("priceTier") == "formal"
    new_fields = dict(f)
    new_fields["priceTier"] = "unpriced"
    new_fields["unitPrice"] = None
    new_fields["referencePrice"] = None
    # P0-02: Preserve privacy flag even after downgrading an expired formal quote so it never leaves local DLP boundary.
    if was_formal:
        new_fields["isPrivate"] = True
    # Durable-Replay-Expiry: Rebuild serialized text from downgraded fields so stale 'priceTier=formal · unitPrice=...' is scrubbed.
    new_text = " · ".join(
        f"{key}={value}"
        for key, value in new_fields.items()
        if value not in NO_VALUE and value != [] and key not in ("isPrivate", "pdfEvidence")
    )
    return Document(
        id=doc.id,
        source=doc.source,
        title=doc.title,
        text=new_text,
        fields=new_fields,
        page=doc.page,
        start=doc.start,
        end=doc.end,
        header=doc.header,
    )


class Index:
    def __init__(self, root, paths=None, as_of=None, *, embedding_backend: str | EmbeddingBackend | None = None, allow_external_embedding: bool = False):
        self.as_of = as_of or date.today().isoformat()
        paths = paths or [*FILES, *sorted((SAMPLES / "pdfs").glob("*.pdf"))]
        self.dense = create_embedding_backend(embedding_backend)
        base_key = digest(paths, self.as_of)
        backend_slug = re.sub(r"[^a-z0-9_-]+", "_", self.dense.name.lower())
        self.key = base_key if self.dense.name == LocalSVD.name else f"{base_key}-{backend_slug}"
        cache = Path(root) / "rag_index"
        cache.mkdir(parents=True, exist_ok=True)
        target = cache / self.key
        self.hit = target.exists()
        if not self.hit:
            start = time.perf_counter()
            documents = [d for p in paths for d in (pdf_chunks(p) if p.suffix == ".pdf" else structured(p, self.as_of))]
            texts = [d.search_text() for d in documents]
            stage = Path(tempfile.mkdtemp(dir=cache))
            with closing(sqlite3.connect(stage / "index.db")) as db:
                populate(db, texts)
            has_private_base = any(_is_private_doc(d) for d in documents)
            if getattr(self.dense, "is_external", False) and has_private_base and not allow_external_embedding:
                self.dense._fallback.fit(texts)
                self.dense._has_local_fallback = True
                self.dense._activate_fallback("private_base_corpus_dlp_blocked")
            else:
                self.dense.fit(texts)
            self.dense.save(stage / "vectors.npz")
            (stage / "docs.json").write_text(json.dumps(dict(
                docs=[vars(d) for d in documents], buildMs=round((time.perf_counter()-start)*1000, 2)
            ), ensure_ascii=False), encoding="utf8")
            try:
                stage.rename(target)
            except FileExistsError:
                # A concurrent worker published the same immutable snapshot.
                for file in stage.iterdir():
                    file.unlink()
                stage.rmdir()
        self.uri = (target / "index.db").as_uri() + "?mode=ro&immutable=1"
        self._lock = threading.RLock()
        saved = json.loads((target / "docs.json").read_text(encoding="utf8"))
        self.docs = [Document(**d) for d in saved["docs"]]
        self.by_id = {d.id: d for d in self.docs}
        self._base_hashes = {d.id: _doc_sha256(d) for d in self.docs}
        self._base_tok_counters: list[Counter[str]] = []
        self._base_doc_lens: list[int] = []
        base_df: Counter[str] = Counter()
        base_total_tokens = 0
        for d in self.docs:
            toks = list(tokens(d.search_text()))
            c = Counter(toks)
            self._base_tok_counters.append(c)
            self._base_doc_lens.append(len(toks))
            base_total_tokens += len(toks)
            for t in c:
                base_df[t] += 1
        self._base_df = dict(base_df)
        self._base_total_tokens = base_total_tokens
        self._base_idx_by_id = {d.id: i for i, d in enumerate(self.docs)}
        self.dense.load(target / "vectors.npz")
        self._delta_path = cache / "durable_delta.json"
        self._delta_file_lock = _delta_file_lock(self._delta_path)
        self._legacy_delta_path = target / "delta.json"
        self._delta_docs: dict[str, Document] = {}
        self._delta_hashes: dict[str, str] = {}
        self._delta_vectors: dict[str, np.ndarray] = {}
        self._deleted_ids: set[str] = set()
        self._load_delta()
        self.status = dict(contentHash=self.key, cacheHit=self.hit, buildMs=saved["buildMs"], asOf=self.as_of,
                           structuredCards=sum(not d.is_pdf and "metadata" not in d.fields for d in self.docs),
                           pdfChunks=sum(d.is_pdf for d in self.docs),
                           pdfPages=len({(d.source, d.page) for d in self.docs if d.is_pdf}),
                           sources=dict(Counter(d.source for d in self.docs)), fts5=True,
                           deltaDocs=len(self._delta_docs), deletedDocs=len(self._deleted_ids),
                           vector=self.dense.metadata())

    def _encode_for_doc(self, doc: Document, *, allow_external: bool = False) -> np.ndarray | None:
        if getattr(self.dense, "is_external", False) and not getattr(self.dense, "active_fallback", False):
            if _is_private_doc(doc) and not allow_external:
                return None
        return self.dense.encode(doc.search_text())

    def _find_delta_source(self) -> Path | None:
        if self._delta_path.is_file():
            return self._delta_path
        if self._legacy_delta_path.is_file():
            return self._legacy_delta_path
        legacy_candidates = sorted(
            self._delta_path.parent.glob("*/delta.json"),
            key=lambda p: p.stat().st_mtime_ns,
            reverse=True,
        )
        return legacy_candidates[0] if legacy_candidates else None

    def _read_disk_delta_raw(self) -> tuple[set[str], dict[str, Document]]:
        """Read durable delta verbatim without as_of mutation so unrelated writes never destructively downgrade history (P1-16)."""
        src_path = self._find_delta_source()
        if src_path is None:
            return set(), {}
        try:
            raw = json.loads(src_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return set(), {}
        deleted = set(raw.get("deletedIds") or [])
        docs: dict[str, Document] = {}
        for d_dict in raw.get("docs") or []:
            doc = Document(**d_dict)
            docs[doc.id] = doc
            deleted.discard(doc.id)
        return deleted, docs

    def _read_disk_delta(self) -> tuple[set[str], dict[str, Document]]:
        deleted, raw_docs = self._read_disk_delta_raw()
        docs = {did: _reconcile_doc_for_as_of(doc, self.as_of) for did, doc in raw_docs.items()}
        return deleted, docs

    def _load_delta(self) -> None:
        with self._delta_file_lock, self._lock:
            deleted, docs = self._read_disk_delta()
            self._deleted_ids = deleted
            for did in self._deleted_ids:
                self.by_id.pop(did, None)
            for doc in docs.values():
                self._delta_docs[doc.id] = doc
                self._delta_hashes[doc.id] = _doc_sha256(doc)
                vec = self._encode_for_doc(doc, allow_external=False)
                if vec is not None:
                    self._delta_vectors[doc.id] = vec
                self._deleted_ids.discard(doc.id)
                self.by_id[doc.id] = doc

    def _write_delta_atomic(self, deleted_ids: set[str], delta_docs: dict[str, Document]) -> None:
        payload = {
            "deletedIds": sorted(deleted_ids),
            "docs": [vars(d) for d in delta_docs.values()],
        }
        tmp = self._delta_path.parent / f"durable_delta.{uuid4().hex}.tmp"
        try:
            tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self._delta_path)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    def upsert_documents(self, docs: list[Document], *, persist: bool = True, allow_external_embedding: bool = False) -> dict:
        t0 = time.perf_counter()
        raw_by_id = {doc.id: doc for doc in docs}
        reconciled_in = [_reconcile_doc_for_as_of(doc, self.as_of) for doc in docs]
        prepared: list[tuple[Document, str, np.ndarray | None]] = []
        with self._lock:
            snap_delta_hashes = dict(self._delta_hashes)
            snap_deleted = set(self._deleted_ids)
        skipped = 0
        for doc in reconciled_in:
            h = _doc_sha256(doc)
            existing_h = snap_delta_hashes.get(doc.id) or self._base_hashes.get(doc.id)
            if existing_h == h and doc.id not in snap_deleted:
                skipped += 1
                continue
            vec = self._encode_for_doc(doc, allow_external=allow_external_embedding)
            prepared.append((doc, h, vec))

        upserted = 0
        with self._delta_file_lock, self._lock:
            # P1-11/P1-13/P1-16: Apply only THIS call's mutations on top of raw disk state so:
            # (a) deletes made by another Index instance are never resurrected by stale in-memory state, and
            # (b) historical docs in durable storage are never destructively downgraded by a later as_of index writing an unrelated doc.
            if persist:
                disk_deleted, raw_disk_docs = self._read_disk_delta_raw()
                disk_docs_next = dict(raw_disk_docs)
                next_deleted = set(disk_deleted)
                next_docs = {did: _reconcile_doc_for_as_of(d, self.as_of) for did, d in raw_disk_docs.items()}
                next_hashes = {did: _doc_sha256(d) for did, d in next_docs.items()}
                next_vectors = {did: v for did, v in self._delta_vectors.items() if did in next_docs and self._delta_hashes.get(did) == next_hashes.get(did)}
            else:
                disk_docs_next = {}
                next_docs = dict(self._delta_docs)
                next_deleted = set(self._deleted_ids)
                next_hashes = dict(self._delta_hashes)
                next_vectors = dict(self._delta_vectors)
            for doc, h, vec in prepared:
                existing_h = next_hashes.get(doc.id) or self._base_hashes.get(doc.id)
                if existing_h == h and doc.id not in next_deleted:
                    skipped += 1
                    continue
                next_docs[doc.id] = doc
                if persist:
                    disk_docs_next[doc.id] = raw_by_id.get(doc.id, doc)
                next_hashes[doc.id] = h
                if vec is not None:
                    next_vectors[doc.id] = vec
                else:
                    next_vectors.pop(doc.id, None)
                next_deleted.discard(doc.id)
                upserted += 1
            if persist and upserted > 0:
                self._write_delta_atomic(next_deleted, disk_docs_next)
            self._delta_docs = next_docs
            self._delta_hashes = next_hashes
            self._delta_vectors = next_vectors
            self._deleted_ids = next_deleted
            # Sync self.by_id against both deletedIds and active delta docs
            for did in list(self.by_id.keys()):
                if did in self._deleted_ids or (did not in self._base_idx_by_id and did not in self._delta_docs):
                    self.by_id.pop(did, None)
            for did, d_doc in self._delta_docs.items():
                self.by_id[did] = d_doc
            self.status["deltaDocs"] = len(self._delta_docs)
            self.status["deletedDocs"] = len(self._deleted_ids)
            self.status["vector"] = self.dense.metadata()
            delta_count = len(self._delta_docs)

        return {
            "upserted": upserted,
            "skipped": skipped,
            "deltaCount": delta_count,
            "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 2),
        }

    def delete_document(self, doc_id: str, *, persist: bool = True) -> dict:
        t0 = time.perf_counter()
        with self._delta_file_lock, self._lock:
            if persist:
                disk_deleted, raw_disk_docs = self._read_disk_delta_raw()
                disk_docs_next = dict(raw_disk_docs)
                next_deleted = set(disk_deleted)
                removed_delta = disk_docs_next.pop(doc_id, None) is not None or doc_id in self._delta_docs
                next_docs = {did: _reconcile_doc_for_as_of(d, self.as_of) for did, d in disk_docs_next.items()}
                next_hashes = {did: _doc_sha256(d) for did, d in next_docs.items()}
                next_vectors = {did: v for did, v in self._delta_vectors.items() if did in next_docs and self._delta_hashes.get(did) == next_hashes.get(did)}
            else:
                disk_docs_next = {}
                next_docs = dict(self._delta_docs)
                next_deleted = set(self._deleted_ids)
                next_hashes = dict(self._delta_hashes)
                next_vectors = dict(self._delta_vectors)
                removed_delta = next_docs.pop(doc_id, None) is not None
                next_hashes.pop(doc_id, None)
                next_vectors.pop(doc_id, None)
            existed_base = doc_id in self._base_hashes
            if existed_base:
                next_deleted.add(doc_id)
            changed = removed_delta or existed_base
            if persist and changed:
                self._write_delta_atomic(next_deleted, disk_docs_next)
            self._delta_docs = next_docs
            self._delta_hashes = next_hashes
            self._delta_vectors = next_vectors
            self._deleted_ids = next_deleted
            for did in list(self.by_id.keys()):
                if did in self._deleted_ids or (did not in self._base_idx_by_id and did not in self._delta_docs):
                    self.by_id.pop(did, None)
            for did, d_doc in self._delta_docs.items():
                self.by_id[did] = d_doc
            self.status["deltaDocs"] = len(self._delta_docs)
            self.status["deletedDocs"] = len(self._deleted_ids)
        return {
            "deleted": changed,
            "docId": doc_id,
            "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 2),
        }

    def snapshot(self, overlay=()) -> dict:
        with self._lock:
            by_id: dict[str, Document] = dict(self._delta_docs)
            delta_hashes = dict(self._delta_hashes)
            delta_vectors = dict(self._delta_vectors)
            deleted_ids = set(self._deleted_ids)
        for d in overlay or ():
            by_id[d.id] = _reconcile_doc_for_as_of(d, self.as_of)
        eff_overlay = list(by_id.values())
        masked = deleted_ids | set(by_id.keys())
        return {
            "base_docs": self.docs,
            "eff_overlay": eff_overlay,
            "masked": masked,
            "delta_hashes": delta_hashes,
            "delta_vectors": delta_vectors,
            "as_of": self.as_of,
        }

    def effective_overlay(self, overlay) -> tuple[list[Document], set[str]]:
        snap = self.snapshot(overlay)
        return snap["eff_overlay"], snap["masked"]

    def _effective_corpus_bm25(self, query: str, eff_overlay: list[Document], masked: set[str], k1: float = 1.2, b: float = 0.75) -> dict[int, float]:
        q_terms = list(dict.fromkeys(tokens(query)))[:400]
        if not q_terms:
            return {}
        adj_df = dict(self._base_df)
        adj_tokens = self._base_total_tokens
        masked_indices: set[int] = set()
        for did in masked:
            bidx = self._base_idx_by_id.get(did)
            if bidx is not None:
                masked_indices.add(bidx)
                adj_tokens -= self._base_doc_lens[bidx]
                for t in self._base_tok_counters[bidx]:
                    adj_df[t] = max(0, adj_df.get(t, 0) - 1)
        ov_counters: list[Counter[str]] = []
        ov_lens: list[int] = []
        for d in eff_overlay:
            toks = list(tokens(d.search_text()))
            c = Counter(toks)
            ov_counters.append(c)
            ov_lens.append(len(toks))
            adj_tokens += len(toks)
            for t in c:
                adj_df[t] = adj_df.get(t, 0) + 1
        n_total = max(1, (len(self.docs) - len(masked_indices)) + len(eff_overlay))
        avgdl = max(1.0, adj_tokens / n_total)
        idf_map = {
            t: math.log((n_total - adj_df.get(t, 0) + 0.5) / (adj_df.get(t, 0) + 0.5) + 1.0)
            for t in q_terms
        }
        scores: dict[int, float] = {}
        for i, c in enumerate(self._base_tok_counters):
            if i in masked_indices:
                continue
            dl = self._base_doc_lens[i]
            if dl == 0:
                continue
            denom_norm = k1 * (1.0 - b + b * (dl / avgdl))
            total = 0.0
            for t in q_terms:
                freq = c.get(t, 0)
                if freq > 0:
                    total += idf_map[t] * (freq * (k1 + 1.0)) / (freq + denom_norm)
            if total > 0:
                scores[i] = total
        base_len = len(self.docs)
        for j, c in enumerate(ov_counters):
            dl = ov_lens[j]
            if dl == 0:
                continue
            denom_norm = k1 * (1.0 - b + b * (dl / avgdl))
            total = 0.0
            for t in q_terms:
                freq = c.get(t, 0)
                if freq > 0:
                    total += idf_map[t] * (freq * (k1 + 1.0)) / (freq + denom_norm)
            if total > 0:
                scores[base_len + j] = total
        return scores

    def scores(self, query, overlay, mode, *, snapshot: dict | None = None, allow_external_embedding: bool = False):
        bm, vec = {}, {}
        snap = snapshot if snapshot is not None else self.snapshot(overlay)
        eff_overlay = snap["eff_overlay"]
        masked = snap["masked"]
        delta_hashes = snap["delta_hashes"]
        delta_vectors = snap["delta_vectors"]
        if mode != "vector":
            if eff_overlay or masked:
                bm = self._effective_corpus_bm25(query, eff_overlay, masked)
            else:
                with closing(sqlite3.connect(self.uri, uri=True)) as db:
                    bm = lexical(db, query)
        if mode != "bm25":
            def _score_vector_pass() -> tuple[dict[int, float], bool]:
                pass_vec: dict[int, float] = {}
                was_fallback = bool(getattr(self.dense, "active_fallback", False))
                is_ext_live = bool(getattr(self.dense, "is_external", False)) and not was_fallback
                q = self.dense.encode(query)
                if not was_fallback and bool(getattr(self.dense, "active_fallback", False)):
                    return {}, True
                if self.dense.vectors.ndim == 2 and q.shape[0] == self.dense.vectors.shape[1]:
                    sims = np.einsum("ij,j->i", self.dense.vectors, q)
                    pass_vec = {i: float(v) for i, v in enumerate(sims) if v > 0 and self.docs[i].id not in masked}
                for i, d in enumerate(eff_overlay):
                    if is_ext_live and _is_private_doc(d) and not allow_external_embedding:
                        continue
                    doc_h = _doc_sha256(d)
                    dv = delta_vectors.get(d.id) if (delta_hashes.get(d.id) == doc_h and not was_fallback) else None
                    if dv is None or dv.shape != q.shape:
                        dv = self.dense.encode(d.search_text())
                    if not was_fallback and bool(getattr(self.dense, "active_fallback", False)):
                        return {}, True
                    if dv.shape == q.shape:
                        sim = float(dv @ q)
                        if sim > 0:
                            pass_vec[i + len(self.docs)] = sim
                return pass_vec, False

            vec, switched = _score_vector_pass()
            if switched:
                vec, _ = _score_vector_pass()
            self.status["vector"] = self.dense.metadata()
        return bm, vec


_lock = threading.Lock()


@lru_cache(maxsize=3)
def _cached(root, paths, as_of, stamps):
    return Index(root, paths, as_of)


def get_index(root=None, as_of=None):
    root = root or os.getenv("MATERIAL_ALPHA_DATA_DIR") or Path(tempfile.gettempdir()) / "materia"
    paths = (*FILES, *sorted((SAMPLES / "pdfs").glob("*.pdf")))
    stamps = tuple((p.stat().st_mtime_ns, p.stat().st_size) for p in paths)
    with _lock:
        return _cached(root, paths, as_of or date.today().isoformat(), stamps)
