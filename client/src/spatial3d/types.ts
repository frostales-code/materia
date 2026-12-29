import type { Point2D } from '@/fastCalc';

export type DecimalText = string;

export type UnitOverride = 'auto' | 'mm' | 'cm' | 'm' | 'inch' | 'ft';

export type UnitCandidate = {
  unit: 'mm' | 'cm' | 'm' | 'inch' | 'ft';
  scaleFactor: string;
  score: number;
  wallMedianMm: number | null;
  doorMedianMm: number | null;
  basis: string;
};

export type DetectedCadOpening = {
  id: string;
  kind: 'door' | 'window';
  center: Point2D;
  widthM: DecimalText;
  sillM: DecimalText;
  headM: DecimalText;
  interruptsSkirting: boolean;
  source: 'cad_arc' | 'cad_block';
  confidence: number;
  layer: string;
};

export type EdgeRef3D = {
  zoneId: string;
  edgeIndex: number;
  startT?: DecimalText | null;
  endT?: DecimalText | null;
  startM?: DecimalText | null;
  endM?: DecimalText | null;
};

export type WallRun = {
  id: string;
  a: Point2D;
  b: Point2D;
  faces: EdgeRef3D[];
  thicknessM: DecimalText;
  thicknessSource: 'measured' | 'inferred' | 'default' | 'manual';
  boundaryMode: 'clear' | 'centerline' | 'unknown';
};

export type Opening = {
  id: string;
  wallId: string;
  kind: 'door' | 'window';
  offsetM: DecimalText;
  widthM: DecimalText;
  sillM: DecimalText;
  headM: DecimalText;
  source: 'cad_arc' | 'cad_block' | 'cv' | 'manual';
  confidence: number;
  status: 'proposed' | 'confirmed' | 'rejected';
  heightSource: 'default' | 'measured' | 'manual';
  interruptsSkirting: boolean;
  evidenceIds: string[];
};

export type Room3DConfig = {
  zoneId: string;
  openingMode: 'legacy' | 'structured';
  fallbackHeightM: DecimalText;
  heightSource: 'default' | 'measured' | 'manual';
  flooringRotationDeg: number;
  flooringOrigin: Point2D | null;
  groutMm: DecimalText;
};

export type CameraPreset = {
  id: string;
  zoneId: string;
  mode: 'dollhouse' | 'interior';
  anchor: Point2D;
  eyeHeightM: DecimalText;
  yawDeg: number;
  pitchDeg: number;
  fovDeg: number;
  orthoHeightM: DecimalText | null;
};

export type Spatial3D = {
  version: 1;
  drawingId: string;
  drawingRevision: number;
  pageIndex: number;
  topologyHash: string;
  walls: WallRun[];
  rooms: Record<string, Room3DConfig>;
  openings: Opening[];
};

export type MagicRoomCandidate = {
  candidate_id: string;
  analysis_id?: string;
  name?: string;
  points: Point2D[];
  vertex_count: number;
  area_raw: number;
  area_m2: string | null;
  scale_confirmed: boolean;
  confidence: number;
  requires_review: boolean;
  touches_border?: boolean;
  warnings: string[];
  elapsed_ms?: number;
};

export type RenderFreshness = {
  imageStatus: 'FRESH' | 'STALE';
  pricingStatus: 'FRESH' | 'STALE';
  staleReasons: string[];
};

export type SpatialRenderSnapshot = {
  version: 1;
  id: string;
  studyId: string;
  studyRevision: number;
  createdAt: string;
  mode: 'verified_base' | 'ai_enhance';
  camera: CameraPreset;
  geometryHash: string;
  materialHash: string;
  pricingHash: string;
  captureHash: string;
  provider: 'local' | 'gemini' | 'openai';
  requestedModel: string;
  resolvedModel: string | null;
  verification: 'verified_base' | 'ai_reviewed' | 'concept';
  verificationMetrics: {
    edgeOverlap: number | null;
    colorDelta: number | null;
    notes: string[];
  };
  costUsd: DecimalText;
  assets: {
    output: string;
    base: string;
    edges: string;
    depth: string;
  };
  evidence: {
    studyName: string;
    scheme: string;
    totalAmount: string | null;
    knownSubtotal: string;
    rooms: {
      zoneId: string;
      zoneName: string;
      areaM2: string | null;
      floorMaterial: string;
      floorSpec: string;
      wallMaterial: string | null;
      ceilingMaterial: string | null;
    }[];
    procurementRows: {
      surface: string;
      name: string;
      zoneIds: string[];
      netQuantity: string | null;
      packCount: string | null;
      packUnit: string | null;
      unitPrice: string | null;
      amount: string | null;
      status: string;
    }[];
  };
  freshness?: RenderFreshness;
};
