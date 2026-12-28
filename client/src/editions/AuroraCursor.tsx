import { useEffect, useRef, type RefObject } from 'react';

type CursorState =
  | 'default'
  | 'pointer'
  | 'card'
  | 'grab'
  | 'grabbing'
  | 'crosshair'
  | 'resize'
  | 'not-allowed';

const CARDS = '.ed-cmp-card, .ed-disc-card, .ed-arch-card, .ed-macro-card, .dt-card';
// Includes file pickers as well as text-like inputs.
const NATIVE_CURSOR = 'dialog[open], iframe, select, input:not([type="checkbox"]):not([type="range"]), textarea, [contenteditable]';
const RANGE_INPUT = 'input[type="range"], .dt-sheet-resize-edge';
const DISABLED = ':disabled, [aria-disabled="true"]';
const INTERACTIVE =
  'button, a, select, label, [role="button"], [role="option"], [role="tab"], input[type="checkbox"], .ea-zone-item, .ed-cmp-apply, .ed-chip, .ea-skin-option, .ds-dim-pill, .ds-lock, .dt-swatch-sq, .dt-mode-swatch';
const CROSSHAIR = '.ds-canvas :is(.ds-authoring, .ds-add-vertex)';
const HAND = '.ds-canvas[data-hand] > svg';
const GRABBABLE = '.ds-canvas :is(.ds-vertex-handle, .ds-splice-handle, .ds-push-grip, .ds-edge-hit), .ed-axon-host, .ed-cmp-3d';

export default function AuroraCursor({ rootRef }: { rootRef: RefObject<HTMLDivElement | null> }) {
  const layerRef = useRef<HTMLDivElement>(null);
  const rippleRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!rootRef.current || !layerRef.current) return;
    const root = rootRef.current;
    const layer = layerRef.current;
    const ripple = rippleRef.current;

    const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let tracking = false;
    let dragMode: 'grabbing' | 'crosshair' | null = null;
    let dragPointer: number | null = null;
    let sheenFrame = 0;
    let sheenCard: HTMLElement | null = null;
    let x = 0;
    let y = 0;

    function paintSheen() {
      sheenFrame = 0;
      if (!sheenCard?.isConnected) return;
      const rect = sheenCard.getBoundingClientRect();
      sheenCard.style.setProperty('--mx', `${x - rect.left}px`);
      sheenCard.style.setProperty('--my', `${y - rect.top}px`);
    }

    function triggerConfirmRipple(cx: number, cy: number) {
      if (!ripple) return;
      ripple.style.transform = `translate3d(${cx}px, ${cy}px, 0)`;
      ripple.classList.remove('is-burst');
      // Force single-element animation restart without layout-wide reflow
      void ripple.offsetWidth;
      ripple.classList.add('is-burst');
    }

    function hide() {
      root.classList.remove('ea-has-vector-cursor');
      delete layer.dataset.visible;
      delete layer.dataset.pressed;
      delete layer.dataset.released;
      dragPointer = null;
      dragMode = null;
      cancelAnimationFrame(sheenFrame);
      sheenFrame = 0;
      sheenCard = null;
    }

    function resolveState(target: Element): CursorState {
      if (dragMode) return dragMode;
      if (target.closest(RANGE_INPUT)) return 'resize';
      const disabledEl = target.closest(DISABLED);
      if (disabledEl && !disabledEl.closest('.ea-save-btn:disabled')) return 'not-allowed';
      if (target.closest(HAND)) return 'grab';
      if (target.closest(CROSSHAIR)) return 'crosshair';
      if (target.closest(GRABBABLE)) return 'grab';
      const interactive = target.closest(INTERACTIVE);
      if (interactive) {
        if (interactive.matches(DISABLED)) return 'not-allowed';
        return 'pointer';
      }
      if (target.closest(CARDS)) return 'card';
      return 'default';
    }

    const isSuspended = () => Boolean(document.querySelector('dialog[open]'));
    const observer = new MutationObserver(() => {
      if (isSuspended()) hide();
    });

    function move(event: PointerEvent) {
      if (
        event.pointerType !== 'mouse' ||
        !(event.target instanceof Element) ||
        event.clientX < 0 ||
        event.clientX >= window.innerWidth ||
        event.clientY < 0 ||
        event.clientY >= window.innerHeight
      ) {
        hide();
        return;
      }

      const target = event.target;
      x = event.clientX;
      y = event.clientY;
      if (isSuspended() || target.closest(NATIVE_CURSOR)) {
        hide();
        return;
      }

      const card = target.closest<HTMLElement>(CARDS);
      const state = resolveState(target);

      layer.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      if (layer.dataset.state !== state) {
        delete layer.dataset.released;
        layer.dataset.state = state;
      }
      if (!layer.dataset.visible) {
        layer.dataset.visible = 'true';
        root.classList.add('ea-has-vector-cursor');
      }

      sheenCard = card;
      if (card && !sheenFrame) sheenFrame = requestAnimationFrame(paintSheen);
    }

    function press(event: PointerEvent) {
      if (event.pointerType !== 'mouse' || isSuspended() ||
          (event.target instanceof Element && event.target.closest(NATIVE_CURSOR))) {
        hide();
        return;
      }
      if (!(event.target instanceof Element)) return;
      const middlePan = event.button === 1 && event.target.closest('.ds-canvas > svg');
      if (event.button !== 0 && !middlePan) return;
      if (middlePan || event.target.closest(HAND) || event.target.closest(GRABBABLE)) {
        dragPointer = event.pointerId;
        dragMode = 'grabbing';
        layer.dataset.state = 'grabbing';
      } else if (event.target.closest(CROSSHAIR)) {
        dragPointer = event.pointerId;
        dragMode = 'crosshair';
        layer.dataset.state = 'crosshair';
      }
      if (!layer.dataset.visible) return;
      delete layer.dataset.released;
      layer.dataset.pressed = 'true';
      if (layer.dataset.state === 'pointer' || layer.dataset.state === 'crosshair') {
        triggerConfirmRipple(event.clientX, event.clientY);
      }
    }

    function release(event: PointerEvent) {
      if (dragPointer === event.pointerId) {
        dragPointer = null;
        dragMode = null;
        if (event.target instanceof Element) {
          layer.dataset.state = resolveState(event.target);
        }
      }
      if (!layer.dataset.pressed) return;
      delete layer.dataset.pressed;
      layer.dataset.released = 'true';
    }

    function setTracking() {
      const enabled = finePointer.matches && !reducedMotion.matches;
      if (enabled === tracking) return;
      tracking = enabled;
      if (enabled) {
        root.addEventListener('pointermove', move, { passive: true, capture: true });
        root.addEventListener('pointerleave', hide);
        root.addEventListener('pointerdown', press, true);
        root.addEventListener('lostpointercapture', release);
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', hide);
        window.addEventListener('blur', hide);
        document.addEventListener('visibilitychange', hide);
        document.addEventListener('cancel', hide, true);
        document.addEventListener('close', hide, true);
        observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
      } else {
        removeTracking();
      }
    }

    function removeTracking() {
      hide();
      root.removeEventListener('pointermove', move, true);
      root.removeEventListener('pointerleave', hide);
      root.removeEventListener('pointerdown', press, true);
      root.removeEventListener('lostpointercapture', release);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', hide);
      window.removeEventListener('blur', hide);
      document.removeEventListener('visibilitychange', hide);
      document.removeEventListener('cancel', hide, true);
      document.removeEventListener('close', hide, true);
      observer.disconnect();
    }

    finePointer.addEventListener('change', setTracking);
    reducedMotion.addEventListener('change', setTracking);
    setTracking();
    return () => {
      removeTracking();
      finePointer.removeEventListener('change', setTracking);
      reducedMotion.removeEventListener('change', setTracking);
    };
  }, [rootRef]);

  return (
    <>
      <span ref={rippleRef} className="ea-cursor-ripple" aria-hidden="true" />
      <div ref={layerRef} className="ea-vector-cursor" data-state="default" aria-hidden="true">
        {/* 1. Default & Card Inspect: crisp architectural drafting dart + optional corner frame ticks */}
        <svg className="ea-cursor-glyph ea-cursor-dart" width="24" height="24" viewBox="0 0 24 24">
          <path d="M2 2 18.5 9.6 11.8 11.7 9.6 18.5Z" strokeWidth="1.45" strokeLinejoin="miter" />
          <rect x="13" y="13" width="3.2" height="3.2" className="ea-cursor-heel" />
          <g className="ea-cursor-card-ticks" fill="none" strokeWidth="1.45" strokeLinecap="square">
            <path d="M16.5 2.5h4v4" />
            <path d="M2.5 16.5v4h4" />
          </g>
        </svg>

        {/* 2. Pointer Confirmation: unmistakable Windows-grade solid architectural pointing hand */}
        <svg className="ea-cursor-glyph ea-cursor-hand" width="24" height="24" viewBox="0 0 24 24">
          <path
            d="M8 2.2c.95 0 1.65.65 1.65 1.6v5.2h.75c.82 0 1.45.58 1.55 1.35h.75c.8 0 1.42.56 1.52 1.32h.68c.82 0 1.45.62 1.45 1.45v2.75c0 2.75-1.95 4.88-4.75 4.88H9.2c-1.85 0-3.2-.95-4.15-2.55l-2.3-3.78c-.45-.74-.22-1.7.52-2.12.7-.4 1.58-.2 2.08.45l1 1.25V3.8c0-.95.7-1.6 1.65-1.6Z"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <rect x="6.5" y="18.2" width="7.8" height="2.1" rx="0.6" className="ea-cursor-hand-cuff" />
        </svg>

        {/* 3. Grab & Grabbing: solid architectural 4-way caliper / orbit handle */}
        <svg className="ea-cursor-glyph ea-cursor-grab" width="24" height="24" viewBox="0 0 24 24">
          <g className="ea-cursor-grab-arms" strokeWidth="1.3" strokeLinejoin="round">
            <path d="M12 2.5 14.8 6H9.2Z" />
            <path d="M12 21.5 14.8 18H9.2Z" />
            <path d="M2.5 12 6 9.2v5.6Z" />
            <path d="M21.5 12 18 9.2v5.6Z" />
          </g>
          <rect x="9.5" y="9.5" width="5" height="5" transform="rotate(45 12 12)" className="ea-cursor-grab-core" strokeWidth="1.2" />
        </svg>

        {/* 4. Drafting Crosshair: solid CAD reticle with pinpoint center */}
        <svg className="ea-cursor-glyph ea-cursor-crosshair" width="24" height="24" viewBox="0 0 24 24">
          <path d="M2.5 12h6.2m6.6 0h6.2M12 2.5v6.2m0 6.6v6.2" strokeWidth="3.8" />
          <path d="M2.5 12h6.2m6.6 0h6.2M12 2.5v6.2m0 6.6v6.2" strokeWidth="1.8" />
          <circle cx="12" cy="12" r="1.8" className="ea-cursor-cross-dot" />
        </svg>

        {/* 5. Horizontal Resize: solid double-headed architectural gauge arrow */}
        <svg className="ea-cursor-glyph ea-cursor-resize" width="24" height="24" viewBox="0 0 24 24">
          <path d="M2.5 12 7.5 8v2.6h9V8l5 4-5 4v-2.6h-9V16Z" strokeWidth="1.35" strokeLinejoin="miter" />
          <rect x="11.1" y="8.2" width="1.8" height="7.6" className="ea-cursor-resize-bar" />
        </svg>

        {/* 6. Not-Allowed: crisp architectural lock/prohibition ring */}
        <svg className="ea-cursor-glyph ea-cursor-disabled" width="24" height="24" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="7.5" fill="none" strokeWidth="3.6" className="ea-cursor-dis-halo" />
          <path d="M6.8 6.8 17.2 17.2" strokeWidth="3.6" className="ea-cursor-dis-halo" />
          <circle cx="12" cy="12" r="7.5" fill="none" strokeWidth="1.9" className="ea-cursor-dis-ring" />
          <path d="M6.8 6.8 17.2 17.2" strokeWidth="1.9" className="ea-cursor-dis-ring" />
        </svg>
      </div>
    </>
  );
}
