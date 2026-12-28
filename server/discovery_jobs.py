"""Study-local discovery history. Only the coordinator publishes results."""
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from threading import RLock, Thread
from time import monotonic
from typing import Literal
from uuid import UUID, uuid4
from urllib.parse import urlsplit

from fastapi import HTTPException
from pydantic import Field

from .material_discovery import Discovery
from .manufacturer_search import provider_reason


class JobIntent(Discovery):
    budget_seconds: float = Field(default=45, ge=5, le=90)
    auto_add: bool = False
    price_material_id: str | None = Field(default=None, min_length=1, max_length=151)


_lock = RLock()
_active = set()
_io = ThreadPoolExecutor(max_workers=12, thread_name_prefix="discovery-io")
Workspace = Literal["local", "demo"]


def publish(path, job, status, stage, reason=None):
    with _lock:
        job.update(status=status, stage=stage, reason=reason)
        job["meta"].update(status=status, reason=reason)
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(job, ensure_ascii=False), encoding="utf-8")
        temp.replace(path)


def read_job(path):
    with _lock:
        if not path.is_file():
            raise HTTPException(404, "未找到当前研究的搜材任务。")
        job = json.loads(path.read_text(encoding="utf-8"))
        if job["status"] == "running" and path not in _active:
            publish(path, job, "partial" if job["items"] else "failed", "finished", "interrupted")
        return job


def merge_cards(cards):
    seen_ids, seen_specs = set(), set()
    result = []
    for card in cards:
        signature = tuple(str(card.get(k) or "").strip().casefold() for k in ("brand", "name", "spec"))
        if card["id"] in seen_ids or signature in seen_specs:
            continue
        seen_ids.add(card["id"])
        seen_specs.add(signature)
        result.append(card)
    return result


def product_source(card):
    for source in card.get("sources") or []:
        if not isinstance(source, dict) or not isinstance(source.get("url"), str):
            continue
        try:
            url = urlsplit(source["url"])
            if url.scheme not in ("https", "http") or not url.hostname:
                continue
        except ValueError:
            continue
        if card.get("sourceKind") != "web_manufacturer" or (source.get("verified") and url.path.strip("/")):
            return True
    return False


def eligible(card):
    if not all(str(card.get(k) or "").strip() not in ("", "待补充", "待核", "公开厂家") for k in ("brand", "name", "sku")):
        return False
    if card.get("referenceKind") == "category_reference" or str(card.get("referenceBasis") or "").startswith("同类"):
        return False
    kind = card.get("sourceKind")
    if kind == "web_manufacturer":
        # Older cached cards can contain an automatically generated SKU and only a brand homepage.
        if card.get("hasProductSource") is False or card["sku"] == card["id"][-8:].upper():
            return False
    return kind in ("official_catalog", "web_manufacturer", "pdf_knowledge", "open_epd", "team_private") and product_source(card)


def add_routes(router, path, context, default_workspace, local_search, brand_search, price_search, prepare, add_pool):
    base = path + "/discover/jobs"

    def directory(workspace, study_id):
        _, root = context(workspace, study_id)
        folder = root / "discovery-jobs"
        folder.mkdir(exist_ok=True)
        return folder

    def start(intent, workspace, study_id, retry_of=None):
        folder = directory(workspace, study_id)
        now = datetime.now(timezone.utc)
        deadline = monotonic() + intent.budget_seconds
        query = Discovery.model_validate(intent.model_dump(include=set(Discovery.model_fields)))
        local = local_search(query, workspace, study_id, intent.price_material_id)
        jid = uuid4().hex
        file = folder / (jid + ".json")
        items = merge_cards(local)
        job = dict(job_id=jid, createdAt=now.isoformat(), retryOf=retry_of, intent=intent.model_dump(mode="json"),
                   deadlineAt=(now + timedelta(seconds=intent.budget_seconds)).isoformat(),
                   localItems=items, liveItems=[], items=items, autoAddedIds=[], meta={})

        def finish(status, reason=None):
            if intent.auto_add:
                job["autoAddedIds"] = add_pool(workspace, study_id, [c for c in job["items"] if eligible(c)])
            publish(file, job, status, "finished", reason)

        def run():
            futures, reasons = {}, {}
            try:
                if not intent.price_material_id:
                    # Leave time to publish already verified cards after URL/PDF cutoff.
                    futures[_io.submit(brand_search, query, deadline - 0.1)] = "brand"
                if query.hunt_prices or intent.price_material_id:
                    futures[_io.submit(price_search, query, deadline, workspace, study_id, intent.price_material_id)] = "price"
                while futures:
                    done, _ = wait(futures, timeout=max(0, deadline - monotonic()), return_when=FIRST_COMPLETED)
                    if not done:
                        reasons.update((part, "deadline_exceeded") for part in futures.values())
                        break
                    for future in done:
                        part = futures.pop(future)
                        try:
                            response = future.result()
                        except Exception as exc:
                            reasons[part] = provider_reason(exc)
                            continue
                        meta = response if part == "brand" else response["meta"]
                        job["meta"][part] = {k: v for k, v in meta.items() if k != "items"}
                        reasons[part] = meta.get("reason") or ("provider_error" if meta.get("error") else None)
                        if part == "brand":
                            job["liveItems"] = prepare(response["items"], query, workspace, study_id)
                        else:
                            job["meta"]["priceHuntCount"] = len(response["quotes"])
                            if response["quotes"]:
                                job["localItems"] = prepare(job["localItems"], query, workspace, study_id)
                                job["liveItems"] = prepare(job["liveItems"], query, workspace, study_id)
                        job["items"] = merge_cards(job["liveItems"] + job["localItems"])[:query.limit]
                    if futures:
                        publish(file, job, "running", "price" if "price" in futures.values() else "brand")
                reason = reasons.get("brand") or reasons.get("price")
                if reasons.get("price") == "deadline_exceeded" and job["liveItems"] and not reasons.get("brand"):
                    reason = "brand_ok_price_timeout"
                status = "completed" if not reason else "failed"
                if reason and (job["liveItems"] or job["meta"].get("priceHuntCount") or
                               (reason == "deadline_exceeded" and job["localItems"])):
                    status = "partial"
                finish(status, reason)
            except Exception:
                publish(file, job, "partial" if job["liveItems"] else "failed", "finished", "provider_error")
            finally:
                for future in futures:
                    future.cancel()
                with _lock:
                    _active.discard(file)

        if not query.live or not query.brief.strip():
            finish("completed")
            return job
        with _lock:
            publish(file, job, "running", "price" if intent.price_material_id else "brand_price" if query.hunt_prices else "brand")
            initial = deepcopy(job)
            _active.add(file)
            Thread(target=run, name="discovery-" + jid[:8], daemon=True).start()
        return initial

    @router.post(base)
    def create_job(intent: JobIntent, workspace: Workspace = default_workspace, study_id: str = ""):
        return start(intent, workspace, study_id)

    @router.get(base)
    def list_jobs(workspace: Workspace = default_workspace, study_id: str = ""):
        records = (read_job(p) for p in directory(workspace, study_id).glob("*.json"))
        return sorted(records, key=lambda j: j["createdAt"], reverse=True)

    @router.get(base + "/{job_id}")
    def get_job(job_id: UUID, workspace: Workspace = default_workspace, study_id: str = ""):
        return read_job(directory(workspace, study_id) / (job_id.hex + ".json"))

    @router.post(base + "/{job_id}/pool")
    def pool_results(job_id: UUID, workspace: Workspace = default_workspace, study_id: str = ""):
        job = get_job(job_id, workspace, study_id)
        return {"addedIds": add_pool(workspace, study_id, [card for card in job["items"] if eligible(card)])}

    @router.post(base + "/{job_id}/retry")
    def retry_job(job_id: UUID, workspace: Workspace = default_workspace, study_id: str = ""):
        previous = get_job(job_id, workspace, study_id)
        return start(JobIntent.model_validate(previous["intent"]), workspace, study_id, job_id.hex)

