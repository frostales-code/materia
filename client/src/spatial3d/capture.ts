import * as THREE from 'three';

export type CapturedSpatialPasses = {
  width: number;
  height: number;
  base: Blob;
  edges: Blob;
  depth: Blob;
  surface_ids: Blob;
};

function pixelsToPngBlob(pixels: Uint8Array, width: number, height: number): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('Canvas 2D unavailable'));
  const imgData = ctx.createImageData(width, height);
  // Flip Y (WebGL origin is bottom-left, PNG origin is top-left)
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 4;
    const dstRow = y * width * 4;
    imgData.data.set(pixels.subarray(srcRow, srcRow + width * 4), dstRow);
  }
  ctx.putImageData(imgData, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('PNG 编码失败'))), 'image/png');
  });
}

function buildEdgePassFromSurfaceAndDepth(
  sidPixels: Uint8Array,
  depthPixels: Uint8Array,
  width: number,
  height: number,
): Promise<Blob> {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      let isEdge = false;
      if (x + 1 < width) {
        const rIdx = idx + 4;
        if (
          sidPixels[idx] !== sidPixels[rIdx] ||
          sidPixels[idx + 1] !== sidPixels[rIdx + 1] ||
          sidPixels[idx + 2] !== sidPixels[rIdx + 2] ||
          Math.abs(depthPixels[idx] - depthPixels[rIdx]) > 14
        ) isEdge = true;
      }
      if (!isEdge && y + 1 < height) {
        const bIdx = idx + width * 4;
        if (
          sidPixels[idx] !== sidPixels[bIdx] ||
          sidPixels[idx + 1] !== sidPixels[bIdx + 1] ||
          sidPixels[idx + 2] !== sidPixels[bIdx + 2] ||
          Math.abs(depthPixels[idx] - depthPixels[bIdx]) > 14
        ) isEdge = true;
      }
      const v = isEdge ? 255 : 0;
      out[idx] = v;
      out[idx + 1] = v;
      out[idx + 2] = v;
      out[idx + 3] = 255;
    }
  }
  return pixelsToPngBlob(out, width, height);
}

/**
 * Synchronized offscreen 4-pass WebGL capture (Base Albedo+AO, Surface ID Mask, Linear Depth, Structural Edges).
 * Restores all WebGLRenderer & mesh materials in try/finally without relying on preserveDrawingBuffer.
 */
export async function captureSpatialPasses(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  width = 1280,
  height = 800,
): Promise<CapturedSpatialPasses> {
  const target = new THREE.WebGLRenderTarget(width, height, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
  });

  const prevTarget = renderer.getRenderTarget();
  const prevOverride = scene.overrideMaterial;
  const prevBg = scene.background;
  const prevTone = renderer.toneMapping;
  const prevLocalClip = renderer.localClippingEnabled;
  const savedMats = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  const hiddenGizmos: THREE.Object3D[] = [];
  const tempMats: THREE.Material[] = [];

  const targetAspect = width / Math.max(1, height);
  const prevPerspAspect = camera instanceof THREE.PerspectiveCamera ? camera.aspect : null;
  const prevOrtho = camera instanceof THREE.OrthographicCamera
    ? { left: camera.left, right: camera.right, top: camera.top, bottom: camera.bottom }
    : null;

  const sideOf = (mat: THREE.Material | THREE.Material[]): THREE.Side => {
    const first = Array.isArray(mat) ? mat[0] : mat;
    return first ? first.side : THREE.FrontSide;
  };

  const clipsOf = (mat: THREE.Material | THREE.Material[]): THREE.Plane[] | null => {
    const first = Array.isArray(mat) ? mat[0] : mat;
    return first?.clippingPlanes?.length ? first.clippingPlanes : null;
  };

  try {
    renderer.localClippingEnabled = true;
    if (camera instanceof THREE.PerspectiveCamera) {
      camera.aspect = targetAspect;
      camera.updateProjectionMatrix();
    } else if (camera instanceof THREE.OrthographicCamera) {
      const halfH = (camera.top - camera.bottom) * 0.5;
      camera.left = -halfH * targetAspect;
      camera.right = halfH * targetAspect;
      camera.updateProjectionMatrix();
    }

    // Hide editor gizmos/pins during capture
    scene.traverse(obj => {
      if (obj.userData?.isGizmo && obj.visible) {
        obj.visible = false;
        hiddenGizmos.push(obj);
      }
    });

    // Pass A: True-scale textured Albedo + Lighting Base
    renderer.setRenderTarget(target);
    renderer.clear();
    renderer.render(scene, camera);
    const basePx = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, basePx);

    // Pass C: Linear Depth (preserving FrontSide/BackSide/DoubleSide & local clippingPlanes for spliced floors!)
    renderer.toneMapping = THREE.NoToneMapping;
    scene.background = new THREE.Color(0x000000);
    const depthBySide = new Map<THREE.Side, THREE.MeshDepthMaterial>();
    scene.traverse(obj => {
      if (obj instanceof THREE.Mesh && obj.visible) {
        savedMats.set(obj, obj.material);
        const s = sideOf(obj.material);
        const clips = clipsOf(obj.material);
        if (clips) {
          const dMat = new THREE.MeshDepthMaterial({ side: s, clippingPlanes: clips });
          tempMats.push(dMat);
          obj.material = dMat;
        } else {
          let dMat = depthBySide.get(s);
          if (!dMat) {
            dMat = new THREE.MeshDepthMaterial({ side: s });
            depthBySide.set(s, dMat);
            tempMats.push(dMat);
          }
          obj.material = dMat;
        }
      }
    });
    renderer.clear();
    renderer.render(scene, camera);
    const depthPx = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, depthPx);

    // Pass D: Flat Surface ID Mask (preserving material side & clippingPlanes!)
    savedMats.forEach((origMat, mesh) => {
      const sidColor = typeof mesh.userData?.surfaceIdColor === 'number' ? mesh.userData.surfaceIdColor : 0x555555;
      const flat = new THREE.MeshBasicMaterial({
        color: sidColor,
        side: sideOf(origMat),
        clippingPlanes: clipsOf(origMat),
      });
      tempMats.push(flat);
      mesh.material = flat;
    });
    renderer.clear();
    renderer.render(scene, camera);
    const sidPx = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, sidPx);

    // Encode PNGs
    const [base, depth, surface_ids, edges] = await Promise.all([
      pixelsToPngBlob(basePx, width, height),
      pixelsToPngBlob(depthPx, width, height),
      pixelsToPngBlob(sidPx, width, height),
      buildEdgePassFromSurfaceAndDepth(sidPx, depthPx, width, height),
    ]);
    return { width, height, base, edges, depth, surface_ids };
  } finally {
    for (const [mesh, mat] of savedMats) mesh.material = mat;
    for (const g of hiddenGizmos) g.visible = true;
    for (const m of tempMats) m.dispose();
    scene.overrideMaterial = prevOverride;
    scene.background = prevBg;
    renderer.toneMapping = prevTone;
    renderer.localClippingEnabled = prevLocalClip;
    renderer.setRenderTarget(prevTarget);
    if (camera instanceof THREE.PerspectiveCamera && prevPerspAspect !== null) {
      camera.aspect = prevPerspAspect;
      camera.updateProjectionMatrix();
    } else if (camera instanceof THREE.OrthographicCamera && prevOrtho) {
      camera.left = prevOrtho.left;
      camera.right = prevOrtho.right;
      camera.top = prevOrtho.top;
      camera.bottom = prevOrtho.bottom;
      camera.updateProjectionMatrix();
    }
    target.dispose();
  }
}
