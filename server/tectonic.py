"""TectonicLoop FastAPI router integrated into Aurora (Materia) workstation.

Exposes deterministic constructability linting, Zero-LLM Decimal VE costing,
and 2D planar homography seam projection (/api/tectonic/*).
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, model_validator

from .homography_seam import OpeningRectMm, Point2D, project_panel_seams
from .tectonic_state import (
    VisualTectonicZone,
    calculate_zone_cost,
    lint_constructability,
    summarize_project_ve,
)

ROOT = Path(__file__).resolve().parent.parent
RESOURCES_DIR = ROOT / "resources"
TECTONIC_CATALOG_JSON = RESOURCES_DIR / "tectonic_catalog_v1.json"
TECTONIC_SHOWCASE_JSON = RESOURCES_DIR / "tectonic_showcase_v1.json"


class ProjectSeamsRequest(BaseModel):
    image_quad: list[Point2D] = Field(..., min_length=4, max_length=4)
    facade_width_mm: float = Field(7200.0, gt=0)
    facade_height_mm: float = Field(3600.0, gt=0)
    panel_width_mm: float = Field(1200.0, gt=0)
    panel_height_mm: float = Field(2400.0, gt=0)
    openings_mm: list[OpeningRectMm] = Field(default_factory=list)

    @model_validator(mode="after")
    def validate_geometry(self) -> ProjectSeamsRequest:
        if any(not (math.isfinite(p.x) and math.isfinite(p.y)) for p in self.image_quad):
            raise ValueError("image_quad coordinates must be finite numbers.")
        return self


def create_tectonic_router() -> APIRouter:
    router = APIRouter(prefix="/api/tectonic", tags=["tectonic"])

    @router.get("/catalog")
    def api_get_tectonic_catalog() -> dict[str, Any]:
        """Return 30-SKU facade/interior assemblies, 8 constructability rules, and CAD detail SVGs."""
        if not TECTONIC_CATALOG_JSON.exists():
            raise HTTPException(status_code=404, detail="Tectonic catalog resource missing.")
        return json.loads(TECTONIC_CATALOG_JSON.read_text(encoding="utf-8"))

    @router.get("/cases")
    def api_get_tectonic_cases() -> dict[str, Any]:
        """Return full TectonicLoop cases bundle with homography seams and relit renders."""
        target = TECTONIC_SHOWCASE_JSON if TECTONIC_SHOWCASE_JSON.exists() else TECTONIC_CATALOG_JSON
        if not target.exists():
            raise HTTPException(status_code=404, detail="Tectonic showcase bundle missing.")
        return json.loads(target.read_text(encoding="utf-8"))

    @router.post("/calc-ve")
    def api_calc_ve(zones: list[VisualTectonicZone]) -> dict[str, Any]:
        """Run deterministic Constructability Linter and Zero-LLM Decimal VE cost calculation."""
        alerts = [alert for z in zones for alert in lint_constructability(z)]
        breakdowns = [calculate_zone_cost(z) for z in zones]
        summary = summarize_project_ve(zones)
        return {
            "zones_count": len(zones),
            "blocking_alerts_count": sum(1 for a in alerts if a.severity == "BLOCKING"),
            "warning_alerts_count": sum(1 for a in alerts if a.severity == "WARNING"),
            "alerts": [a.model_dump(mode="json") for a in alerts],
            "cost_breakdowns": [b.model_dump(mode="json") for b in breakdowns],
            "summary": summary.model_dump(mode="json"),
        }

    @router.post("/project-seams")
    def api_project_seams(req: ProjectSeamsRequest) -> dict[str, Any]:
        """Project orthographic millimeter panel seams back into perspective image coordinates."""
        try:
            result = project_panel_seams(
                image_quad=req.image_quad,
                facade_width_mm=req.facade_width_mm,
                facade_height_mm=req.facade_height_mm,
                panel_width_mm=req.panel_width_mm,
                panel_height_mm=req.panel_height_mm,
                openings_mm=req.openings_mm,
            )
        except (ValueError, np.linalg.LinAlgError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        q = req.image_quad
        top_edge = math.hypot(q[1].x - q[0].x, q[1].y - q[0].y)
        bottom_edge = math.hypot(q[2].x - q[3].x, q[2].y - q[3].y)
        stretch_ratio = round(max(bottom_edge, top_edge) / max(1.0, min(bottom_edge, top_edge)), 3)
        payload = result.model_dump()
        payload["edge_stretch_ratio"] = stretch_ratio
        payload["extreme_tilt_warning"] = stretch_ratio >= 1.48
        return payload

    return router
