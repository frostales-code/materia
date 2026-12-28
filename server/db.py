"""Workspace-scoped SQLite storage with immutable revision history."""
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4


COLLECTIONS = {"materials", "suppliers", "sources", "quotes", "projects", "documents", "drawings", "estimates", "comparisons", "workbenches", "poc_studies"}


def now():
    return datetime.now(timezone.utc).isoformat()


class Conflict(Exception):
    pass


class Store:
    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "materials.sqlite3"
        with self.connect() as conn:
            conn.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS entities (
                    workspace TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL,
                    revision INTEGER NOT NULL, payload TEXT NOT NULL,
                    PRIMARY KEY (workspace, collection, id));
                CREATE TABLE IF NOT EXISTS versions (
                    workspace TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL,
                    revision INTEGER NOT NULL, payload TEXT NOT NULL,
                    PRIMARY KEY (workspace, collection, id, revision));
                CREATE TABLE IF NOT EXISTS audit (
                    sequence INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL,
                    at TEXT NOT NULL, action TEXT NOT NULL, collection TEXT NOT NULL,
                    entity_id TEXT NOT NULL, detail TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS initialized (workspace TEXT PRIMARY KEY);
            """)

    @contextmanager
    def connect(self):
        conn = sqlite3.connect(self.path, timeout=15)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def list(self, workspace, collection):
        with self.connect() as conn:
            return [json.loads(r[0]) for r in conn.execute(
                "SELECT payload FROM entities WHERE workspace=? AND collection=? ORDER BY rowid",
                (workspace, collection))]

    def get(self, workspace, collection, entity_id, revision=None):
        query = "SELECT payload FROM entities WHERE workspace=? AND collection=? AND id=?"
        params = (workspace, collection, entity_id)
        if revision is not None:
            query = "SELECT payload FROM versions WHERE workspace=? AND collection=? AND id=? AND revision=?"
            params += (revision,)
        with self.connect() as conn:
            row = conn.execute(query, params).fetchone()
        return json.loads(row[0]) if row else None

    def write(self, workspace, collection, data, entity_id=None, expected_revision=None, action="update"):
        seed_connection = getattr(self, "_seed_connection", None)
        if seed_connection is not None:
            return self._write(seed_connection, workspace, collection, data, entity_id, expected_revision, action)
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            return self._write(conn, workspace, collection, data, entity_id, expected_revision, action)

    def write_many(self, workspace, operations):
        """Commit dependent entity changes together or roll them all back."""
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            return [self._write(conn, workspace, **operation) for operation in operations]

    def _write(self, conn, workspace, collection, data, entity_id=None, expected_revision=None, action="update"):
        if collection not in COLLECTIONS:
            raise ValueError("Unknown collection")
        timestamp = now()
        if entity_id:
            row = conn.execute("SELECT revision,payload FROM entities WHERE workspace=? AND collection=? AND id=?",
                               (workspace, collection, entity_id)).fetchone()
            if row is None:
                raise KeyError(entity_id)
            if expected_revision != row["revision"]:
                raise Conflict("内容已变更，请刷新后重试。")
            previous = json.loads(row["payload"])
            record = {**previous, **data, "id": entity_id, "revision": row["revision"] + 1,
                      "created_at": previous["created_at"], "updated_at": timestamp}
        else:
            record = {**data, "id": uuid4().hex, "revision": 1, "created_at": timestamp, "updated_at": timestamp}
            action = "create"
        record.pop("expected_revision", None)
        payload = json.dumps(record, ensure_ascii=False)
        conn.execute("INSERT INTO entities VALUES(?,?,?,?,?) ON CONFLICT(workspace,collection,id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload",
                     (workspace, collection, record["id"], record["revision"], payload))
        conn.execute("INSERT INTO versions VALUES(?,?,?,?,?)",
                     (workspace, collection, record["id"], record["revision"], payload))
        conn.execute("INSERT INTO audit(workspace,at,action,collection,entity_id,detail) VALUES(?,?,?,?,?,?)",
                     (workspace, timestamp, action, collection, record["id"],
                      json.dumps({"revision": record["revision"]}, ensure_ascii=False)))
        return record

    def audit(self, workspace):
        with self.connect() as conn:
            return [dict(r) for r in conn.execute(
                "SELECT at,action,collection,entity_id,detail FROM audit WHERE workspace=? ORDER BY sequence DESC LIMIT 200",
                (workspace,))]

    def initialize_demo(self):
        # The marker is separate from current entity counts: an edited demo is never reseeded.
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            exists = conn.execute("SELECT 1 FROM initialized WHERE workspace='demo'").fetchone()
            if exists:
                return
            self._seed_connection = conn
            try:
                self._seed_demo()
            finally:
                self._seed_connection = None
            conn.execute("INSERT INTO initialized VALUES('demo')")

    def _seed_demo(self):
        supplier = self.write("demo", "suppliers", {
            "name": "合成样本供应商（非真实厂商）", "roles": ["supplier"], "region": "示例地区",
            "contact": "", "notes": "synthetic：只用于验证流程，不构成采购依据。", "synthetic": True})
        source = self.write("demo", "sources", {
            "name": "合成示例报价表", "url": "", "kind": "manual", "rights": "private_copy",
            "check_interval_days": 30, "last_checked_at": None,
            "notes": "synthetic，无真实网站或厂商证据。", "synthetic": True})
        material = self.write("demo", "materials", {
            "name": "合成样本 · 浅灰哑光地砖", "category": "tile", "sku": "SYN-T600",
            "manufacturer_id": None, "spec": "600×600 mm", "unit": "m2", "pack_size": "1.44",
            "pack_unit": "箱", "coverage_rate": None, "coverage_basis": None, "coat_count": None,
            "color": "暖灰", "notes": "synthetic", "evidence": ["合成样本，无真实厂商证据"], "synthetic": True})
        quote = self.write("demo", "quotes", {
            "material_id": material["id"], "material_revision": material["revision"], "supplier_id": supplier["id"], "source_id": source["id"],
            "document_id": None, "locator": "合成数据，非真实报价", "unit_price": "80.00",
            "price_unit": "m2", "price_kind": "reference", "quoted_on": "2026-10-01",
            "valid_until": "2026-12-31", "currency": "CNY", "region": "示例地区", "moq": "0",
            "tiers": [], "tax_mode": "included", "tax_rate": None, "freight": "0",
            "scope": "material", "status": "approved", "review_note": "合成样本已标记", "synthetic": True})
        supplier_two = self.write("demo", "suppliers", {
            "name": "合成样本供应商 B（非真实厂商）", "roles": ["supplier"], "region": "示例地区",
            "contact": "", "notes": "synthetic，不构成采购依据。", "synthetic": True})
        self.write("demo", "quotes", {**{k: v for k, v in quote.items() if k not in {"id", "revision", "created_at", "updated_at"}},
                                      "supplier_id": supplier_two["id"], "unit_price": "76.00", "moq": "10",
                                      "freight": "100", "locator": "合成可比报价 B"})
        self.write("demo", "quotes", {**{k: v for k, v in quote.items() if k not in {"id", "revision", "created_at", "updated_at"}},
                                      "status": "pending", "unit_price": "70.00", "locator": "合成待审报价"})
        self.write("demo", "quotes", {**{k: v for k, v in quote.items() if k not in {"id", "revision", "created_at", "updated_at"}},
                                      "valid_until": "2026-10-02", "unit_price": "65.00", "locator": "合成过期报价"})
        for name, category, unit, pack, coverage, basis, coats, spec in [
            ("暖白内墙面漆", "paint", "L", "18", "8", "per_coat", 2, "18 L 桶装，覆盖率为合成演示值"),
            ("通用底漆", "paint", "L", "18", "10", "per_coat", 1, "18 L 桶装，需专业确认底面体系"),
            ("普通石膏板", "board", "piece", None, None, None, None, "1200×2400 mm；没有排版数据"),
            ("深灰防滑地砖", "tile", "m2", "1.44", None, None, None, "600×600 mm；防滑性能未核验")]:
            item = self.write("demo", "materials", {
                "name": "合成样本 · " + name, "category": category, "sku": "SYN-" + uuid4().hex[:6],
                "manufacturer_id": None, "spec": spec, "unit": unit, "pack_size": pack,
                "pack_unit": "桶" if category == "paint" else ("张" if category == "board" else "箱"),
                "coverage_rate": coverage, "coverage_basis": basis, "coat_count": coats, "color": "",
                "notes": "synthetic：需按真实资料替换", "evidence": ["合成样本，无真实厂商证据"], "synthetic": True})
            self.write("demo", "quotes", {
                **{k: v for k, v in quote.items() if k not in {"id", "revision", "created_at", "updated_at"}},
                "material_id": item["id"], "material_revision": item["revision"], "price_unit": unit, "unit_price": "25.00",
                "locator": "合成示例单价；不是实际市场价"})
        self.write("demo", "projects", {
            "name": "合成示例 · 咖啡店地面", "region": "示例地区", "budget": "8000",
            "as_of": "2026-10-03", "estimate_mode": "reference", "cost_boundary": "material",
            "synthetic": True, "lines": [{"id": uuid4().hex, "room": "客区", "name": "地面",
                "surface_type": "floor", "material_id": material["id"], "material_revision": material["revision"], "quote_id": quote["id"],
                "quote_revision": quote["revision"], "quantity": "42", "unit": "m2", "waste_rate": "0.08",
                "merge_group": "", "batch": "", "delivery_batch": "", "purchase_override": None,
                "drawing_id": None, "drawing_revision": None, "region_id": None, "notes": "合成净量"}]})
