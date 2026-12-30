import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { Point2D } from '@/fastCalc';
import type { CanvasConstraint } from '@/lib/constraintSolver';
import { splitRoom } from './spatialCost';
import { computeFloorplanOrigin, polygonCentroid2D, sourceToWorldXZ, worldXZToSource } from './spatial3d/coordinates';
import { buildClientWallTopology, sliceWallAroundOpenings } from './spatial3d/wallTopology';
import { hasExplicitModuleDims, parseMaterialDimensionsMm, renderMetricTextureCanvas } from './spatial3d/materialSpecimens';
import { captureSpatialPasses, type CapturedSpatialPasses } from './spatial3d/capture';
import type { CameraPreset, Opening, Spatial3D } from './spatial3d/types';

export type Spatial3DRoomInput = {
  id: string;
  name: string;
  points: Point2D[];
  floorColor: string;
  floorSpec: string;
  floorGrain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood';
  floorImageUrl?: string;
  splice?: {
    axis: 'x' | 'y';
    ratio: number;
    secondaryColor: string;
    secondarySpec: string;
    secondaryGrain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood';
    secondaryImageUrl?: string;
  } | null;
  wallColor: string;
  wallSpec?: string;
  wallGrain?: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood';
  wallImageUrl?: string;
  wallHeightM: number;
  ceilingEnabled: boolean;
  ceilingColor: string;
};

function applyWallBoxWorldUVs(
  geo: THREE.BoxGeometry,
  sliceX0: number,
  sliceX1: number,
  sliceY0: number,
  sliceY1: number,
  thick: number,
  tileU: number,
  tileV: number,
): void {
  const pos = geo.attributes.position;
  const norm = geo.attributes.normal;
  const uv = geo.attributes.uv;
  if (!pos || !norm || !uv) return;
  const w = sliceX1 - sliceX0;
  const h = sliceY1 - sliceY0;
  const safeU = Math.max(0.15, tileU);
  const safeV = Math.max(0.15, tileV);
  for (let i = 0; i < pos.count; i++) {
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    const nx = Math.abs(norm.getX(i));
    const ny = Math.abs(norm.getY(i));
    const worldX = sliceX0 + (px + w * 0.5);
    const worldY = sliceY0 + (py + h * 0.5);
    const worldZ = pz + thick * 0.5;
    if (ny > 0.5) {
      uv.setXY(i, worldX / safeU, worldZ / safeV);
    } else if (nx > 0.5) {
      uv.setXY(i, worldZ / safeU, worldY / safeV);
    } else {
      uv.setXY(i, worldX / safeU, worldY / safeV);
    }
  }
  uv.needsUpdate = true;
}

export type MultiRoomSpatial3DHandle = {
  capturePasses: (width?: number, height?: number) => Promise<{ passes: CapturedSpatialPasses; camera: CameraPreset }>;
};

type ViewMode = 'dollhouse' | 'interior';

type WallEntry = {
  group: THREE.Group;
  midX: number;
  midZ: number;
  isExterior: boolean;
};

const EMPTY_CONSTRAINTS: readonly CanvasConstraint[] = [];

function colorFromIndex(idx: number, surfaceOffset: number): number {
  const hue = ((idx * 67 + surfaceOffset * 137) % 360) / 360;
  return new THREE.Color().setHSL(hue, 0.72, 0.52).getHex();
}

export const MultiRoomSpatial3D = forwardRef<MultiRoomSpatial3DHandle, {
  rooms: Spatial3DRoomInput[];
  selectedZoneId: string;
  scaleM: number;
  yUp: boolean;
  dark: boolean;
  constraints?: readonly CanvasConstraint[];
  spatial3d?: Spatial3D | null;
  cameraMode: ViewMode;
  onCameraModeChange: (mode: ViewMode) => void;
  onSelectSurface: (zoneId: string, surface: 'floor' | 'wall' | 'ceiling') => void;
  onQuickAddOpening?: (kind: 'door' | 'window', wallId: string, wallLenM: number, strictWall?: boolean) => void;
  onUpdateOpening?: (openingId: string, patch: { offsetM?: number | string; widthM?: number | string; sillM?: number | string; headM?: number | string }, recordHistory?: boolean) => void;
  onSetOpeningStatus?: (openingId: string, status: 'confirmed' | 'rejected') => void;
  onRemoveOpening?: (openingId: string) => void;
  onToggleStructuredOpenings?: () => void;
  structuredOpeningsActive?: boolean;
  onOpenRenderPanel?: () => void;
  onSwitchSingleRoom?: () => void;
  onWebGLUnsupported?: () => void;
}>(function MultiRoomSpatial3D({
  rooms,
  selectedZoneId,
  scaleM,
  yUp,
  dark,
  constraints = EMPTY_CONSTRAINTS,
  spatial3d,
  cameraMode,
  onCameraModeChange,
  onSelectSurface,
  onQuickAddOpening,
  onUpdateOpening,
  onSetOpeningStatus,
  onRemoveOpening,
  onToggleStructuredOpenings,
  structuredOpeningsActive = false,
  onOpenRenderPanel,
  onSwitchSingleRoom,
  onWebGLUnsupported,
}, ref) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [yawDeg, setYawDeg] = useState(38);
  const [pitchDeg, setPitchDeg] = useState(cameraMode === 'interior' ? -4 : 34);
  const [fovDeg, setFovDeg] = useState(60);
  const [zoomMul, setZoomMul] = useState(1.0);
  const [panXZ, setPanXZ] = useState<[number, number]>([0, 0]);
  const [eyeAnchor, setEyeAnchor] = useState<Point2D | null>(null);
  const [selectedWallId, setSelectedWallId] = useState<string | null>(null);
  const [selectedOpeningId, setSelectedOpeningId] = useState<string | null>(null);
  const sliderDragRecordedRef = useRef(false);

  // Stabilize external callbacks so they never trigger WebGL rebuilds
  const onSelectRef = useRef(onSelectSurface);
  onSelectRef.current = onSelectSurface;
  const onUnsupportedRef = useRef(onWebGLUnsupported);
  onUnsupportedRef.current = onWebGLUnsupported;

  const origin = useMemo(() => computeFloorplanOrigin(rooms, scaleM, yUp), [rooms, scaleM, yUp]);
  const topology = useMemo(
    () => buildClientWallTopology(rooms, origin.scaleM, constraints, spatial3d),
    [rooms, origin.scaleM, constraints, spatial3d],
  );

  const selectedRoom = useMemo(() => rooms.find((r) => r.id === selectedZoneId) ?? rooms[0], [rooms, selectedZoneId]);
  const selectedRoomWalls = useMemo(() => {
    if (!selectedRoom) return [];
    return topology.walls.filter((w) => w.faces.some((f) => f.zoneId === selectedRoom.id));
  }, [topology.walls, selectedRoom]);

  const wallLabelById = useMemo(() => {
    const map = new Map<string, { label: string; lenM: number; spanStart: number; spanEnd: number }>();
    selectedRoomWalls.forEach((w, idx) => {
      const lenM = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) * origin.scaleM;
      const face = selectedRoom ? w.faces.find((f) => f.zoneId === selectedRoom.id) : undefined;
      const spanStart = face?.startM != null
        ? Number(face.startM)
        : (face?.startT != null ? Number(face.startT) * lenM : 0);
      const spanEnd = face?.endM != null
        ? Number(face.endM)
        : (face?.endT != null ? Number(face.endT) * lenM : lenM);
      map.set(w.id, { label: `W${idx + 1}`, lenM, spanStart, spanEnd });
    });
    return map;
  }, [selectedRoomWalls, selectedRoom, origin.scaleM]);

  const activeSelectedWall = useMemo(
    () => (selectedWallId ? selectedRoomWalls.find((w) => w.id === selectedWallId) ?? null : null),
    [selectedWallId, selectedRoomWalls],
  );

  const selectedRoomOpenings = useMemo(() => {
    if (!selectedRoom || !selectedRoomWalls.length) return [];
    const wallMap = new Map(selectedRoomWalls.map((w) => [w.id, w]));
    return topology.openings.filter((o) => {
      if (o.status === 'rejected') return false;
      const w = wallMap.get(o.wallId);
      if (!w) return false;
      const wallLen = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) * origin.scaleM;
      const o0 = Number(o.offsetM);
      const o1 = o0 + Number(o.widthM);
      return w.faces.some((f) => {
        if (f.zoneId !== selectedRoom.id) return false;
        const f0 = f.startM != null ? Number(f.startM) : (f.startT != null ? Number(f.startT) * wallLen : 0);
        const f1 = f.endM != null ? Number(f.endM) : (f.endT != null ? Number(f.endT) * wallLen : wallLen);
        return Math.min(o1, f1) - Math.max(o0, f0) > 0.05;
      });
    });
  }, [topology.openings, selectedRoomWalls, selectedRoom, origin.scaleM]);

  const activeSelectedOpening = useMemo(
    () => (selectedOpeningId ? selectedRoomOpenings.find((o) => o.id === selectedOpeningId) ?? null : null),
    [selectedOpeningId, selectedRoomOpenings],
  );

  // Persistent WebGL context initialized ONCE on mount (zero renderer/PMREM recreation on drag!)
  const engineRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    worldGroup: THREE.Group;
    hemi: THREE.HemisphereLight;
    sun: THREE.DirectionalLight;
    orthoCam: THREE.OrthographicCamera;
    perspCam: THREE.PerspectiveCamera;
    activeCam: THREE.Camera;
    pickables: THREE.Mesh[];
    wallEntries: WallEntry[];
    bbox: THREE.Box3;
    worldDisposables: { dispose(): void }[];
    rafId: number | null;
  } | null>(null);

  const viewStateRef = useRef({
    cameraMode,
    yawDeg,
    pitchDeg,
    fovDeg,
    zoomMul,
    panXZ,
    eyeAnchor,
    origin,
    selectedRoom,
  });
  viewStateRef.current = { cameraMode, yawDeg, pitchDeg, fovDeg, zoomMul, panXZ, eyeAnchor, origin, selectedRoom };

  const scheduleRender = useCallback(() => {
    const ctx = engineRef.current;
    if (!ctx || ctx.rafId !== null) return;
    ctx.rafId = requestAnimationFrame(() => {
      ctx.rafId = null;
      const host = hostRef.current;
      if (!host) return;
      const { renderer, scene, orthoCam, perspCam, wallEntries, bbox } = ctx;
      const {
        cameraMode: mode,
        yawDeg: yaw,
        pitchDeg: pitch,
        fovDeg: fov,
        zoomMul: zoom,
        panXZ: pan,
        eyeAnchor: anchorPt,
        origin: orig,
        selectedRoom: selRoom,
      } = viewStateRef.current;

      const w = Math.max(120, host.clientWidth);
      const h = Math.max(120, host.clientHeight);
      const aspect = w / h;

      const center = new THREE.Vector3();
      const size = new THREE.Vector3();
      bbox.getCenter(center);
      bbox.getSize(size);

      const yawRad = THREE.MathUtils.degToRad(yaw);
      const pitchRad = THREE.MathUtils.degToRad(pitch);

      if (mode === 'dollhouse') {
        const maxSpan = Math.max(size.x, size.z, 4);
        const halfH = (maxSpan * 0.72) / Math.max(0.35, zoom);
        orthoCam.left = -halfH * aspect;
        orthoCam.right = halfH * aspect;
        orthoCam.top = halfH;
        orthoCam.bottom = -halfH;
        orthoCam.updateProjectionMatrix();

        const targetCenter = new THREE.Vector3(center.x + pan[0], center.y, center.z + pan[1]);
        const dist = maxSpan * 2.2;
        const cx = targetCenter.x + Math.sin(yawRad) * Math.cos(pitchRad) * dist;
        const cy = targetCenter.y + Math.sin(pitchRad) * dist;
        const cz = targetCenter.z + Math.cos(yawRad) * Math.cos(pitchRad) * dist;
        orthoCam.position.set(cx, cy, cz);
        orthoCam.lookAt(targetCenter);
        ctx.activeCam = orthoCam;

        // Auto-cutaway exterior walls closest to camera so floorplan stays open
        const camDirX = cx - targetCenter.x;
        const camDirZ = cz - targetCenter.z;
        for (const entry of wallEntries) {
          if (!entry.isExterior) {
            entry.group.scale.y = 1;
            continue;
          }
          const dot = (entry.midX - center.x) * camDirX + (entry.midZ - center.z) * camDirZ;
          entry.group.scale.y = dot > maxSpan * 0.12 ? 0.18 : 1;
        }
      } else {
        for (const entry of wallEntries) entry.group.scale.y = 1;
        perspCam.fov = fov;
        perspCam.aspect = aspect;
        perspCam.updateProjectionMatrix();
        const anchor = anchorPt ?? (selRoom ? polygonCentroid2D(selRoom.points) : ([orig.cx, orig.cy] as Point2D));
        const [ex, ez] = sourceToWorldXZ(anchor, orig);
        perspCam.position.set(ex, 1.6, ez);
        const lookX = ex + Math.sin(yawRad) * Math.cos(pitchRad) * 4;
        const lookY = 1.6 + Math.sin(pitchRad) * 4;
        const lookZ = ez + Math.cos(yawRad) * Math.cos(pitchRad) * 4;
        perspCam.lookAt(lookX, lookY, lookZ);
        ctx.activeCam = perspCam;
      }

      renderer.render(scene, ctx.activeCam);
    });
  }, []);

  useEffect(() => {
    setPitchDeg(cameraMode === 'interior' ? -4 : 34);
    if (cameraMode === 'interior' && selectedRoom) {
      setEyeAnchor(polygonCentroid2D(selectedRoom.points));
    }
  }, [cameraMode, selectedRoom?.id]);

  // 1. Initialize WebGLRenderer, RoomEnvironment, lights, cameras & ResizeObserver ONCE
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    } catch {
      onUnsupportedRef.current?.();
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.localClippingEnabled = true;
    host.innerHTML = '';
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;

    const hemi = new THREE.HemisphereLight('#FFFFFF', '#D9D4CA', 1.12);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight('#FFF7EC', 1.45);
    sun.position.set(14, 22, 12);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    scene.add(sun);
    const fill = new THREE.DirectionalLight('#DCE8FF', 0.35);
    fill.position.set(-12, 10, -10);
    scene.add(fill);

    const worldGroup = new THREE.Group();
    scene.add(worldGroup);

    const orthoCam = new THREE.OrthographicCamera(-8, 8, 6, -6, 0.05, 250);
    const perspCam = new THREE.PerspectiveCamera(60, 1.5, 0.04, 150);

    const ctx = {
      renderer,
      scene,
      worldGroup,
      hemi,
      sun,
      orthoCam,
      perspCam,
      activeCam: orthoCam as THREE.Camera,
      pickables: [] as THREE.Mesh[],
      wallEntries: [] as WallEntry[],
      bbox: new THREE.Box3(new THREE.Vector3(-4, 0, -4), new THREE.Vector3(4, 3, 4)),
      worldDisposables: [] as { dispose(): void }[],
      rafId: null as number | null,
    };
    engineRef.current = ctx;

    const resize = () => {
      const w = Math.max(120, host.clientWidth);
      const h = Math.max(120, host.clientHeight);
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      scheduleRender();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(host);

    return () => {
      ro.disconnect();
      if (ctx.rafId !== null) cancelAnimationFrame(ctx.rafId);
      for (const d of ctx.worldDisposables) d.dispose();
      envTex.dispose();
      pmrem.dispose();
      renderer.dispose();
      engineRef.current = null;
    };
  }, [scheduleRender]);

  // 2. Lightweight theme update (no renderer rebuild)
  useEffect(() => {
    const ctx = engineRef.current;
    if (!ctx) return;
    ctx.renderer.toneMappingExposure = dark ? 1.08 : 1.02;
    ctx.scene.background = new THREE.Color(dark ? '#13161B' : '#F4F5F2');
    ctx.hemi.color.set(dark ? '#B8C4D8' : '#FFFFFF');
    ctx.hemi.groundColor.set(dark ? '#1E222B' : '#D9D4CA');
    ctx.hemi.intensity = dark ? 0.85 : 1.12;
    ctx.sun.intensity = dark ? 1.5 : 1.45;
    scheduleRender();
  }, [dark, scheduleRender]);

  // 3. Incremental worldGroup geometry rebuild (preserves WebGLRenderer & RoomEnvironment)
  useEffect(() => {
    const ctx = engineRef.current;
    if (!ctx) return;
    let alive = true;

    // Clear previous world meshes & dispose GPU buffers
    ctx.worldGroup.clear();
    for (const d of ctx.worldDisposables) d.dispose();
    const disposables: { dispose(): void }[] = [];
    const pickables: THREE.Mesh[] = [];
    const wallEntries: WallEntry[] = [];
    const bbox = new THREE.Box3();
    const roomById = new Map<string, { room: Spatial3DRoomInput; idx: number; centroidXZ: [number, number] }>();

    const buildFloorGeoWithUVs = (shape: THREE.Shape, spec: string) => {
      const geo = new THREE.ShapeGeometry(shape);
      const dims = parseMaterialDimensionsMm(spec, 'floor');
      const tileW = (dims.widthMm + dims.groutMm) / 1000;
      const tileL = (dims.lengthMm + dims.groutMm) / 1000;
      const posAttr = geo.attributes.position;
      const uvAttr = new Float32Array(posAttr.count * 2);
      for (let i = 0; i < posAttr.count; i++) {
        const px = posAttr.getX(i);
        const py = posAttr.getY(i);
        uvAttr[i * 2] = px / Math.max(0.1, dims.isPlank ? tileL : tileW);
        uvAttr[i * 2 + 1] = py / Math.max(0.1, dims.isPlank ? tileW * 4 : tileL);
      }
      geo.setAttribute('uv', new THREE.BufferAttribute(uvAttr, 2));
      geo.rotateX(-Math.PI / 2);
      disposables.push(geo);
      return { geo, dims };
    };

    const spliceStripMat = new THREE.MeshStandardMaterial({
      color: '#B89B67',
      metalness: 0.65,
      roughness: 0.32,
    });
    disposables.push(spliceStripMat);

    // Floor slabs (including dual-material splices), outlines & un-mirrored ceilings
    rooms.forEach((room, rIdx) => {
      const worldPts = room.points.slice(0, -1).map((p) => sourceToWorldXZ(p, origin));
      if (worldPts.length < 3) return;
      const cSrc = polygonCentroid2D(room.points);
      const centroidXZ = sourceToWorldXZ(cSrc, origin);
      roomById.set(room.id, { room, idx: rIdx, centroidXZ });

      const shape = new THREE.Shape();
      // Shape is in XY; rotated -90 deg around X maps (x, y, 0) -> (x, 0, -y)
      shape.moveTo(worldPts[0][0], -worldPts[0][1]);
      for (let i = 1; i < worldPts.length; i++) shape.lineTo(worldPts[i][0], -worldPts[i][1]);
      shape.closePath();

      const { geo: floorGeo, dims } = buildFloorGeoWithUVs(shape, room.floorSpec);

      let primClip: THREE.Plane[] | null = null;
      let secClip: THREE.Plane[] | null = null;
      let spliceSeams: [[number, number], [number, number]][] = [];
      if (room.splice) {
        const split = splitRoom(room.points, room.splice.axis, room.splice.ratio);
        if (split.primary.length >= 4 && split.secondary.length >= 4) {
          if (room.splice.axis === 'x') {
            const [cutWX] = sourceToWorldXZ([split.cutCoord, origin.cy], origin);
            primClip = [new THREE.Plane(new THREE.Vector3(-1, 0, 0), cutWX)];
            secClip = [new THREE.Plane(new THREE.Vector3(1, 0, 0), -cutWX)];
          } else {
            const [, cutWZ] = sourceToWorldXZ([origin.cx, split.cutCoord], origin);
            if (!origin.yUp) {
              primClip = [new THREE.Plane(new THREE.Vector3(0, 0, -1), cutWZ)];
              secClip = [new THREE.Plane(new THREE.Vector3(0, 0, 1), -cutWZ)];
            } else {
              primClip = [new THREE.Plane(new THREE.Vector3(0, 0, 1), -cutWZ)];
              secClip = [new THREE.Plane(new THREE.Vector3(0, 0, -1), cutWZ)];
            }
          }
          spliceSeams = split.seams;
        }
      }

      const texCanvas = renderMetricTextureCanvas(room.floorColor, room.floorGrain, dims, 512);
      let floorMap: THREE.Texture | null = null;
      if (texCanvas) {
        floorMap = new THREE.CanvasTexture(texCanvas);
        floorMap.wrapS = THREE.RepeatWrapping;
        floorMap.wrapT = THREE.RepeatWrapping;
        floorMap.colorSpace = THREE.SRGBColorSpace;
        floorMap.anisotropy = 4;
        disposables.push(floorMap);
      }

      const floorMat = new THREE.MeshStandardMaterial({
        map: floorMap,
        color: floorMap ? '#FFFFFF' : room.floorColor,
        roughness: room.floorGrain === 'gloss' ? 0.25 : 0.72,
        metalness: 0.04,
        emissive: room.id === selectedZoneId ? new THREE.Color('#0A8B64') : new THREE.Color('#000000'),
        emissiveIntensity: room.id === selectedZoneId ? 0.06 : 0,
        clippingPlanes: primClip,
      });
      disposables.push(floorMat);

      if (room.floorImageUrl) {
        const loader = new THREE.TextureLoader();
        loader.setCrossOrigin('anonymous');
        loader.load(room.floorImageUrl, (imgTex) => {
          if (!alive) {
            imgTex.dispose();
            return;
          }
          imgTex.wrapS = THREE.RepeatWrapping;
          imgTex.wrapT = THREE.RepeatWrapping;
          imgTex.colorSpace = THREE.SRGBColorSpace;
          imgTex.anisotropy = 4;
          disposables.push(imgTex);
          floorMat.map = imgTex;
          floorMat.needsUpdate = true;
          scheduleRender();
        });
      }

      const floorMesh = new THREE.Mesh(floorGeo, floorMat);
      floorMesh.receiveShadow = true;
      floorMesh.userData = { zoneId: room.id, surface: 'floor', surfaceIdColor: colorFromIndex(rIdx, 1) };
      ctx.worldGroup.add(floorMesh);
      pickables.push(floorMesh);
      bbox.expandByObject(floorMesh);

      if (room.splice && secClip) {
        const { geo: secGeo, dims: secDims } = buildFloorGeoWithUVs(shape, room.splice.secondarySpec);
        const secCanvas = renderMetricTextureCanvas(
          room.splice.secondaryColor,
          room.splice.secondaryGrain,
          secDims,
          512,
        );
        let secMap: THREE.Texture | null = null;
        if (secCanvas) {
          secMap = new THREE.CanvasTexture(secCanvas);
          secMap.wrapS = THREE.RepeatWrapping;
          secMap.wrapT = THREE.RepeatWrapping;
          secMap.colorSpace = THREE.SRGBColorSpace;
          secMap.anisotropy = 4;
          disposables.push(secMap);
        }
        const secMat = new THREE.MeshStandardMaterial({
          map: secMap,
          color: secMap ? '#FFFFFF' : room.splice.secondaryColor,
          roughness: room.splice.secondaryGrain === 'gloss' ? 0.25 : 0.72,
          metalness: 0.04,
          emissive: room.id === selectedZoneId ? new THREE.Color('#0A8B64') : new THREE.Color('#000000'),
          emissiveIntensity: room.id === selectedZoneId ? 0.06 : 0,
          clippingPlanes: secClip,
        });
        disposables.push(secMat);
        if (room.splice.secondaryImageUrl) {
          const loader = new THREE.TextureLoader();
          loader.setCrossOrigin('anonymous');
          loader.load(room.splice.secondaryImageUrl, (imgTex) => {
            if (!alive) {
              imgTex.dispose();
              return;
            }
            imgTex.wrapS = THREE.RepeatWrapping;
            imgTex.wrapT = THREE.RepeatWrapping;
            imgTex.colorSpace = THREE.SRGBColorSpace;
            imgTex.anisotropy = 4;
            disposables.push(imgTex);
            secMat.map = imgTex;
            secMat.color.set('#FFFFFF');
            secMat.needsUpdate = true;
            scheduleRender();
          });
        }
        const secMesh = new THREE.Mesh(secGeo, secMat);
        secMesh.receiveShadow = true;
        secMesh.userData = { zoneId: room.id, surface: 'floor', surfaceIdColor: colorFromIndex(rIdx, 4) };
        ctx.worldGroup.add(secMesh);
        pickables.push(secMesh);

        for (const [p0, p1] of spliceSeams) {
          const [x0, z0] = sourceToWorldXZ(p0, origin);
          const [x1, z1] = sourceToWorldXZ(p1, origin);
          const seamLen = Math.hypot(x1 - x0, z1 - z0);
          if (seamLen <= 0.02) continue;
          const barGeo = new THREE.BoxGeometry(seamLen, 0.006, 0.018);
          disposables.push(barGeo);
          const bar = new THREE.Mesh(barGeo, spliceStripMat);
          bar.position.set((x0 + x1) * 0.5, 0.003, (z0 + z1) * 0.5);
          bar.rotation.y = -Math.atan2(z1 - z0, x1 - x0);
          bar.userData = { zoneId: room.id, surface: 'floor', surfaceIdColor: 0xAA8844 };
          ctx.worldGroup.add(bar);
        }
      }

      if (room.id === selectedZoneId) {
        const linePts = worldPts.map(([x, z]) => new THREE.Vector3(x, 0.015, z));
        linePts.push(linePts[0].clone());
        const lineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
        const lineMat = new THREE.LineBasicMaterial({ color: dark ? '#49C598' : '#0A8B64' });
        const outline = new THREE.Line(lineGeo, lineMat);
        outline.userData = { isGizmo: true };
        ctx.worldGroup.add(outline);
        disposables.push(lineGeo, lineMat);
      }

      // Un-mirrored ceiling: identical rotateX(-PI/2) as floor with BackSide normal facing down
      if (cameraMode === 'interior') {
        const ceilGeo = new THREE.ShapeGeometry(shape);
        ceilGeo.rotateX(-Math.PI / 2);
        const ceilMat = new THREE.MeshStandardMaterial({
          color: room.ceilingEnabled ? room.ceilingColor : '#F3F3F0',
          roughness: 0.9,
          side: THREE.BackSide,
        });
        const ceilMesh = new THREE.Mesh(ceilGeo, ceilMat);
        ceilMesh.position.y = room.wallHeightM;
        ceilMesh.userData = { zoneId: room.id, surface: 'ceiling', surfaceIdColor: colorFromIndex(rIdx, 3) };
        ctx.worldGroup.add(ceilMesh);
        pickables.push(ceilMesh);
        disposables.push(ceilGeo, ceilMat);
      }
    });

    // Deduplicated shared walls with per-face room finish, height & raycast identity
    const openingsByWall = new Map<string, Opening[]>();
    for (const op of topology.openings) {
      if (op.status === 'rejected') continue;
      const list = openingsByWall.get(op.wallId) ?? [];
      list.push(op);
      openingsByWall.set(op.wallId, list);
    }

    const glassMat = new THREE.MeshPhysicalMaterial({
      color: '#B8DCF2',
      transparent: true,
      opacity: 0.34,
      roughness: 0.12,
      metalness: 0.05,
    });
    const frameMat = new THREE.MeshStandardMaterial({ color: dark ? '#3D444E' : '#575C63', roughness: 0.55 });
    const proposedFrameMat = new THREE.MeshStandardMaterial({ color: '#D9844E', roughness: 0.45 });
    const activeFrameMat = new THREE.MeshStandardMaterial({ color: dark ? '#49C598' : '#0A8B64', roughness: 0.35, metalness: 0.08 });
    const coreWallMat = new THREE.MeshStandardMaterial({ color: dark ? '#2B3038' : '#DCD9D0', roughness: 0.9 });
    const wallAccentLineMat = new THREE.LineBasicMaterial({ color: dark ? '#49C598' : '#0A8B64' });
    disposables.push(glassMat, frameMat, proposedFrameMat, activeFrameMat, coreWallMat, wallAccentLineMat);

    // Per-room cached wall PBR materials with 1:1 metric procedural grain/modules & uploaded swatch photos
    type WallMatEntry = { mat: THREE.MeshStandardMaterial; tileU: number; tileV: number };
    const defaultWallMat = new THREE.MeshStandardMaterial({
      color: dark ? '#3A404B' : '#EAE7E0',
      roughness: 0.85,
      metalness: 0.02,
    });
    disposables.push(defaultWallMat);
    const wallMatByRoomId = new Map<string, WallMatEntry>();

    const getWallMatForRoom = (roomRec?: { room: Spatial3DRoomInput }): WallMatEntry => {
      if (!roomRec) return { mat: defaultWallMat, tileU: 1.0, tileV: 1.0 };
      const cached = wallMatByRoomId.get(roomRec.room.id);
      if (cached) return cached;
      const r = roomRec.room;
      const grain = r.wallGrain ?? 'matte';
      const hasMod = hasExplicitModuleDims(r.wallSpec);
      const dims = parseMaterialDimensionsMm(r.wallSpec, 'wall');
      let tileU = (dims.widthMm + dims.groutMm) / 1000;
      let tileV = (dims.lengthMm + dims.groutMm) / 1000;
      if (grain === 'wood') {
        tileU = (dims.lengthMm + dims.groutMm) / 1000;
        tileV = Math.max(0.2, (dims.widthMm * 4) / 1000);
      } else if (grain === 'ribbed') {
        tileU = Math.max(0.3, (dims.widthMm + dims.groutMm) / 1000);
        tileV = Math.max(0.6, (dims.lengthMm + dims.groutMm) / 1000);
      }
      const wantsProcedural = hasMod || grain === 'ribbed' || grain === 'wood' || grain === 'speckle';
      let wallMap: THREE.Texture | null = null;
      if (wantsProcedural) {
        const texCanvas = renderMetricTextureCanvas(r.wallColor, grain, dims, 512);
        if (texCanvas) {
          wallMap = new THREE.CanvasTexture(texCanvas);
          wallMap.wrapS = THREE.RepeatWrapping;
          wallMap.wrapT = THREE.RepeatWrapping;
          wallMap.colorSpace = THREE.SRGBColorSpace;
          wallMap.anisotropy = 4;
          disposables.push(wallMap);
        }
      }
      const mat = new THREE.MeshStandardMaterial({
        map: wallMap,
        color: wallMap ? '#FFFFFF' : r.wallColor,
        roughness: grain === 'gloss' ? 0.28 : (grain === 'wood' || grain === 'ribbed' ? 0.68 : 0.85),
        metalness: 0.02,
      });
      disposables.push(mat);
      if (r.wallImageUrl) {
        const loader = new THREE.TextureLoader();
        loader.setCrossOrigin('anonymous');
        loader.load(r.wallImageUrl, (imgTex) => {
          if (!alive) {
            imgTex.dispose();
            return;
          }
          imgTex.wrapS = THREE.RepeatWrapping;
          imgTex.wrapT = THREE.RepeatWrapping;
          imgTex.colorSpace = THREE.SRGBColorSpace;
          imgTex.anisotropy = 4;
          disposables.push(imgTex);
          mat.map = imgTex;
          mat.color.set('#FFFFFF');
          mat.needsUpdate = true;
          scheduleRender();
        });
      }
      const entry: WallMatEntry = { mat, tileU: Math.max(0.15, tileU), tileV: Math.max(0.15, tileV) };
      wallMatByRoomId.set(r.id, entry);
      return entry;
    };

    const addOpeningFrames = (
      wallGroup: THREE.Group,
      wallId: string,
      defaultZoneId: string,
      thick: number,
      frames: ReturnType<typeof sliceWallAroundOpenings>['frames'],
    ) => {
      for (const fr of frames) {
        const fw = fr.x1 - fr.x0;
        const fh = fr.y1 - fr.y0;
        const cx = (fr.x0 + fr.x1) * 0.5;
        const cy = (fr.y0 + fr.y1) * 0.5;
        const isActiveOp = fr.id === activeSelectedOpening?.id;
        const fMat = isActiveOp ? activeFrameMat : (fr.status === 'proposed' ? proposedFrameMat : frameMat);
        if (fr.kind === 'window') {
          const paneGeo = new THREE.BoxGeometry(fw, fh, Math.max(0.02, thick * 0.2));
          const pane = new THREE.Mesh(paneGeo, glassMat);
          pane.position.set(cx, cy, 0);
          pane.userData = { zoneId: defaultZoneId, surface: 'wall', wallId, openingId: fr.id, surfaceIdColor: 0x3399EE };
          wallGroup.add(pane);
          pickables.push(pane);
          disposables.push(paneGeo);
        }
        const jambT = 0.04;
        const jL = new THREE.BoxGeometry(jambT, fh, thick + 0.02);
        const jR = new THREE.BoxGeometry(jambT, fh, thick + 0.02);
        const topF = new THREE.BoxGeometry(fw, jambT, thick + 0.02);
        const mL = new THREE.Mesh(jL, fMat); mL.position.set(fr.x0 + jambT * 0.5, cy, 0);
        const mR = new THREE.Mesh(jR, fMat); mR.position.set(fr.x1 - jambT * 0.5, cy, 0);
        const mT = new THREE.Mesh(topF, fMat); mT.position.set(cx, fr.y1 - jambT * 0.5, 0);
        const frameUserData = { zoneId: defaultZoneId, surface: 'wall', wallId, openingId: fr.id, surfaceIdColor: 0x445566 };
        mL.userData = frameUserData;
        mR.userData = frameUserData;
        mT.userData = frameUserData;
        wallGroup.add(mL, mR, mT);
        pickables.push(mL, mR, mT);
        disposables.push(jL, jR, topF);
      }
    };

    topology.walls.forEach((wall, wIdx) => {
      const [ax, az] = sourceToWorldXZ(wall.a, origin);
      const [bx, bz] = sourceToWorldXZ(wall.b, origin);
      const dx = bx - ax;
      const dz = bz - az;
      const wallLen = Math.hypot(dx, dz);
      if (wallLen <= 0.04) return;
      const thick = Math.max(0.08, Math.min(0.45, Number(wall.thicknessM) || 0.1524));
      const wallGroup = new THREE.Group();
      wallGroup.position.set(ax, 0, az);
      wallGroup.rotation.y = -Math.atan2(dz, dx);

      const wallOpenings = openingsByWall.get(wall.id) ?? [];
      const wallMidX = (ax + bx) * 0.5;
      const wallMidZ = (az + bz) * 0.5;
      // Local +Z normal in world XZ after rotation.y = -atan2(dz, dx) is (-dz/len, dx/len)
      const localZWorldX = -dz / wallLen;
      const localZWorldZ = dx / wallLen;

      if (wall.faces.length === 1) {
        const face = wall.faces[0];
        const roomRec = roomById.get(face.zoneId);
        const wallH = roomRec ? roomRec.room.wallHeightM : 2.8;
        const { mat: wallMat, tileU, tileV } = getWallMatForRoom(roomRec);
        const { solids, frames } = sliceWallAroundOpenings(wallLen, wallH, wallOpenings);
        const sidColor = colorFromIndex(roomRec?.idx ?? wIdx, 2);

        for (const s of solids) {
          const geo = new THREE.BoxGeometry(s.x1 - s.x0, s.y1 - s.y0, thick);
          applyWallBoxWorldUVs(geo, s.x0, s.x1, s.y0, s.y1, thick, tileU, tileV);
          disposables.push(geo);
          const mesh = new THREE.Mesh(geo, wallMat);
          mesh.position.set((s.x0 + s.x1) * 0.5, (s.y0 + s.y1) * 0.5, 0);
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          mesh.userData = { zoneId: face.zoneId, surface: 'wall', wallId: wall.id, surfaceIdColor: sidColor };
          wallGroup.add(mesh);
          pickables.push(mesh);
        }
        addOpeningFrames(wallGroup, wall.id, face.zoneId, thick, frames);
      } else {
        // Shared wall: half-thickness per-room leaves in shared overlap [ovS, ovE],
        // and full-thickness wall centered at z=0 on unshared exterior tails!
        const halfT = thick * 0.5;
        const usedSides: number[] = [];
        let maxWallH = 2.8;
        const parsedFaces = wall.faces.map((face, fi) => {
          const roomRec = roomById.get(face.zoneId);
          const faceH = roomRec ? roomRec.room.wallHeightM : 2.8;
          maxWallH = Math.max(maxWallH, faceH);
          const spanStart = face.startM != null
            ? Math.max(0, Number(face.startM))
            : (face.startT != null ? Math.max(0, Number(face.startT) * wallLen) : 0);
          const spanEnd = face.endM != null
            ? Math.min(wallLen, Number(face.endM))
            : (face.endT != null ? Math.min(wallLen, Number(face.endT) * wallLen) : wallLen);
          let sideSign = fi === 0 ? 1 : -1;
          if (roomRec) {
            const toCenterDot =
              (roomRec.centroidXZ[0] - wallMidX) * localZWorldX +
              (roomRec.centroidXZ[1] - wallMidZ) * localZWorldZ;
            sideSign = toCenterDot >= 0 ? 1 : -1;
            if (usedSides.includes(sideSign)) sideSign = -sideSign;
          }
          usedSides.push(sideSign);
          return {
            face,
            roomRec,
            faceH,
            spanStart,
            spanEnd,
            sideSign,
            matEntry: getWallMatForRoom(roomRec),
            sidColor: colorFromIndex(roomRec?.idx ?? wIdx, 2),
          };
        });

        const ovS = parsedFaces.length >= 2
          ? Math.max(parsedFaces[0].spanStart, parsedFaces[1].spanStart)
          : 0;
        const ovE = parsedFaces.length >= 2
          ? Math.min(parsedFaces[0].spanEnd, parsedFaces[1].spanEnd)
          : wallLen;
        const hasOverlap = ovE - ovS > 0.04;

        for (const pf of parsedFaces) {
          if (pf.spanEnd - pf.spanStart <= 0.04) continue;
          const subSpans: { a: number; b: number; segThick: number; segZ: number }[] = [];
          if (!hasOverlap) {
            subSpans.push({ a: pf.spanStart, b: pf.spanEnd, segThick: thick, segZ: 0 });
          } else {
            const leftEnd = Math.min(pf.spanEnd, ovS);
            if (leftEnd - pf.spanStart > 0.04) {
              subSpans.push({ a: pf.spanStart, b: leftEnd, segThick: thick, segZ: 0 });
            }
            const midStart = Math.max(pf.spanStart, ovS);
            const midEnd = Math.min(pf.spanEnd, ovE);
            if (midEnd - midStart > 0.04) {
              subSpans.push({ a: midStart, b: midEnd, segThick: halfT, segZ: pf.sideSign * (halfT * 0.5) });
            }
            const rightStart = Math.max(pf.spanStart, ovE);
            if (pf.spanEnd - rightStart > 0.04) {
              subSpans.push({ a: rightStart, b: pf.spanEnd, segThick: thick, segZ: 0 });
            }
          }

          for (const seg of subSpans) {
            const segLen = seg.b - seg.a;
            const segOpenings: Opening[] = [];
            for (const op of wallOpenings) {
              const o0 = Number(op.offsetM);
              const o1 = o0 + Number(op.widthM);
              const c0 = Math.max(seg.a, o0);
              const c1 = Math.min(seg.b, o1);
              if (c1 - c0 > 0.05) {
                segOpenings.push({
                  ...op,
                  offsetM: (c0 - seg.a).toFixed(4),
                  widthM: (c1 - c0).toFixed(4),
                });
              }
            }
            const { solids } = sliceWallAroundOpenings(segLen, pf.faceH, segOpenings);
            for (const s of solids) {
              const geo = new THREE.BoxGeometry(s.x1 - s.x0, s.y1 - s.y0, seg.segThick);
              applyWallBoxWorldUVs(
                geo,
                seg.a + s.x0,
                seg.a + s.x1,
                s.y0,
                s.y1,
                seg.segThick,
                pf.matEntry.tileU,
                pf.matEntry.tileV,
              );
              disposables.push(geo);
              const mesh = new THREE.Mesh(geo, pf.matEntry.mat);
              mesh.position.set(seg.a + (s.x0 + s.x1) * 0.5, (s.y0 + s.y1) * 0.5, seg.segZ);
              mesh.castShadow = true;
              mesh.receiveShadow = true;
              mesh.userData = { zoneId: pf.face.zoneId, surface: 'wall', wallId: wall.id, surfaceIdColor: pf.sidColor };
              wallGroup.add(mesh);
              pickables.push(mesh);
            }
          }
        }

        // Opening frames & window glazing span the full shared wall thickness
        const { frames } = sliceWallAroundOpenings(wallLen, maxWallH, wallOpenings);
        const preferredZoneId = wall.faces.find((f) => f.zoneId === selectedZoneId)?.zoneId ?? wall.faces[0].zoneId;
        addOpeningFrames(wallGroup, wall.id, preferredZoneId, thick, frames);
      }

      // Highlight selected target wall with crisp architectural gizmo lines (hidden during AI capture)
      if (activeSelectedWall && wall.id === activeSelectedWall.id) {
        const selFace = wall.faces.find((f) => f.zoneId === selectedZoneId) ?? wall.faces[0];
        const selRoom = roomById.get(selFace.zoneId);
        const selH = selRoom ? selRoom.room.wallHeightM : 2.8;
        const s0 = selFace.startM != null
          ? Math.max(0, Number(selFace.startM))
          : (selFace.startT != null ? Math.max(0, Number(selFace.startT) * wallLen) : 0);
        const s1 = selFace.endM != null
          ? Math.min(wallLen, Number(selFace.endM))
          : (selFace.endT != null ? Math.min(wallLen, Number(selFace.endT) * wallLen) : wallLen);
        const halfGuideZ = thick * 0.5 + 0.025;
        const boxPts = [
          new THREE.Vector3(s0, selH + 0.025, -halfGuideZ),
          new THREE.Vector3(s1, selH + 0.025, -halfGuideZ),
          new THREE.Vector3(s1, selH + 0.025, halfGuideZ),
          new THREE.Vector3(s0, selH + 0.025, halfGuideZ),
          new THREE.Vector3(s0, selH + 0.025, -halfGuideZ),
        ];
        const topGeo = new THREE.BufferGeometry().setFromPoints(boxPts);
        const topLine = new THREE.Line(topGeo, wallAccentLineMat);
        topLine.userData = { isGizmo: true };
        const baseGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(s0, 0.028, halfGuideZ),
          new THREE.Vector3(s1, 0.028, halfGuideZ),
          new THREE.Vector3(s1, 0.028, -halfGuideZ),
          new THREE.Vector3(s0, 0.028, -halfGuideZ),
          new THREE.Vector3(s0, 0.028, halfGuideZ),
        ]);
        const baseLine = new THREE.Line(baseGeo, wallAccentLineMat);
        baseLine.userData = { isGizmo: true };
        wallGroup.add(topLine, baseLine);
        disposables.push(topGeo, baseGeo);
      }

      ctx.worldGroup.add(wallGroup);
      bbox.expandByObject(wallGroup);
      wallEntries.push({ group: wallGroup, midX: wallMidX, midZ: wallMidZ, isExterior: wall.faces.length === 1 });
    });

    if (bbox.isEmpty()) bbox.set(new THREE.Vector3(-4, 0, -4), new THREE.Vector3(4, 3, 4));
    ctx.pickables = pickables;
    ctx.wallEntries = wallEntries;
    ctx.bbox = bbox;
    ctx.worldDisposables = disposables;
    scheduleRender();

    return () => {
      alive = false;
    };
  }, [rooms, selectedZoneId, activeSelectedWall?.id, activeSelectedOpening?.id, origin, topology, cameraMode, dark, scheduleRender]);

  // 4. Schedule camera render on view parameter updates
  useEffect(() => {
    scheduleRender();
  }, [cameraMode, yawDeg, pitchDeg, fovDeg, zoomMul, panXZ, eyeAnchor, scheduleRender]);

  // 5. Native non-passive wheel listener (prevents Chromium passive-listener console warnings & scroll leaks)
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const onNativeWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      if (viewStateRef.current.cameraMode === 'dollhouse') {
        setZoomMul((z) => Math.max(0.4, Math.min(4.0, z * (ev.deltaY > 0 ? 0.9 : 1.1))));
      } else {
        setFovDeg((f) => Math.max(45, Math.min(72, Math.round(f + (ev.deltaY > 0 ? 2 : -2)))));
      }
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', onNativeWheel);
  }, []);

  useImperativeHandle(ref, () => ({
    async capturePasses(width = 1280, height = 800) {
      const ctx = engineRef.current;
      if (!ctx) throw new Error('三维渲染上下文未就绪。');
      const passes = await captureSpatialPasses(ctx.renderer, ctx.scene, ctx.activeCam, width, height);
      const anchor = eyeAnchor ?? (selectedRoom ? polygonCentroid2D(selectedRoom.points) : ([origin.cx, origin.cy] as Point2D));
      const orthoHeightVal = cameraMode === 'dollhouse'
        ? Math.max(0.1, ctx.orthoCam.top - ctx.orthoCam.bottom).toFixed(3).replace(/\.?0+$/, '')
        : null;
      const camera: CameraPreset = {
        id: `cam-${cameraMode}-${Date.now()}`,
        zoneId: selectedRoom?.id ?? '',
        mode: cameraMode,
        anchor: [Number(anchor[0].toFixed(3)), Number(anchor[1].toFixed(3))],
        eyeHeightM: '1.6',
        yawDeg: Math.round(yawDeg),
        pitchDeg: Math.round(pitchDeg),
        fovDeg: Math.round(fovDeg),
        orthoHeightM: orthoHeightVal,
      };
      return { passes, camera };
    },
  }), [cameraMode, yawDeg, pitchDeg, fovDeg, eyeAnchor, origin, selectedRoom]);

  // Pointer drag orbit/pan/look + click raycast surface selection
  const dragRef = useRef<{
    kind: 'orbit' | 'pan';
    x: number;
    y: number;
    yaw: number;
    pitch: number;
    panX: number;
    panZ: number;
    moved: boolean;
  } | null>(null);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const isPan = cameraMode === 'dollhouse' && (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey));
    if (!isPan && e.button !== 0) return;
    dragRef.current = {
      kind: isPan ? 'pan' : 'orbit',
      x: e.clientX,
      y: e.clientY,
      yaw: yawDeg,
      pitch: pitchDeg,
      panX: panXZ[0],
      panZ: panXZ[1],
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.hypot(dx, dy) > 4) d.moved = true;
    if (!d.moved) return;
    if (d.kind === 'pan') {
      const ctx = engineRef.current;
      const host = hostRef.current;
      const worldPerPx = ctx && host
        ? (ctx.orthoCam.top - ctx.orthoCam.bottom) / Math.max(120, host.clientHeight)
        : 0.02;
      const yawRad = THREE.MathUtils.degToRad(d.yaw);
      const nextX = d.panX - dx * worldPerPx * Math.cos(yawRad) - dy * worldPerPx * Math.sin(yawRad);
      const nextZ = d.panZ + dx * worldPerPx * Math.sin(yawRad) - dy * worldPerPx * Math.cos(yawRad);
      setPanXZ([nextX, nextZ]);
      return;
    }
    setYawDeg((d.yaw - dx * 0.45 + 360) % 360);
    const nextPitch = cameraMode === 'interior'
      ? Math.max(-45, Math.min(45, d.pitch - dy * 0.25))
      : Math.max(12, Math.min(78, d.pitch + dy * 0.3));
    setPitchDeg(nextPitch);
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    const ctx = engineRef.current;
    if (!d || d.moved || d.kind === 'pan' || !ctx || !hostRef.current) return;
    const rect = hostRef.current.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(ndc, ctx.activeCam);
    const hits = raycaster.intersectObjects(ctx.pickables, false);
    if (hits.length > 0) {
      const hit = hits[0];
      const { zoneId, surface, wallId, openingId } = hit.object.userData as {
        zoneId?: string;
        surface?: 'floor' | 'wall' | 'ceiling';
        wallId?: string;
        openingId?: string;
      };
      if (openingId) {
        setSelectedOpeningId(openingId);
        if (wallId) setSelectedWallId(wallId);
      } else if (surface === 'wall' && wallId) {
        setSelectedWallId(wallId);
        if (activeSelectedOpening && activeSelectedOpening.wallId !== wallId) {
          setSelectedOpeningId(null);
        }
      }
      if (zoneId && surface) {
        onSelectRef.current(zoneId, surface);
        if (cameraMode === 'interior' && surface === 'floor' && e.shiftKey) {
          setEyeAnchor(worldXZToSource(hit.point.x, hit.point.z, origin));
        }
      }
    }
  };

  const addOpeningOnTargetWall = (kind: 'door' | 'window') => {
    if (!onQuickAddOpening || selectedRoomWalls.length === 0) return;
    if (activeSelectedWall) {
      const info = wallLabelById.get(activeSelectedWall.id);
      const lenM = info?.lenM ?? Math.hypot(activeSelectedWall.b[0] - activeSelectedWall.a[0], activeSelectedWall.b[1] - activeSelectedWall.a[1]) * origin.scaleM;
      if (lenM >= 0.65) onQuickAddOpening(kind, activeSelectedWall.id, lenM, true);
      return;
    }
    let best = selectedRoomWalls[0];
    let bestLen = 0;
    for (const w of selectedRoomWalls) {
      const lenM = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) * origin.scaleM;
      if (lenM > bestLen) {
        bestLen = lenM;
        best = w;
      }
    }
    if (bestLen >= 0.7) onQuickAddOpening(kind, best.id, bestLen, false);
  };

  const activeWallInfo = activeSelectedWall ? wallLabelById.get(activeSelectedWall.id) : null;
  const activeOpeningWallInfo = activeSelectedOpening ? wallLabelById.get(activeSelectedOpening.wallId) : null;
  const activeOpeningWallLen = activeOpeningWallInfo?.lenM ?? 0;
  const activeOpeningWidth = activeSelectedOpening ? Number(activeSelectedOpening.widthM) : 0.9;
  const activeOpeningOffset = activeSelectedOpening ? Number(activeSelectedOpening.offsetM) : 0;
  const activeOpeningMaxOffset = Math.max(0, Number((activeOpeningWallLen - activeOpeningWidth).toFixed(3)));
  const activeOpeningMaxWidth = Math.max(0.4, Math.min(3.6, Number(activeOpeningWallLen.toFixed(3))));
  const widthPresets = (activeSelectedOpening?.kind === 'door' ? [0.8, 0.9, 1.0, 1.2, 1.5] : [0.9, 1.2, 1.5, 1.8, 2.4])
    .filter((w) => w <= activeOpeningMaxWidth + 1e-4);

  const isViewModified =
    Math.abs(yawDeg - 38) > 1 ||
    Math.abs(pitchDeg - (cameraMode === 'interior' ? -4 : 34)) > 1 ||
    Math.abs(zoomMul - 1) > 0.02 ||
    Math.hypot(panXZ[0], panXZ[1]) > 0.05 ||
    fovDeg !== 60;

  const resetCameraView = () => {
    setYawDeg(38);
    setPitchDeg(cameraMode === 'interior' ? -4 : 34);
    setZoomMul(1.0);
    setPanXZ([0, 0]);
    setFovDeg(60);
    if (cameraMode === 'interior' && selectedRoom) {
      setEyeAnchor(polygonCentroid2D(selectedRoom.points));
    }
  };

  return (
    <div className="ed-spatial3d-wrap" data-mode={cameraMode}>
      <div className="ed-spatial3d-bar">
        <div className="ed-spatial3d-modes" role="group" aria-label="三维空间视角模式">
          <button type="button" aria-pressed={cameraMode === 'dollhouse'} onClick={() => onCameraModeChange('dollhouse')}>
            整层轴测 ({rooms.length} 房)
          </button>
          <button type="button" aria-pressed={cameraMode === 'interior'} onClick={() => onCameraModeChange('interior')}>
            室内人视 1.6m
          </button>
          {onSwitchSingleRoom && (
            <button type="button" onClick={onSwitchSingleRoom}>单室特写</button>
          )}
          {isViewModified && (
            <button type="button" title="重置旋转、缩放和平移视角" onClick={resetCameraView}>复位视角</button>
          )}
        </div>
        <div className="ed-spatial3d-actions">
          {activeWallInfo && (
            <span className="ed-target-wall-pill mono" title="新门窗将直接放置在此墙面">
              目标墙 {activeWallInfo.label} · {activeWallInfo.lenM.toFixed(2)}m
              <button type="button" aria-label="取消指定目标墙" onClick={() => setSelectedWallId(null)}>×</button>
            </span>
          )}
          {onQuickAddOpening && selectedRoomWalls.length > 0 && (
            <>
              <button
                type="button"
                title={activeWallInfo ? `在选中的目标墙 ${activeWallInfo.label} 添加门洞` : '点击任意 3D 墙面可指定目标墙，或自动在最长空闲墙添加门洞'}
                onClick={() => addOpeningOnTargetWall('door')}
              >
                + 门洞
              </button>
              <button
                type="button"
                title={activeWallInfo ? `在选中的目标墙 ${activeWallInfo.label} 添加窗洞` : '点击任意 3D 墙面可指定目标墙，或自动在最长空闲墙添加窗洞'}
                onClick={() => addOpeningOnTargetWall('window')}
              >
                + 窗洞
              </button>
            </>
          )}
          {onToggleStructuredOpenings && (
            <button
              type="button"
              aria-pressed={structuredOpeningsActive}
              title="开启后按已确认门窗精准扣减墙面面积与门洞踢脚线"
              onClick={onToggleStructuredOpenings}
            >
              {structuredOpeningsActive ? '✓ 精准洞口算量' : '实体洞口扣量'}
            </button>
          )}
          {cameraMode === 'interior' && (
            <label className="ed-spatial3d-fov">
              FOV {fovDeg}°
              <input type="range" min={45} max={72} step={1} value={fovDeg} onChange={(ev) => setFovDeg(Number(ev.target.value))} />
            </label>
          )}
          {onOpenRenderPanel && (
            <button type="button" className="is-primary" onClick={onOpenRenderPanel}>
              空间出图与证据卡
            </button>
          )}
        </div>
      </div>

      {selectedRoomOpenings.length > 0 && (onSetOpeningStatus || onRemoveOpening || onUpdateOpening) && (
        <div className="ed-spatial3d-openings-bar" role="region" aria-label="当前房间门窗洞口复核">
          <span className="ed-openings-label">当前房间洞口 ({selectedRoomOpenings.length})：</span>
          {selectedRoomOpenings.map((op) => {
            const hVal = Math.max(0, Number(op.headM) - Number(op.sillM)).toFixed(1);
            const wTag = wallLabelById.get(op.wallId)?.label;
            const isActive = activeSelectedOpening?.id === op.id;
            return (
              <span
                key={op.id}
                role="button"
                tabIndex={0}
                aria-pressed={isActive}
                title="点击微调沿墙位置与洞口宽度"
                className={`ed-opening-chip ${op.status === 'proposed' ? 'is-proposed' : 'is-confirmed'}${isActive ? ' is-active' : ''}`}
                onClick={() => {
                  setSelectedOpeningId(isActive ? null : op.id);
                  setSelectedWallId(op.wallId);
                }}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    setSelectedOpeningId(isActive ? null : op.id);
                    setSelectedWallId(op.wallId);
                  }
                }}
              >
                {wTag ? `${wTag} ` : ''}{op.kind === 'door' ? '门' : '窗'} {Number(op.widthM).toFixed(2)}×{hVal}m
                {op.status === 'proposed' ? ' · 待确认' : ''}
                {op.status === 'proposed' && onSetOpeningStatus && (
                  <button
                    type="button"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onSetOpeningStatus(op.id, 'confirmed');
                    }}
                  >
                    确认
                  </button>
                )}
                {onRemoveOpening && (
                  <button
                    type="button"
                    aria-label="移除洞口"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      if (selectedOpeningId === op.id) setSelectedOpeningId(null);
                      onRemoveOpening(op.id);
                    }}
                  >
                    ×
                  </button>
                )}
              </span>
            );
          })}

          {activeSelectedOpening && onUpdateOpening && activeOpeningWallLen > 0.3 && (
            <div className="ed-opening-tuner" role="group" aria-label="门窗位置与宽度微调">
              <span className="mono ed-tuner-tag">
                {activeOpeningWallInfo?.label ?? '墙段'} ({activeOpeningWallLen.toFixed(2)}m)
              </span>
              <div className="ed-opening-tuner-group">
                <span>偏移</span>
                <button
                  type="button"
                  aria-label="向左移动0.1米"
                  onClick={() => onUpdateOpening(activeSelectedOpening.id, { offsetM: Math.max(0, activeOpeningOffset - 0.1) })}
                >
                  -0.1
                </button>
                <input
                  type="range"
                  aria-label="洞口沿墙偏移米数"
                  min={0}
                  max={activeOpeningMaxOffset}
                  step={0.05}
                  value={Math.min(activeOpeningOffset, activeOpeningMaxOffset)}
                  onPointerDown={() => { sliderDragRecordedRef.current = false; }}
                  onPointerUp={() => { sliderDragRecordedRef.current = false; }}
                  onBlur={() => { sliderDragRecordedRef.current = false; }}
                  onChange={(ev) => {
                    const rec = !sliderDragRecordedRef.current;
                    sliderDragRecordedRef.current = true;
                    onUpdateOpening(activeSelectedOpening.id, { offsetM: Number(ev.target.value) }, rec);
                  }}
                />
                <button
                  type="button"
                  aria-label="向右移动0.1米"
                  onClick={() => onUpdateOpening(activeSelectedOpening.id, { offsetM: Math.min(activeOpeningMaxOffset, activeOpeningOffset + 0.1) })}
                >
                  +0.1
                </button>
                <span className="mono">{activeOpeningOffset.toFixed(2)}m</span>
              </div>
              <div className="ed-opening-tuner-group">
                <span>宽度</span>
                <button
                  type="button"
                  aria-label="减小宽度0.1米"
                  onClick={() => onUpdateOpening(activeSelectedOpening.id, { widthM: Math.max(0.4, activeOpeningWidth - 0.1) })}
                >
                  -0.1
                </button>
                <input
                  type="range"
                  aria-label="洞口宽度米数"
                  min={0.4}
                  max={activeOpeningMaxWidth}
                  step={0.05}
                  value={Math.min(activeOpeningWidth, activeOpeningMaxWidth)}
                  onPointerDown={() => { sliderDragRecordedRef.current = false; }}
                  onPointerUp={() => { sliderDragRecordedRef.current = false; }}
                  onBlur={() => { sliderDragRecordedRef.current = false; }}
                  onChange={(ev) => {
                    const rec = !sliderDragRecordedRef.current;
                    sliderDragRecordedRef.current = true;
                    onUpdateOpening(activeSelectedOpening.id, { widthM: Number(ev.target.value) }, rec);
                  }}
                />
                <button
                  type="button"
                  aria-label="增大宽度0.1米"
                  onClick={() => onUpdateOpening(activeSelectedOpening.id, { widthM: Math.min(activeOpeningMaxWidth, activeOpeningWidth + 0.1) })}
                >
                  +0.1
                </button>
                <span className="mono">{activeOpeningWidth.toFixed(2)}m</span>
              </div>
              {widthPresets.length > 0 && (
                <div className="ed-opening-presets">
                  {widthPresets.map((pw) => (
                    <button
                      key={pw}
                      type="button"
                      className={Math.abs(activeOpeningWidth - pw) < 0.02 ? 'is-preset-active' : undefined}
                      onClick={() => onUpdateOpening(activeSelectedOpening.id, { widthM: pw })}
                    >
                      {pw.toFixed(1)}m
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div
        ref={hostRef}
        className="ed-spatial3d-viewport"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onContextMenu={(e) => e.preventDefault()}
      />

      <div className="ed-spatial3d-hint mono">
        {cameraMode === 'dollhouse'
          ? `WHOLE FLOOR 2.5D // ${rooms.length} 房间 · ${topology.walls.length} 墙段（含 ${topology.walls.filter((w) => w.faces.length === 2).length} 共享墙）· ${topology.openings.filter((o) => o.status !== 'rejected').length} 洞口 · 左键旋转 / 右键或Shift平移 / 滚轮缩放 · 点击墙面或门窗编辑`
          : `INTERIOR 1.6m // ${selectedRoom?.name ?? '空间'} · FOV ${fovDeg}° · 左键环视 / 滚轮调焦 · Shift+点击地面瞬移站位`}
      </div>
    </div>
  );
});
