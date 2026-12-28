import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { AxonSplice } from './lib/axonGeometry';
import type { UiPaletteId } from './uiPalettes';

export interface AxonPt2 {
  x: number;
  y: number;
}

export interface ArchitecturalAxon3DProps {
  pts: AxonPt2[];
  signedArea: number;
  yawDeg: number;
  onChangeYawDeg?: (nextDeg: number) => void;
  wallHeightM: number;
  splice?: AxonSplice | null;
  floorColor: string;
  floorGrain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood';
  floorFormatLabel: string;
  floorImageUrl?: string;
  wallColor: string;
  wallCategory?: string;
  activeDomain: 'floor' | 'wall';
  fireVeto: boolean;
  uiPalette?: UiPaletteId;
  fitRoom?: boolean;
  onWebGLUnsupported?: () => void;
}

interface Palette3DTheme {
  bg: string;
  ground: string;
  clay: string;
  clayCap: string;
  slab: string;
  keyColor: string;
  keyIntensity: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  fillIntensity: number;
  aoBlend: number;
  exposure: number;
  isDark: boolean;
}

const PALETTE_3D_THEMES: Record<UiPaletteId, Palette3DTheme> = {
  'studio-horizon': {
    bg: '#F7F8FA',
    ground: '#F7F8FA',
    clay: '#F3F2EE',
    clayCap: '#FFFFFF',
    slab: '#E1E0DB',
    keyColor: '#FFF7EC',
    keyIntensity: 1.55,
    hemiSky: '#FFFFFF',
    hemiGround: '#DDD8CE',
    hemiIntensity: 1.12,
    fillIntensity: 0.34,
    aoBlend: 0.92,
    exposure: 1.02,
    isDark: false,
  },
  travertine: {
    bg: '#F7F5F0',
    ground: '#F7F5F0',
    clay: '#F2EFE8',
    clayCap: '#FCFAF6',
    slab: '#DFDBD2',
    keyColor: '#FFF4E4',
    keyIntensity: 1.55,
    hemiSky: '#FFFDF9',
    hemiGround: '#D9D2C5',
    hemiIntensity: 1.1,
    fillIntensity: 0.32,
    aoBlend: 0.94,
    exposure: 1.02,
    isDark: false,
  },
  'kyoto-moss': {
    bg: '#F4F7F4',
    ground: '#F4F7F4',
    clay: '#EFF2EE',
    clayCap: '#FAFBF9',
    slab: '#D8DFD9',
    keyColor: '#FFFBF2',
    keyIntensity: 1.48,
    hemiSky: '#FAFCF9',
    hemiGround: '#CFD8D0',
    hemiIntensity: 1.12,
    fillIntensity: 0.34,
    aoBlend: 0.92,
    exposure: 1.02,
    isDark: false,
  },
  'nordic-fjord': {
    bg: '#F4F8FC',
    ground: '#F4F8FC',
    clay: '#EFF3F7',
    clayCap: '#FAFCFF',
    slab: '#D7DFE8',
    keyColor: '#F7FBFF',
    keyIntensity: 1.52,
    hemiSky: '#F7FBFF',
    hemiGround: '#CFD8E4',
    hemiIntensity: 1.14,
    fillIntensity: 0.36,
    aoBlend: 0.9,
    exposure: 1.02,
    isDark: false,
  },
  'sienna-brass': {
    bg: '#FAF3E9',
    ground: '#FAF3E9',
    clay: '#F5EDE1',
    clayCap: '#FDF9F2',
    slab: '#E2D4C2',
    keyColor: '#FFEED6',
    keyIntensity: 1.58,
    hemiSky: '#FFFBF3',
    hemiGround: '#DECBB4',
    hemiIntensity: 1.08,
    fillIntensity: 0.32,
    aoBlend: 0.94,
    exposure: 1.01,
    isDark: false,
  },
  'obsidian-noir': {
    bg: '#14181F',
    ground: '#14181F',
    clay: '#353B47',
    clayCap: '#4A5262',
    slab: '#262B35',
    keyColor: '#FFEAD0',
    keyIntensity: 1.65,
    hemiSky: '#B8C4D8',
    hemiGround: '#1E222B',
    hemiIntensity: 0.82,
    fillIntensity: 0.42,
    aoBlend: 1.0,
    exposure: 1.08,
    isDark: true,
  },
  'laser-optics': {
    bg: '#060A11',
    ground: '#060A11',
    clay: '#1B2536',
    clayCap: '#3A5873',
    slab: '#111A28',
    keyColor: '#D6F8FF',
    keyIntensity: 1.85,
    hemiSky: '#6FEFFF',
    hemiGround: '#0A1320',
    hemiIntensity: 0.9,
    fillIntensity: 0.5,
    aoBlend: 1.0,
    exposure: 1.12,
    isDark: true,
  },
};

function pointInPoly(p: AxonPt2, poly: AxonPt2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = (yi > p.y) !== (yj > p.y) && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return [142, 144, 148];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

/**
 * Generates paired Albedo + Bump + Roughness procedural architectural PBR maps
 * for realistic stone/porcelain/wood paving with recessed grout joints (zero cartoon wireframes).
 */
function buildFloorPbrTextures(
  baseHex: string,
  grain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood',
  formatLabel: string,
  fireVeto: boolean,
  sourceImg?: HTMLImageElement | null,
): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const size = 512;
  const cols = /750|800|900/.test(formatLabel) ? 2 : /1200/.test(formatLabel) ? 2 : 4;
  const rows = /750|800|900/.test(formatLabel) ? 4 : /1200/.test(formatLabel) ? 4 : 4;
  const cellW = size / cols;
  const cellH = size / rows;
  const grout = 2.6;

  const albedoCanvas = document.createElement('canvas');
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const ctx = albedoCanvas.getContext('2d')!;

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bCtx = bumpCanvas.getContext('2d')!;

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d')!;

  const [r0, g0, b0] = parseHexRgb(baseHex);
  const baseRoughByte = grain === 'gloss' ? 42 : grain === 'wood' ? 148 : grain === 'speckle' ? 212 : 186;

  // Fill grout channel base
  ctx.fillStyle = `rgb(${clampByte(r0 * 0.72)}, ${clampByte(g0 * 0.72)}, ${clampByte(b0 * 0.72)})`;
  ctx.fillRect(0, 0, size, size);
  bCtx.fillStyle = '#383838';
  bCtx.fillRect(0, 0, size, size);
  rCtx.fillStyle = '#F0F0F0';
  rCtx.fillRect(0, 0, size, size);

  // Deterministic pseudo-random helper for subtle stone/ceramic tonal variation
  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let row = 0; row < rows; row++) {
    const stagger = /1200/.test(formatLabel) && row % 2 === 1 ? cellW * 0.5 : 0;
    for (let col = -1; col <= cols; col++) {
      const x = col * cellW + stagger;
      const y = row * cellH;
      const shade = 0.96 + rand() * 0.08;
      const tx = x + grout / 2;
      const ty = y + grout / 2;
      const tw = cellW - grout;
      const th = cellH - grout;

      if (sourceImg && sourceImg.complete && sourceImg.naturalWidth > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(tx, ty, tw, th);
        ctx.clip();
        ctx.drawImage(sourceImg, tx, ty, tw, th);
        // Subtle natural batch variation veil
        ctx.fillStyle = shade >= 1
          ? `rgba(255,255,255,${((shade - 1) * 0.9).toFixed(3)})`
          : `rgba(18,20,24,${((1 - shade) * 0.85).toFixed(3)})`;
        ctx.fillRect(tx, ty, tw, th);
        ctx.restore();
      } else {
        ctx.fillStyle = `rgb(${clampByte(r0 * shade)}, ${clampByte(g0 * shade)}, ${clampByte(b0 * shade)})`;
        ctx.fillRect(tx, ty, tw, th);
      }

      // Micro-grain surface texture
      if (grain === 'speckle') {
        for (let k = 0; k < 48; k++) {
          const sx = tx + rand() * tw;
          const sy = ty + rand() * th;
          ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.14)' : 'rgba(20,22,26,0.13)';
          ctx.fillRect(sx, sy, 1.8, 1.8);
        }
      } else if (grain === 'wood') {
        ctx.strokeStyle = 'rgba(30,22,14,0.08)';
        ctx.lineWidth = 1;
        for (let k = 0; k < 10; k++) {
          const ly = ty + ((k + 0.5) / 10) * th;
          ctx.beginPath();
          ctx.moveTo(tx, ly);
          ctx.lineTo(tx + tw, ly + (rand() - 0.5) * 4);
          ctx.stroke();
        }
      }

      // Bump: flat raised tile surface with crisp chamfer lip
      bCtx.fillStyle = '#EAEAEA';
      bCtx.fillRect(tx, ty, tw, th);

      // Roughness: natural subtle variation per tile
      const rVal = clampByte(baseRoughByte + (rand() - 0.5) * 18);
      rCtx.fillStyle = `rgb(${rVal},${rVal},${rVal})`;
      rCtx.fillRect(tx, ty, tw, th);
    }
  }

  // Subtle architectural fire-veto crimson wash (only when violated)
  if (fireVeto) {
    ctx.fillStyle = 'rgba(175, 42, 32, 0.28)';
    ctx.fillRect(0, 0, size, size);
  }

  const configure = (c: HTMLCanvasElement, isColor: boolean) => {
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(0.56, 0.56);
    tex.anisotropy = 4;
    if (isColor) tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  };

  return {
    map: configure(albedoCanvas, true),
    bumpMap: configure(bumpCanvas, false),
    roughnessMap: configure(roughCanvas, false),
  };
}

/**
 * Generates subtle architectural wall material bump map (mineral matte / wood slats / wall tile)
 */
function buildWallBumpTexture(wallCategory?: string): THREE.CanvasTexture | null {
  if (!wallCategory || wallCategory === 'paint' || wallCategory === 'microcement') return null;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#E5E5E5';
  ctx.fillRect(0, 0, size, size);

  if (wallCategory === 'wood') {
    const slats = 12;
    const step = size / slats;
    ctx.fillStyle = '#555555';
    for (let i = 0; i < slats; i++) {
      ctx.fillRect(i * step, 0, 2.2, size);
    }
  } else if (wallCategory === 'tile') {
    ctx.fillStyle = '#606060';
    for (let i = 0; i < 4; i++) {
      ctx.fillRect((i * size) / 4, 0, 2, size);
      ctx.fillRect(0, (i * size) / 2, size, 2);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 1.5);
  tex.needsUpdate = true;
  return tex;
}

interface WallEntry {
  group: THREE.Group;
  fullMesh: THREE.Group;
  cutMesh: THREE.Mesh;
  outNormal: THREE.Vector3;
  midXZ: THREE.Vector3;
}

export default function ArchitecturalAxon3D({
  pts,
  splice,
  yawDeg,
  onChangeYawDeg,
  wallHeightM,
  floorColor,
  floorGrain,
  floorFormatLabel,
  floorImageUrl,
  wallColor,
  wallCategory,
  activeDomain,
  fireVeto,
  uiPalette = 'studio-horizon',
  fitRoom = false,
  onWebGLUnsupported,
}: ArchitecturalAxon3DProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  // Refs to live Three.js objects for instant zero-rebuild updates
  const engineRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.OrthographicCamera;
    composer: EffectComposer;
    gtaoPass: GTAOPass;
    renderNow: () => void;
    updateFrustum: () => void;
    roomRoot: THREE.Group;
    groundMat: THREE.MeshStandardMaterial;
    keyLight: THREE.DirectionalLight;
    fillLight: THREE.DirectionalLight;
    hemiLight: THREE.HemisphereLight;
    walls: WallEntry[];
    laserGrid: THREE.GridHelper;
    floorMat: THREE.MeshStandardMaterial;
    wallInnerMat: THREE.MeshStandardMaterial;
    wallCapMat: THREE.MeshStandardMaterial;
    wallOuterMat: THREE.MeshStandardMaterial;
    skirtingMat: THREE.MeshStandardMaterial;
    clayMat: THREE.MeshStandardMaterial;
    slabMat: THREE.MeshStandardMaterial;
    disposables: { dispose: () => void }[];
    floorTexDisposables: { dispose: () => void }[];
    wallTexDisposables: { dispose: () => void }[];
  } | null>(null);

  const dragRef = useRef<{ pointerId: number; startX: number; startYaw: number } | null>(null);
  const yawRef = useRef(yawDeg);
  yawRef.current = yawDeg;

  const SCALE = 5.4;
  const SLAB_H = 0.24;
  const WALL_T = 0.22;
  const wallH = Math.min(2.25, Math.max(1.45, wallHeightM * 0.62));

  // 1. Initialize WebGLRenderer + OrthographicCamera + Studio Lights + Native GTAOPass ONCE
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: true, // Enables clean PDF / print capture!
      });
    } catch {
      setFailed(true);
      onWebGLUnsupported?.();
      return;
    }

    const initW = Math.max(320, container.clientWidth || 520);
    const initH = Math.max(200, container.clientHeight || 242);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    renderer.localClippingEnabled = true;
    renderer.setPixelRatio(dpr);
    renderer.setSize(initW, initH, false);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.02;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const canvas = renderer.domElement;
    canvas.className = 'srp-webgl-canvas';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', '3D 建筑环境光遮蔽轴测白模（可左右拖拽旋转视角）');
    container.innerHTML = '';
    container.appendChild(canvas);

    const scene = new THREE.Scene();
    const theme = PALETTE_3D_THEMES[uiPalette] ?? PALETTE_3D_THEMES['studio-horizon'];
    scene.background = new THREE.Color(theme.bg);

    // Subtle soft studio IBL for natural architectural light wrap
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envRT.texture;
    scene.environmentIntensity = 0.32;
    pmrem.dispose();

    // Tightly-bounded OrthographicCamera -> crisp 24-bit depth buffer for silky GTAO!
    const frustumH = 4.55;
    let aspect = initW / initH;
    const camera = new THREE.OrthographicCamera(
      (-frustumH * aspect) / 2,
      (frustumH * aspect) / 2,
      frustumH / 2,
      -frustumH / 2,
      fitRoom ? 0 : 5.0,
      fitRoom ? 40 : 24.5,
    );

    // Architectural Studio 3-Point + Skylight Rig
    const hemiLight = new THREE.HemisphereLight(theme.hemiSky, theme.hemiGround, theme.hemiIntensity);
    hemiLight.position.set(0, 12, 0);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(theme.keyColor, theme.keyIntensity);
    keyLight.position.set(-7.5, 11.5, 5.5);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 2;
    keyLight.shadow.camera.far = 26;
    const sBound = 5.8;
    keyLight.shadow.camera.left = -sBound;
    keyLight.shadow.camera.right = sBound;
    keyLight.shadow.camera.top = sBound;
    keyLight.shadow.camera.bottom = -sBound;
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.025;
    keyLight.shadow.radius = 4.2;
    scene.add(keyLight);

    // Gentle cool-neutral fill light to cleanly differentiate orthogonal faces without wireframes
    const fillLight = new THREE.DirectionalLight('#EEF4FA', theme.fillIntensity);
    fillLight.position.set(8.5, 5.5, -6.0);
    scene.add(fillLight);

    // Seamless Rhino Arctic infinite ground plane (receives soft directional shadow + real GTAO contact halo!)
    const groundMat = new THREE.MeshStandardMaterial({
      color: theme.ground,
      roughness: 0.98,
      metalness: 0.0,
    });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(42, 42), groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -SLAB_H - 0.004;
    ground.receiveShadow = true;
    scene.add(ground);

    // Optical Laser Lidar coordinate grid (shown exclusively in 'laser-optics' mode)
    const laserGrid = new THREE.GridHelper(18, 30, 0x1bb8d4, 0x0f2d3e);
    laserGrid.position.y = -SLAB_H - 0.001;
    const gridMats = Array.isArray(laserGrid.material) ? laserGrid.material : [laserGrid.material];
    gridMats.forEach(m => {
      m.transparent = true;
      m.opacity = 0.32;
    });
    laserGrid.visible = uiPalette === 'laser-optics';
    scene.add(laserGrid);

    const roomRoot = new THREE.Group();
    scene.add(roomRoot);

    // Shared PBR architectural materials (0 wireframes — pure form + AO + raking light!)
    const floorMat = new THREE.MeshStandardMaterial({
      color: '#FFFFFF',
      roughness: 0.78,
      metalness: 0.02,
      bumpScale: 0.018,
    });
    const wallInnerMat = new THREE.MeshStandardMaterial({
      color: wallColor,
      roughness: 0.88,
      metalness: 0.0,
      bumpScale: 0.015,
    });
    const wallOuterMat = new THREE.MeshStandardMaterial({
      color: theme.clay,
      roughness: 0.93,
      metalness: 0.0,
    });
    const wallCapMat = new THREE.MeshStandardMaterial({
      color: theme.clayCap,
      roughness: 0.92,
      metalness: 0.0,
    });
    const skirtingMat = new THREE.MeshStandardMaterial({
      color: '#3A3E46',
      roughness: 0.45,
      metalness: 0.25,
    });
    const clayMat = new THREE.MeshStandardMaterial({
      color: theme.clay,
      roughness: 0.92,
      metalness: 0.0,
    });
    const slabMat = new THREE.MeshStandardMaterial({
      color: theme.slab,
      roughness: 0.94,
      metalness: 0.0,
    });

    // Post-processing: Multisampled RenderTarget + RenderPass + Native GTAOPass (Poisson Denoised) + OutputPass
    const rt = new THREE.WebGLRenderTarget(Math.round(initW * dpr), Math.round(initH * dpr), {
      type: THREE.HalfFloatType,
      samples: 4,
    });
    const composer = new EffectComposer(renderer, rt);
    composer.setPixelRatio(dpr);
    composer.setSize(initW, initH);

    const renderPass = new RenderPass(scene, camera);
    composer.addPass(renderPass);

    const gtaoPass = new GTAOPass(scene, camera, initW, initH);
    gtaoPass.output = GTAOPass.OUTPUT.Default;
    gtaoPass.blendIntensity = theme.aoBlend;
    gtaoPass.updateGtaoMaterial({
      radius: 0.72,
      distanceExponent: 1.45,
      thickness: 1.15,
      scale: 1.0,
      samples: 16,
      distanceFallOff: 0.85,
    });
    gtaoPass.updatePdMaterial({
      lumaPhi: 8,
      depthPhi: 2,
      normalPhi: 3,
      radius: 6,
      radiusExponent: 2,
      rings: 2,
      samples: 16,
    });
    composer.addPass(gtaoPass);

    const outputPass = new OutputPass();
    composer.addPass(outputPass);

    let rafId: number | null = null;
    const renderNow = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        composer.render();
      });
    };

    const roomBounds = new THREE.Box3();
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    const updateFrustum = () => {
      let height = frustumH;
      center.set(0, 0, 0);
      if (fitRoom && roomRoot.children.length) {
        // Frame the maquette in camera space, including the walls and slab.
        roomBounds.setFromObject(roomRoot).applyMatrix4(camera.matrixWorldInverse);
        roomBounds.getSize(size);
        roomBounds.getCenter(center);
        height = Math.max(size.y, size.x / aspect) * 1.16;
      }
      const halfH = height / 2;
      const halfW = halfH * aspect;
      camera.left = center.x - halfW;
      camera.right = center.x + halfW;
      camera.top = center.y + halfH;
      camera.bottom = center.y - halfH;
      camera.updateProjectionMatrix();
    };

    const resize = (w: number, h: number) => {
      const safeW = Math.max(200, w);
      const safeH = Math.max(160, h);
      aspect = safeW / safeH;
      updateFrustum();
      renderer.setSize(safeW, safeH, false);
      composer.setSize(safeW, safeH);
      gtaoPass.setSize(safeW, safeH);
      renderNow();
    };

    engineRef.current = {
      renderer,
      scene,
      camera,
      composer,
      gtaoPass,
      renderNow,
      updateFrustum,
      roomRoot,
      groundMat,
      keyLight,
      fillLight,
      hemiLight,
      walls: [],
      laserGrid,
      floorMat,
      wallInnerMat,
      wallCapMat,
      wallOuterMat,
      skirtingMat,
      clayMat,
      slabMat,
      disposables: [ground.geometry, groundMat, laserGrid.geometry, ...gridMats, envRT, rt, floorMat, wallInnerMat, wallCapMat, wallOuterMat, skirtingMat, clayMat, slabMat],
      floorTexDisposables: [],
      wallTexDisposables: [],
    };

    const ro = new ResizeObserver(entries => {
      const cr = entries[0]?.contentRect;
      if (cr && cr.width > 40 && cr.height > 40) {
        resize(cr.width, cr.height);
      }
    });
    ro.observe(container);

    return () => {
      ro.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
      const eng = engineRef.current;
      if (eng) {
        eng.floorTexDisposables.forEach(d => d.dispose());
        eng.wallTexDisposables.forEach(d => d.dispose());
        eng.disposables.forEach(d => d.dispose());
        eng.roomRoot.traverse(obj => {
          if (obj instanceof THREE.Mesh) obj.geometry.dispose();
        });
        eng.gtaoPass.dispose();
        eng.composer.dispose();
        eng.renderer.dispose();
      }
      engineRef.current = null;
    };
  }, []);

  // 2. Rebuild Architectural Cutaway Geometry when polygon or wallHeight changes
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng || pts.length < 3) return;

    // Dispose old room geometry
    while (eng.roomRoot.children.length > 0) {
      const child = eng.roomRoot.children[0];
      child.traverse(obj => {
        if (obj instanceof THREE.Mesh) obj.geometry.dispose();
      });
      eng.roomRoot.remove(child);
    }
    eng.walls = [];

    // Helper: map normalized 2D floor point (x, y) to Shape2D (x * SCALE, -y * SCALE)
    // Rotating by -Math.PI/2 around X maps (sx, sy, sz) -> (sx, sz, -sy) = (p.x * SCALE, sz, p.y * SCALE),
    // aligning Slab, Floor Finish, Walls, and Clay Furnishings 100% identically!
    const worldPts = pts.map(p => new THREE.Vector2(p.x * SCALE, -p.y * SCALE));
    const shape = new THREE.Shape(worldPts);

    // 2A. Extruded Architectural Floor Slab (subtle chamfered plinth, zero wireframe!)
    const slabGeo = new THREE.ExtrudeGeometry(shape, {
      depth: SLAB_H,
      bevelEnabled: true,
      bevelThickness: 0.014,
      bevelSize: 0.014,
      bevelSegments: 2,
    });
    slabGeo.rotateX(-Math.PI / 2); // Extrudes upward from 0 to +SLAB_H in exact (x, y, z) alignment!
    const slabMesh = new THREE.Mesh(slabGeo, eng.slabMat);
    slabMesh.position.y = -SLAB_H;
    slabMesh.castShadow = true;
    slabMesh.receiveShadow = true;
    eng.roomRoot.add(slabMesh);

    // 2B. Dedicated Real-Material Floor Finish Surface (world-unit planar UVs -> zero stretch!)
    const floorGeo = new THREE.ShapeGeometry(shape);
    floorGeo.rotateX(-Math.PI / 2);
    const posAttr = floorGeo.attributes.position;
    const uvs = new Float32Array(posAttr.count * 2);
    for (let i = 0; i < posAttr.count; i++) {
      uvs[i * 2] = posAttr.getX(i);
      uvs[i * 2 + 1] = posAttr.getZ(i);
    }
    floorGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    const floorMesh = new THREE.Mesh(floorGeo, eng.floorMat);
    floorMesh.position.y = 0.018;
    floorMesh.receiveShadow = true;
    floorMesh.name = 'room-floor';
    eng.roomRoot.add(floorMesh);

    // 2C. Thick Extruded Architectural Walls (Guaranteed-Outward Normals + Camera-Aware Cutaway!)
    const wallEntries: WallEntry[] = [];

    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const ax = a.x * SCALE, az = a.y * SCALE;
      const bx = b.x * SCALE, bz = b.y * SCALE;
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.max(0.05, Math.hypot(dx, dz));
      // Candidate perpendicular normal in normalized 2D floor space — verify truly outward via pointInPoly!
      let nx = dz / len;
      let nz = -dx / len;
      const testPt: AxonPt2 = {
        x: (a.x + b.x) * 0.5 + nx * 0.015,
        y: (a.y + b.y) * 0.5 + nz * 0.015,
      };
      if (pointInPoly(testPt, pts)) {
        nx = -nx;
        nz = -nz;
      }

      const midX = (ax + bx) * 0.5;
      const midZ = (az + bz) * 0.5;
      const angle = Math.atan2(-dz, dx);

      const wallGroup = new THREE.Group();
      wallGroup.position.set(midX + nx * (WALL_T * 0.5), 0, midZ + nz * (WALL_T * 0.5));
      wallGroup.rotation.y = angle;

      // Full-height solid wall assembly
      const fullGroup = new THREE.Group();
      const fullLen = len + WALL_T;
      const wallBoxGeo = new THREE.BoxGeometry(fullLen, wallH + SLAB_H, WALL_T);

      // Material order for BoxGeometry: [+x right, -x left, +y top cap, -y bottom, +z front, -z back]
      const localPlusZ = new THREE.Vector3(0, 0, 1).applyAxisAngle(new THREE.Vector3(0, 1, 0), angle);
      const outVec = new THREE.Vector3(nx, 0, nz);
      const plusZIsOutward = localPlusZ.dot(outVec) > 0;
      const wallMats = [
        eng.wallOuterMat,
        eng.wallOuterMat,
        eng.wallCapMat,
        eng.wallOuterMat,
        plusZIsOutward ? eng.wallOuterMat : eng.wallInnerMat,
        plusZIsOutward ? eng.wallInnerMat : eng.wallOuterMat,
      ];

      const wallMesh = new THREE.Mesh(wallBoxGeo, wallMats);
      wallMesh.position.y = (wallH - SLAB_H) * 0.5;
      wallMesh.castShadow = true;
      wallMesh.receiveShadow = true;
      fullGroup.add(wallMesh);

      // Architectural recessed skirting / shadow-gap detail strip at floor junction
      const skirtH = 0.095;
      const skirtGeo = new THREE.BoxGeometry(len, skirtH, 0.018);
      const skirtMesh = new THREE.Mesh(skirtGeo, eng.skirtingMat);
      const innerSign = plusZIsOutward ? -1 : 1;
      skirtMesh.position.set(0, skirtH * 0.5 + 0.018, innerSign * (WALL_T * 0.5 + 0.008));
      skirtMesh.receiveShadow = true;
      fullGroup.add(skirtMesh);

      wallGroup.add(fullGroup);

      // Clean low architectural cutaway plinth sill (shown when wall is cut away in foreground)
      const cutH = 0.045;
      const cutGeo = new THREE.BoxGeometry(fullLen, cutH, WALL_T * 0.78);
      const cutMesh = new THREE.Mesh(cutGeo, eng.wallCapMat);
      cutMesh.position.y = cutH * 0.5 + 0.01;
      cutMesh.castShadow = true;
      cutMesh.receiveShadow = true;
      cutMesh.visible = false;
      wallGroup.add(cutMesh);

      eng.roomRoot.add(wallGroup);
      wallEntries.push({
        group: wallGroup,
        fullMesh: fullGroup,
        cutMesh,
        outNormal: outVec,
        midXZ: new THREE.Vector3(midX, 0, midZ),
      });
    }
    eng.walls = wallEntries;

    // 2D. Sculptural Matte White-Clay Maquette Furnishings (Zero wireframes -> pure Rhino Arctic AO!)
    const addClayUnit = (
      cx: number,
      cy: number,
      w: number,
      d: number,
      h: number,
      style: 'counter' | 'bench' | 'plinth' | 'sofa',
    ) => {
      if (!pointInPoly({ x: cx, y: cy }, pts)) return;
      const g = new THREE.Group();
      g.position.set(cx * SCALE, 0.006, cy * SCALE);

      if (style === 'counter') {
        // Architectural reception counter with recessed shadow toe-kick + crisp cantilevered top
        const kick = new THREE.Mesh(new THREE.BoxGeometry(w * 0.9, 0.1, d * 0.84), eng.skirtingMat);
        kick.position.y = 0.05;
        kick.castShadow = true;
        kick.receiveShadow = true;
        g.add(kick);

        const body = new THREE.Mesh(new THREE.BoxGeometry(w, h - 0.14, d), eng.clayMat);
        body.position.y = 0.1 + (h - 0.14) * 0.5;
        body.castShadow = true;
        body.receiveShadow = true;
        g.add(body);

        const top = new THREE.Mesh(new THREE.BoxGeometry(w + 0.04, 0.045, d + 0.04), eng.wallCapMat);
        top.position.y = h - 0.022;
        top.castShadow = true;
        top.receiveShadow = true;
        g.add(top);
      } else if (style === 'bench') {
        // Minimalist gallery bench on dual inset plinth legs (killer underneath GTAO!)
        const seat = new THREE.Mesh(new THREE.BoxGeometry(w, 0.09, d), eng.clayMat);
        seat.position.y = h - 0.045;
        seat.castShadow = true;
        seat.receiveShadow = true;
        g.add(seat);

        for (const sx of [-w * 0.34, w * 0.34]) {
          const leg = new THREE.Mesh(new THREE.BoxGeometry(0.11, h - 0.09, d * 0.78), eng.clayMat);
          leg.position.set(sx, (h - 0.09) * 0.5, 0);
          leg.castShadow = true;
          leg.receiveShadow = true;
          g.add(leg);
        }
      } else if (style === 'plinth') {
        // Gallery plinth + subtle matte architectural sculptural cylinder
        const base = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), eng.clayMat);
        base.position.y = h * 0.5;
        base.castShadow = true;
        base.receiveShadow = true;
        g.add(base);

        const vessel = new THREE.Mesh(new THREE.CylinderGeometry(w * 0.22, w * 0.28, h * 0.65, 24), eng.wallCapMat);
        vessel.position.y = h + h * 0.325;
        vessel.castShadow = true;
        vessel.receiveShadow = true;
        g.add(vessel);
      } else {
        // Low lounge seating module with architectural backrest
        const base = new THREE.Mesh(new THREE.BoxGeometry(w, h * 0.52, d), eng.clayMat);
        base.position.y = h * 0.26;
        base.castShadow = true;
        base.receiveShadow = true;
        g.add(base);

        const back = new THREE.Mesh(new THREE.BoxGeometry(w, h * 0.58, d * 0.26), eng.clayMat);
        back.position.set(0, h * 0.52 + h * 0.22, -d * 0.37);
        back.castShadow = true;
        back.receiveShadow = true;
        g.add(back);
      }

      eng.roomRoot.add(g);
    };

    addClayUnit(-0.16, -0.22, 1.38, 0.48, 0.62, 'counter');
    addClayUnit(-0.16, -0.02, 0.88, 0.34, 0.3, 'bench');
    addClayUnit(0.18, -0.24, 0.52, 0.52, 0.42, 'plinth');
    addClayUnit(-0.24, 0.18, 0.84, 0.48, 0.44, 'sofa');

    // Fit GTAO clip box tightly around the architectural volume for razor-sharp occlusion
    eng.gtaoPass.setSceneClipBox(new THREE.Box3(new THREE.Vector3(-4.2, -0.5, -4.2), new THREE.Vector3(4.2, wallH + 0.5, 4.2)));
    eng.renderNow();
  }, [pts, wallH]);

  // Clip a second copy of the *triangulated* floor. A single concave
  // half-plane can contain disconnected islands, so never triangulate the
  // bridged outline returned for SVG fills. Ratio drags reuse the room mesh.
  useEffect(() => {
    const eng = engineRef.current;
    const floor = eng?.roomRoot.getObjectByName('room-floor');
    if (!eng || !splice || !(floor instanceof THREE.Mesh)) return;
    const { axis, direction, cut, color } = splice;
    const normal = new THREE.Vector3(axis === 'x' ? direction : 0, 0, axis === 'y' ? direction : 0);
    const finish = new THREE.MeshStandardMaterial({ color, roughness: .78,
      clippingPlanes: [new THREE.Plane(normal, -cut * SCALE * direction)] });
    const patch = new THREE.Mesh(floor.geometry, finish);
    patch.position.y = floor.position.y + .002;
    patch.receiveShadow = true;
    const seamGeometry = new THREE.BufferGeometry().setFromPoints(splice.seams.flat().map(p =>
      new THREE.Vector3(p.x * SCALE, patch.position.y + .003, p.y * SCALE)));
    const seamMaterial = new THREE.LineBasicMaterial({ color: eng.skirtingMat.color });
    const seam = new THREE.LineSegments(seamGeometry, seamMaterial);
    eng.roomRoot.add(patch, seam);
    eng.renderNow();
    return () => {
      eng.roomRoot.remove(patch, seam);
      finish.dispose();
      seamGeometry.dispose();
      seamMaterial.dispose();
      if (engineRef.current === eng) eng.renderNow();
    };
  }, [pts, wallH, splice]);

  // 3. Update Camera Orbit + Camera-Aware Wall Cutaway (60fps zero-rebuild!)
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;

    const yawRad = ((yawDeg + 15) * Math.PI) / 180;
    const pitchRad = (33 * Math.PI) / 180;
    const dist = fitRoom ? 18 : 14.5;
    const cx = Math.cos(pitchRad) * Math.sin(yawRad) * dist;
    const cy = Math.sin(pitchRad) * dist;
    const cz = Math.cos(pitchRad) * Math.cos(yawRad) * dist;

    eng.camera.position.set(cx, cy, cz);
    eng.camera.lookAt(0, wallH * 0.26, 0);
    eng.camera.updateMatrixWorld();
    eng.updateFrustum();

    // Camera-aware cutaway (handles BOTH convex & concave L-rooms!):
    // Keep only rear backdrop walls whose outward normal points AWAY from camera AND
    // whose midpoint lies on the far side of the room relative to the camera.
    const camDirXZ = new THREE.Vector3(cx, 0, cz).normalize();
    for (const w of eng.walls) {
      const normalDot = w.outNormal.dot(camDirXZ);
      const depthAlongCam = w.midXZ.dot(camDirXZ);
      const isBackdropWall = normalDot < -0.12 && depthAlongCam < 0.45;
      w.fullMesh.visible = isBackdropWall;
      w.cutMesh.visible = !isBackdropWall;
    }

    eng.renderNow();
  }, [yawDeg, wallH, pts, fitRoom]);

  // 4. Update Floor PBR Textures (Procedural + Real Swatch Image Composite)
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;

    let cancelled = false;
    const applyTextures = (img?: HTMLImageElement | null) => {
      if (cancelled || !engineRef.current) return;
      const cur = engineRef.current;
      cur.floorTexDisposables.forEach(d => d.dispose());
      const { map, bumpMap, roughnessMap } = buildFloorPbrTextures(
        floorColor,
        floorGrain,
        floorFormatLabel,
        fireVeto && activeDomain === 'floor',
        img,
      );
      cur.floorMat.map = map;
      cur.floorMat.bumpMap = bumpMap;
      cur.floorMat.roughnessMap = roughnessMap;
      cur.floorMat.roughness = floorGrain === 'gloss' ? 0.25 : 1.0; // Multiplied by roughnessMap
      cur.floorMat.bumpScale = floorGrain === 'speckle' ? 0.022 : 0.016;
      cur.floorMat.needsUpdate = true;
      cur.floorTexDisposables = [map, bumpMap, roughnessMap];
      cur.renderNow();
    };

    // Paint procedural immediately so there is zero frame flash
    applyTextures(null);

    if (floorImageUrl) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => applyTextures(img);
      img.src = floorImageUrl;
    }

    return () => {
      cancelled = true;
    };
  }, [floorColor, floorGrain, floorFormatLabel, floorImageUrl, fireVeto, activeDomain]);

  // 5. Update Wall PBR Material & Palette Lighting Atmosphere
  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;

    const theme = PALETTE_3D_THEMES[uiPalette] ?? PALETTE_3D_THEMES['studio-horizon'];
    eng.scene.background = new THREE.Color(theme.bg);
    eng.groundMat.color.set(theme.ground);
    eng.clayMat.color.set(theme.clay);
    eng.wallOuterMat.color.set(theme.clay);
    eng.wallCapMat.color.set(theme.clayCap);
    eng.slabMat.color.set(theme.slab);

    eng.keyLight.color.set(theme.keyColor);
    eng.keyLight.intensity = theme.keyIntensity;
    eng.hemiLight.color.set(theme.hemiSky);
    eng.hemiLight.groundColor.set(theme.hemiGround);
    eng.hemiLight.intensity = theme.hemiIntensity;
    eng.fillLight.intensity = theme.fillIntensity;
    eng.gtaoPass.blendIntensity = theme.aoBlend;
    eng.renderer.toneMappingExposure = theme.exposure;
    eng.laserGrid.visible = uiPalette === 'laser-optics';

    // Wall finish material
    eng.wallTexDisposables.forEach(d => d.dispose());
    const wallBump = buildWallBumpTexture(wallCategory);
    eng.wallInnerMat.color.set(fireVeto && activeDomain === 'wall' ? '#C45A4E' : wallColor);
    eng.wallInnerMat.bumpMap = wallBump;
    eng.wallInnerMat.roughness = wallCategory === 'tile' ? 0.52 : wallCategory === 'wood' ? 0.72 : 0.9;
    eng.wallInnerMat.needsUpdate = true;
    eng.wallTexDisposables = wallBump ? [wallBump] : [];

    // Skirting detail highlight when comparing wall domain
    eng.skirtingMat.color.set(activeDomain === 'wall' ? '#C9733F' : theme.isDark ? '#2A2F3A' : '#3E424A');

    eng.renderNow();
  }, [uiPalette, wallColor, wallCategory, activeDomain, fireVeto]);

  if (failed) return null;

  return (
    <div
      ref={hostRef}
      className="srp-webgl-host"
      title="左右拖动可旋转 3D 建筑轴测白模视角"
      onPointerDown={e => {
        if (!onChangeYawDeg || e.button !== 0) return;
        e.stopPropagation();
        dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startYaw: yawRef.current };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const d = dragRef.current;
        if (!d || d.pointerId !== e.pointerId || !onChangeYawDeg) return;
        e.stopPropagation();
        const next = Math.round((d.startYaw + (e.clientX - d.startX) * 0.45 + 360) % 360);
        onChangeYawDeg(next);
      }}
      onPointerUp={e => {
        if (dragRef.current?.pointerId === e.pointerId) {
          dragRef.current = null;
        }
      }}
      onPointerCancel={() => {
        dragRef.current = null;
      }}
    />
  );
}
