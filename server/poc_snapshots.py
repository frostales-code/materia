"""Optimistic, study-scoped archive snapshots."""

from copy import deepcopy
from uuid import uuid4

from fastapi import HTTPException, Query
from pydantic import Field, StrictBool, StrictStr

from . import poc_canvas
from .db import Conflict, now
from .workbench import Input

LIMIT = 25
COLLECTION = "poc_studies"
# Catalog entries and the pre-upload canvas are dependencies of restored assignments
# and drawing state. They have to travel with the seven editable study fields.
STATE_DEFAULTS = {
    "changes": None,
    "canvas_changes": None,
    "floorplan": None,
    "scale_factor": None,
    "pool_materials": {},
    "pool_floor_selections": {},
    "compare_ids": [],
    "default_canvas_changes": None,
    "catalog_snapshots": {},
    "spatial_catalog": None,
}


class SnapshotEdit(Input):
    expected_revision: int = Field(ge=1, strict=True)
    canvas: StrictBool = False


class SnapshotCreate(SnapshotEdit):
    label: StrictStr = Field(min_length=1, max_length=80)
    note: StrictStr | None = Field(default=None, max_length=300)


def listing(study):
    return [{key: value for key, value in item.items() if key != "state"}
            for item in study.get("snapshots", [])]


def add_routes(router, prefix, store, get, result, workspace_type, default_workspace):
    path = prefix + "/snapshots"

    def check_revision(study, revision):
        if study["revision"] != revision:
            raise Conflict("试算版本已变化，请重开最新版本。")

    def find(study, snapshot_id):
        for snapshot in study.get("snapshots", []):
            if snapshot["id"] == snapshot_id:
                return snapshot
        raise HTTPException(404, "当前研究中找不到此方案快照。")

    def render(study, canvas):
        return result(store, poc_canvas.active(study) if canvas else study)

    def save(workspace, study, updates, canvas, action):
        saved = store.write(workspace, COLLECTION, updates, study["id"], study["revision"], action)
        return render(saved, canvas)

    @router.get(path)
    def read(workspace: workspace_type = default_workspace, study_id: str = ""):
        return {"snapshots": listing(get(workspace, study_id))}

    @router.post(path)
    def create(payload: SnapshotCreate, workspace: workspace_type = default_workspace, study_id: str = ""):
        study = get(workspace, study_id)
        check_revision(study, payload.expected_revision)
        label = payload.label.strip()
        if not label:
            raise HTTPException(422, "请输入方案快照名称。")
        data = render(study, payload.canvas)
        state = {key: deepcopy(study.get(key, default)) for key, default in STATE_DEFAULTS.items()}
        state["source"] = deepcopy(study["source"])
        if "selections" in study:
            state["selections"] = deepcopy(study["selections"])
        snapshot = {
            "id": "snap-" + uuid4().hex[:12],
            "label": label,
            "note": (payload.note or "").strip() or None,
            "created_at": now(),
            "source_revision": study["revision"],
            "state": state,
            "summary": data["spatial_summary"],
        }
        snapshots = [snapshot, *study.get("snapshots", [])][:LIMIT]
        return {**save(workspace, study, {"snapshots": snapshots}, payload.canvas, "poc_snapshot_create"),
                "snapshot": snapshot}

    @router.post(path + "/{snapshot_id}/restore")
    def restore(snapshot_id: str, payload: SnapshotEdit,
                workspace: workspace_type = default_workspace, study_id: str = ""):
        study = get(workspace, study_id)
        check_revision(study, payload.expected_revision)
        snap = find(study, snapshot_id)
        state = deepcopy(snap["state"])
        if "source" not in state and snap.get("source_revision"):
            archived = store.get(workspace, COLLECTION, study["id"], snap["source_revision"])
            if archived and "source" in archived:
                state["source"] = deepcopy(archived["source"])
        render({**study, **state}, payload.canvas)
        return save(workspace, study, state, payload.canvas, "poc_snapshot_restore")

    @router.delete(path + "/{snapshot_id}")
    def delete(snapshot_id: str, expected_revision: int = Query(ge=1), canvas: bool = False,
               workspace: workspace_type = default_workspace, study_id: str = ""):
        study = get(workspace, study_id)
        check_revision(study, expected_revision)
        find(study, snapshot_id)
        remaining = [item for item in study["snapshots"] if item["id"] != snapshot_id]
        return save(workspace, study, {"snapshots": remaining}, canvas, "poc_snapshot_delete")
