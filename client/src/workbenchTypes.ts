import type { Estimate, Material, Quote, Supplier } from './types';

export interface MaterialFact {
  material_id: string; material_revision: number; metric: string; label: string;
  value: string | null; unit: string; method: string; standard: string;
  state: 'known' | 'unknown' | 'conflict'; source: string; locator: string; reviewed: boolean;
}
export interface WorkbenchRequirement {
  id: string; label: string; metric: string; operator: 'in' | 'gte' | 'lte';
  value: string; unit: string; method: string; standard: string; surface_type: string;
}
export interface WorkbenchFinish {
  id: string; code: string; name: string; material_id: string | null;
  material_revision: number | null; quote_id: string | null; quote_revision: number | null;
}
export interface WorkbenchZone {
  hatch_color?: string; hatch_pattern?: 'solid' | 'diagonal' | 'cross' | 'dots';
  id: string; name: string; surface_type: string; quantity: string | null; unit: string;
  waste_rate: string; finish_id: string; locked: boolean; points?: [number, number][];
  drawing_id?: string | null; drawing_revision?: number | null; page?: number;
  region_id?: string | null; batch?: string; delivery_batch?: string; purchase_override?: string | null;
}
export interface WorkbenchBoard {
  id: string; revision: number; name: string; synthetic: boolean; project_id: string | null;
  project_revision: number | null; as_of: string; region: string; budget: string | null;
  estimate_mode: string; cost_boundary: string; materials: Material[]; quotes: Quote[];
  suppliers: Supplier[]; finishes: WorkbenchFinish[]; zones: WorkbenchZone[];
  attributes: MaterialFact[]; requirements: WorkbenchRequirement[];
}
export interface WorkbenchCheck {
  requirement_id: string; label: string; metric: string; status: string;
  actual: string | null; expected: string; reason: string; source: string; locator: string;
}
export interface WorkbenchCompliance {
  status: 'meets' | 'fails' | 'insufficient' | 'conflict' | 'not_configured'; checks: WorkbenchCheck[];
}
export interface WorkbenchSchedule {
  finish_id: string; code: string; name: string; material_name: string; spec: string;
  zone_ids: string[]; net_quantity: string | null; unit: string; amount: string | null;
  known_amount: string; status: string; compliance_status: string;
  purchase_quantity: string | null; purchase_unit: string;
}
export interface WorkbenchComputed {
  estimate: Estimate; budget_gap: string | null; area: string | null;
  compliance: Record<string, WorkbenchCompliance>; candidates: Record<string, WorkbenchCompliance>;
  candidates_by_surface?: Record<string, Record<string, WorkbenchCompliance>>;
  schedule: WorkbenchSchedule[]; warnings: string[];
}
export interface WorkbenchResponse { board: WorkbenchBoard; computed: WorkbenchComputed }
export type WorkbenchPatch = Pick<WorkbenchBoard, 'budget' | 'finishes' | 'zones' | 'attributes' | 'requirements'>;
