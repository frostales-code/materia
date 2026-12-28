import { useEffect, useId, useRef, useState } from 'react';
import { Box, ImageOff, RotateCcw, Sun } from 'lucide-react';
import * as THREE from 'three';
import './visualMotion.css';

export interface MaterialSwatch3DProps { imageUrl?: string; name: string; color?: string }
type SwatchControls = { reset: () => void; setLight: (value: number) => void };

export default function MaterialSwatch3D({ imageUrl, name, color }: MaterialSwatch3DProps) {
  const host = useRef<HTMLDivElement>(null);
  const lightId = useId();
  const controls = useRef<SwatchControls | null>(null);
  const [intensity, setIntensity] = useState(1.25);
  const intensityValue = useRef(intensity); intensityValue.current = intensity;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setReady(false); setError('');
    if (!imageUrl || !host.current) return;
    const container = host.current;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'low-power' });
    } catch {
      setError('当前浏览器无法显示 3D 样板');
      return;
    }
    let active = true;
    let scheduled: number | null = null;
    let texture: THREE.Texture | null = null;
    let dragging: { id: number; x: number; y: number } | null = null;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#171920');
    const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 30);
    camera.position.set(3.2, 3.0, 4.1); camera.lookAt(0, 0, 0);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFShadowMap;
    const canvas = renderer.domElement;
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `${name}的示意样板，可拖动或用方向键旋转`);
    container.appendChild(canvas);

    const edgeColor = color && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color) ? color : '#c7cbd3';
    const edge = new THREE.MeshStandardMaterial({ color: edgeColor, roughness: 0.78 });
    const face = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.78 });
    const geometry = new THREE.BoxGeometry(2.75, 0.075, 1.85);
    const panel = new THREE.Mesh(geometry, [edge, edge, face, edge, edge, edge]);
    panel.castShadow = true; panel.receiveShadow = true; panel.position.y = 0.15;
    scene.add(panel);
    const floorGeometry = new THREE.PlaneGeometry(30, 30);
    const floorMaterial = new THREE.MeshStandardMaterial({ color: '#171920', roughness: 1 });
    const floor = new THREE.Mesh(floorGeometry, floorMaterial);
    floor.rotation.x = -Math.PI / 2; floor.position.y = -0.65; floor.receiveShadow = true;
    scene.add(floor);
    const ambient = new THREE.HemisphereLight('#eef1ff', '#252732', 1.15);
    const key = new THREE.DirectionalLight('#ffffff', intensityValue.current * 2.3);
    key.position.set(-2.5, 4, 3); key.castShadow = true;
    key.shadow.mapSize.set(512, 512); key.shadow.camera.left = -4; key.shadow.camera.right = 4;
    key.shadow.camera.top = 4; key.shadow.camera.bottom = -4; key.shadow.bias = -0.001;
    scene.add(ambient, key);
    const fill = new THREE.DirectionalLight('#c4d2ff', 0.7); fill.position.set(4, 1, -2); scene.add(fill);

    function render() {
      if (!active || scheduled !== null) return;
      scheduled = window.requestAnimationFrame(() => { scheduled = null; if (active) renderer.render(scene, camera); });
    }
    const resize = () => {
      if (!active) return;
      const width = Math.max(container.clientWidth, 1), height = Math.max(container.clientHeight, 1);
      renderer.setSize(width, height, false); camera.aspect = width / height; camera.updateProjectionMatrix(); render();
    };
    const observer = new ResizeObserver(resize); observer.observe(container); resize();
    controls.current = {
      reset() { panel.rotation.set(0, 0, 0); render(); },
      setLight(value) { key.intensity = value * 2.3; render(); },
    };
    const pointerDown = (event: PointerEvent) => {
      if (!active || (event.pointerType === 'mouse' && event.button !== 0)) return;
      dragging = { id: event.pointerId, x: event.clientX, y: event.clientY };
      canvas.setPointerCapture(event.pointerId); canvas.focus({ preventScroll: true });
    };
    const pointerMove = (event: PointerEvent) => {
      if (!active || !dragging || dragging.id !== event.pointerId) return;
      panel.rotation.y += (event.clientX - dragging.x) * 0.009;
      panel.rotation.x = THREE.MathUtils.clamp(panel.rotation.x + (event.clientY - dragging.y) * 0.006, -0.65, 0.65);
      dragging.x = event.clientX; dragging.y = event.clientY; render();
    };
    const pointerEnd = (event: PointerEvent) => {
      if (dragging?.id !== event.pointerId) return;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      dragging = null;
    };
    const keyDown = (event: KeyboardEvent) => {
      if (!active || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Home') panel.rotation.set(0, 0, 0);
      if (event.key === 'ArrowLeft') panel.rotation.y -= 0.12;
      if (event.key === 'ArrowRight') panel.rotation.y += 0.12;
      if (event.key === 'ArrowUp') panel.rotation.x = Math.max(-0.65, panel.rotation.x - 0.08);
      if (event.key === 'ArrowDown') panel.rotation.x = Math.min(0.65, panel.rotation.x + 0.08);
      render();
    };
    const contextLost = (event: Event) => { event.preventDefault(); active = false; setError('3D 预览已中断，请重新打开样板'); setReady(false); };
    canvas.addEventListener('pointerdown', pointerDown); canvas.addEventListener('pointermove', pointerMove);
    canvas.addEventListener('pointerup', pointerEnd); canvas.addEventListener('pointercancel', pointerEnd);
    canvas.addEventListener('keydown', keyDown); canvas.addEventListener('webglcontextlost', contextLost);
    new THREE.TextureLoader().load(imageUrl, loaded => {
      if (!active) { loaded.dispose(); return; }
      texture = loaded; texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 4);
      face.map = texture; face.needsUpdate = true; setReady(true); render();
    }, undefined, () => { if (active) { setError('样片图片加载失败'); setReady(false); } });
    return () => {
      active = false; controls.current = null; observer.disconnect();
      if (scheduled !== null) window.cancelAnimationFrame(scheduled);
      canvas.removeEventListener('pointerdown', pointerDown); canvas.removeEventListener('pointermove', pointerMove);
      canvas.removeEventListener('pointerup', pointerEnd); canvas.removeEventListener('pointercancel', pointerEnd);
      canvas.removeEventListener('keydown', keyDown); canvas.removeEventListener('webglcontextlost', contextLost);
      texture?.dispose(); geometry.dispose(); edge.dispose(); face.dispose(); floorGeometry.dispose(); floorMaterial.dispose();
      key.shadow.dispose(); renderer.renderLists.dispose(); renderer.dispose(); renderer.forceContextLoss();
      if (canvas.parentNode === container) container.removeChild(canvas);
    };
  }, [imageUrl, name, color]);

  const unavailable = !imageUrl || Boolean(error);
  return <figure className="vm-swatch">
    <div className="vm-swatch-heading"><span><Box size={15} />样板预览</span><button type="button" onClick={() => controls.current?.reset()} disabled={!ready || unavailable} aria-label="重置样板视角" title="重置视角"><RotateCcw size={15} /></button></div>
    <div className="vm-three-stage"><div ref={host} className="vm-three-host" aria-hidden={unavailable} />{unavailable ? <div className="vm-three-fallback"><ImageOff size={27} strokeWidth={1.4} /><strong>{error || '暂无样片图片'}</strong><span>{imageUrl ? '请使用材料图片继续比选' : '补充图片后可查看示意样板'}</span></div> : !ready && <div className="vm-three-fallback"><Box size={25} strokeWidth={1.4} /><span>正在加载样板…</span></div>}<span className="vm-drag-hint" aria-hidden="true">{ready && !unavailable ? '拖动旋转' : ''}</span></div>
    <div className="vm-light-control"><Sun size={15} /><label htmlFor={lightId}>灯光</label><input id={lightId} type="range" min="0.4" max="2.3" step="0.05" value={intensity} disabled={!ready || unavailable} onChange={event => { const value = Number(event.target.value); setIntensity(value); controls.current?.setLight(value); }} /><output>{intensity.toFixed(2)}</output></div>
    <figcaption>示意灯光 · 非性能测量</figcaption>
  </figure>;
}
