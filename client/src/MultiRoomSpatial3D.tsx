import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { Point2D } from '@/fastCalc';
import type { CanvasConstraint } from '@/lib/constraintSolver';
import { computeFloorplanOrigin, polygonCentroid2D, sourceToWorldXZ, worldXZToSource } from './spatial3d/coordinates';
import { buildClientWallTopology, sliceWallAroundOpenings } from './spatial3d/wallTopology';
import { parseMaterialDimensionsMm, renderMetricTextureCanvas } from './spatial3d/materialSpecimens';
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
  wallColor: string;
  wallHeightM: number;
  ceilingEnabled: boolean;
  ceilingColor: string;
};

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
  onQuickAddOpening?: (kind: 'door' | 'window', wallId: string, wallLenM: number) => void;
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
  const [eyeAnchor, setEyeAnchor] = useState<Point2D | null>(null);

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
    eyeAnchor,
    origin,
    selectedRoom,
  });
  viewStateRef.current = { cameraMode, yawDeg, pitchDeg, fovDeg, zoomMul, eyeAnchor, origin, selectedRoom };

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

        const dist = maxSpan * 2.2;
        const cx = center.x + Math.sin(yawRad) * Math.cos(pitchRad) * dist;
        const cy = center.y + Math.sin(pitchRad) * dist;
        const cz = center.z + Math.cos(yawRad) * Math.cos(pitchRad) * dist;
        orthoCam.position.set(cx, cy, cz);
        orthoCam.lookAt(center);
        ctx.activeCam = orthoCam;

        // Auto-cutaway exterior walls closest to camera so floorplan stays open
        const camDirX = cx - center.x;
        const camDirZ = cz - center.z;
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

    // Floor slabs, outlines & un-mirrored ceilings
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

      const floorGeo = new THREE.ShapeGeometry(shape);
      const dims = parseMaterialDimensionsMm(room.floorSpec, 'floor');
      const tileW = (dims.widthMm + dims.groutMm) / 1000;
      const tileL = (dims.lengthMm + dims.groutMm) / 1000;
      const posAttr = floorGeo.attributes.position;
      const uvAttr = new Float32Array(posAttr.count * 2);
      for (let i = 0; i < posAttr.count; i++) {
        const px = posAttr.getX(i);
        const py = posAttr.getY(i);
        uvAttr[i * 2] = px / Math.max(0.1, dims.isPlank ? tileL : tileW);
        uvAttr[i * 2 + 1] = py / Math.max(0.1, dims.isPlank ? tileW * 4 : tileL);
      }
      floorGeo.setAttribute('uv', new THREE.BufferAttribute(uvAttr, 2));
      floorGeo.rotateX(-Math.PI / 2);
      disposables.push(floorGeo);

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
    const coreWallMat = new THREE.MeshStandardMaterial({ color: dark ? '#2B3038' : '#DCD9D0', roughness: 0.9 });
    disposables.push(glassMat, frameMat, proposedFrameMat, coreWallMat);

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
        const wallColor = roomRec ? roomRec.room.wallColor : (dark ? '#3A404B' : '#EAE7E0');
        const wallMat = new THREE.MeshStandardMaterial({ color: wallColor, roughness: 0.85, metalness: 0.02 });
        disposables.push(wallMat);
        const { solids, frames } = sliceWallAroundOpenings(wallLen, wallH, wallOpenings);
        const sidColor = colorFromIndex(roomRec?.idx ?? wIdx, 2);

        for (const s of solids) {
          const geo = new THREE.BoxGeometry(s.x1 - s.x0, s.y1 - s.y0, thick);
          disposables.push(geo);
          const mesh = new THREE.Mesh(geo, wallMat);
          mesh.position.set((s.x0 + s.x1) * 0.5, (s.y0 + s.y1) * 0.5, 0);
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          mesh.userData = { zoneId: face.zoneId, surface: 'wall', wallId: wall.id, surfaceIdColor: sidColor };
          wallGroup.add(mesh);
          pickables.push(mesh);
        }
        for (const fr of frames) {
          const fw = fr.x1 - fr.x0;
          const fh = fr.y1 - fr.y0;
          const cx = (fr.x0 + fr.x1) * 0.5;
          const cy = (fr.y0 + fr.y1) * 0.5;
          const fMat = fr.status === 'proposed' ? proposedFrameMat : frameMat;
          if (fr.kind === 'window') {
            const paneGeo = new THREE.BoxGeometry(fw, fh, Math.max(0.02, thick * 0.2));
            const pane = new THREE.Mesh(paneGeo, glassMat);
            pane.position.set(cx, cy, 0);
            pane.userData = { zoneId: face.zoneId, surface: 'wall', wallId: wall.id, surfaceIdColor: 0x3399EE };
            wallGroup.add(pane);
            disposables.push(paneGeo);
          }
          const jambT = 0.04;
          const jL = new THREE.BoxGeometry(jambT, fh, thick + 0.02);
          const jR = new THREE.BoxGeometry(jambT, fh, thick + 0.02);
          const topF = new THREE.BoxGeometry(fw, jambT, thick + 0.02);
          const mL = new THREE.Mesh(jL, fMat); mL.position.set(fr.x0 + jambT * 0.5, cy, 0);
          const mR = new THREE.Mesh(jR, fMat); mR.position.set(fr.x1 - jambT * 0.5, cy, 0);
          const mT = new THREE.Mesh(topF, fMat); mT.position.set(cx, fr.y1 - jambT * 0.5, 0);
          wallGroup.add(mL, mR, mT);
          disposables.push(jL, jR, topF);
        }
      } else {
        // Shared wall: render each room's own half-thickness leaf across its [startM, endM] span
        const halfT = thick * 0.5;
        const usedSides: number[] = [];
        let maxWallH = 2.8;
        for (let fi = 0; fi < wall.faces.length; fi++) {
          const face = wall.faces[fi];
          const roomRec = roomById.get(face.zoneId);
          const faceH = roomRec ? roomRec.room.wallHeightM : 2.8;
          maxWallH = Math.max(maxWallH, faceH);
          const faceColor = roomRec ? roomRec.room.wallColor : (dark ? '#3A404B' : '#EAE7E0');
          const spanStart = face.startM != null
            ? Math.max(0, Number(face.startM))
            : (face.startT != null ? Math.max(0, Number(face.startT) * wallLen) : 0);
          const spanEnd = face.endM != null
            ? Math.min(wallLen, Number(face.endM))
            : (face.endT != null ? Math.min(wallLen, Number(face.endT) * wallLen) : wallLen);
          const spanLen = spanEnd - spanStart;
          if (spanLen <= 0.04) continue;

          let sideSign = fi === 0 ? 1 : -1;
          if (roomRec) {
            const toCenterDot =
              (roomRec.centroidXZ[0] - wallMidX) * localZWorldX +
              (roomRec.centroidXZ[1] - wallMidZ) * localZWorldZ;
            sideSign = toCenterDot >= 0 ? 1 : -1;
            if (usedSides.includes(sideSign)) sideSign = -sideSign;
          }
          usedSides.push(sideSign);

          // Shift wall openings into this face's local [0, spanLen] frame
          const faceOpenings: Opening[] = [];
          for (const op of wallOpenings) {
            const o0 = Number(op.offsetM);
            const o1 = o0 + Number(op.widthM);
            const c0 = Math.max(spanStart, o0);
            const c1 = Math.min(spanEnd, o1);
            if (c1 - c0 > 0.05) {
              faceOpenings.push({
                ...op,
                offsetM: (c0 - spanStart).toFixed(4),
                widthM: (c1 - c0).toFixed(4),
              });
            }
          }
          const faceMat = new THREE.MeshStandardMaterial({ color: faceColor, roughness: 0.85, metalness: 0.02 });
          disposables.push(faceMat);
          const { solids } = sliceWallAroundOpenings(spanLen, faceH, faceOpenings);
          const sidColor = colorFromIndex(roomRec?.idx ?? wIdx, 2);

          for (const s of solids) {
            const geo = new THREE.BoxGeometry(s.x1 - s.x0, s.y1 - s.y0, halfT);
            disposables.push(geo);
            const mesh = new THREE.Mesh(geo, faceMat);
            mesh.position.set(spanStart + (s.x0 + s.x1) * 0.5, (s.y0 + s.y1) * 0.5, sideSign * (halfT * 0.5));
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            mesh.userData = { zoneId: face.zoneId, surface: 'wall', wallId: wall.id, surfaceIdColor: sidColor };
            wallGroup.add(mesh);
            pickables.push(mesh);
          }
        }

        // Opening frames & window glazing span the full shared wall thickness
        const { frames } = sliceWallAroundOpenings(wallLen, maxWallH, wallOpenings);
        for (const fr of frames) {
          const fw = fr.x1 - fr.x0;
          const fh = fr.y1 - fr.y0;
          const cx = (fr.x0 + fr.x1) * 0.5;
          const cy = (fr.y0 + fr.y1) * 0.5;
          const fMat = fr.status === 'proposed' ? proposedFrameMat : frameMat;
          if (fr.kind === 'window') {
            const paneGeo = new THREE.BoxGeometry(fw, fh, Math.max(0.02, thick * 0.2));
            const pane = new THREE.Mesh(paneGeo, glassMat);
            pane.position.set(cx, cy, 0);
            pane.userData = { zoneId: wall.faces[0].zoneId, surface: 'wall', wallId: wall.id, surfaceIdColor: 0x3399EE };
            wallGroup.add(pane);
            disposables.push(paneGeo);
          }
          const jambT = 0.04;
          const jL = new THREE.BoxGeometry(jambT, fh, thick + 0.02);
          const jR = new THREE.BoxGeometry(jambT, fh, thick + 0.02);
          const topF = new THREE.BoxGeometry(fw, jambT, thick + 0.02);
          const mL = new THREE.Mesh(jL, fMat); mL.position.set(fr.x0 + jambT * 0.5, cy, 0);
          const mR = new THREE.Mesh(jR, fMat); mR.position.set(fr.x1 - jambT * 0.5, cy, 0);
          const mT = new THREE.Mesh(topF, fMat); mT.position.set(cx, fr.y1 - jambT * 0.5, 0);
          wallGroup.add(mL, mR, mT);
          disposables.push(jL, jR, topF);
        }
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
  }, [rooms, selectedZoneId, origin, topology, cameraMode, dark, scheduleRender]);

  // 4. Schedule camera render on view parameter updates
  useEffect(() => {
    scheduleRender();
  }, [cameraMode, yawDeg, pitchDeg, fovDeg, zoomMul, eyeAnchor, scheduleRender]);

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

  // Pointer drag orbit/look + click raycast surface selection
  const dragRef = useRef<{ x: number; y: number; yaw: number; pitch: number; moved: boolean } | null>(null);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    dragRef.current = { x: e.clientX, y: e.clientY, yaw: yawDeg, pitch: pitchDeg, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.hypot(dx, dy) > 4) d.moved = true;
    if (!d.moved) return;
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
    if (!d || d.moved || !ctx || !hostRef.current) return;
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
      const { zoneId, surface } = hit.object.userData as { zoneId?: string; surface?: 'floor' | 'wall' | 'ceiling' };
      if (zoneId && surface) {
        onSelectRef.current(zoneId, surface);
        if (cameraMode === 'interior' && surface === 'floor' && e.shiftKey) {
          setEyeAnchor(worldXZToSource(hit.point.x, hit.point.z, origin));
        }
      }
    }
  };

  const addOpeningOnLongestWall = (kind: 'door' | 'window') => {
    if (!onQuickAddOpening || selectedRoomWalls.length === 0) return;
    let best = selectedRoomWalls[0];
    let bestLen = 0;
    for (const w of selectedRoomWalls) {
      const lenM = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) * origin.scaleM;
      if (lenM > bestLen) {
        bestLen = lenM;
        best = w;
      }
    }
    if (bestLen >= 0.7) onQuickAddOpening(kind, best.id, bestLen);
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
        </div>
        <div className="ed-spatial3d-actions">
          {onQuickAddOpening && selectedRoomWalls.length > 0 && (
            <>
              <button type="button" title="在当前房间空闲墙段添加门洞" onClick={() => addOpeningOnLongestWall('door')}>+ 门洞</button>
              <button type="button" title="在当前房间空闲墙段添加窗洞" onClick={() => addOpeningOnLongestWall('window')}>+ 窗洞</button>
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
              <input type="range" min={55} max={65} step={1} value={fovDeg} onChange={(ev) => setFovDeg(Number(ev.target.value))} />
            </label>
          )}
          {onOpenRenderPanel && (
            <button type="button" className="is-primary" onClick={onOpenRenderPanel}>
              空间出图与证据卡
            </button>
          )}
        </div>
      </div>

      {selectedRoomOpenings.length > 0 && (onSetOpeningStatus || onRemoveOpening) && (
        <div className="ed-spatial3d-openings-bar" role="region" aria-label="当前房间门窗洞口复核">
          <span className="ed-openings-label">当前房间洞口 ({selectedRoomOpenings.length})：</span>
          {selectedRoomOpenings.map((op) => {
            const hVal = Math.max(0, Number(op.headM) - Number(op.sillM)).toFixed(1);
            return (
              <span key={op.id} className={`ed-opening-chip ${op.status === 'proposed' ? 'is-proposed' : 'is-confirmed'}`}>
                {op.kind === 'door' ? '门' : '窗'} {Number(op.widthM).toFixed(2)}×{hVal}m
                {op.status === 'proposed' ? ' · 待确认' : ''}
                {op.status === 'proposed' && onSetOpeningStatus && (
                  <button type="button" onClick={() => onSetOpeningStatus(op.id, 'confirmed')}>确认</button>
                )}
                {onRemoveOpening && (
                  <button type="button" aria-label="移除洞口" onClick={() => onRemoveOpening(op.id)}>×</button>
                )}
              </span>
            );
          })}
        </div>
      )}

      <div
        ref={hostRef}
        className="ed-spatial3d-viewport"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onWheel={(e) => {
          if (cameraMode === 'dollhouse') {
            e.preventDefault();
            setZoomMul((z) => Math.max(0.45, Math.min(3.5, z * (e.deltaY > 0 ? 0.9 : 1.1))));
          }
        }}
      />

      <div className="ed-spatial3d-hint mono">
        {cameraMode === 'dollhouse'
          ? `WHOLE FLOOR 2.5D // ${rooms.length} 房间 · ${topology.walls.length} 墙段（含 ${topology.walls.filter((w) => w.faces.length === 2).length} 共享墙）· ${topology.openings.filter((o) => o.status !== 'rejected').length} 洞口 · 拖拽旋转 · 点击地面/墙面联动选材`
          : `INTERIOR 1.6m // ${selectedRoom?.name ?? '空间'} · FOV ${fovDeg}° · 拖拽环视 · Shift+点击地面瞬移站位`}
      </div>
    </div>
  );
});
