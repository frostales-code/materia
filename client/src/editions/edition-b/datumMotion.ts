import { flushSync } from 'react-dom';

type DocWithVT = Document & {
  startViewTransition?: (cb: () => void) => {
    ready: Promise<void>;
    finished: Promise<void>;
    skipTransition: () => void;
  };
};

let activeSpecimenCardId: string | null = null;
let interactionLocked = false;
let navigationSequence = 0;

export function setDatumInteractionLock(locked: boolean): void {
  interactionLocked = locked;
}

export function getTravellingSpecimenId(): string | null {
  return activeSpecimenCardId;
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * T2 Navigation Continuity: Scoped View Transition wrapper.
 * Assigns `view-transition-name: dt-active-specimen` only to the single travelling
 * material card during state commit, bypassing cleanly during CAD pointer drag or reduced-motion.
 */
export function transitionDatumView(applyState: () => void, specimenCardId?: string | null): void {
  if (typeof document === 'undefined' || interactionLocked || prefersReducedMotion()) {
    applyState();
    return;
  }
  const doc = document as DocWithVT;
  if (typeof doc.startViewTransition !== 'function') {
    applyState();
    return;
  }
  // Avoid snapshotting while a heavy WebGL 3D swatch canvas is actively mounted inside Datum
  if (document.querySelector('[data-edition="b"] .dt-specimen[data-3d="true"] canvas')) {
    applyState();
    return;
  }

  const navigation = ++navigationSequence;
  activeSpecimenCardId = specimenCardId ?? null;
  document.documentElement.dataset.dtVt = 'active';
  try {
    const vt = doc.startViewTransition(() => {
      flushSync(() => {
        applyState();
      });
    });
    // Chrome rejects ready when a subsequent navigation skips this animation.
    void vt.ready.catch(() => {});
    void vt.finished.finally(() => {
      if (navigation !== navigationSequence) return;
      activeSpecimenCardId = null;
      delete document.documentElement.dataset.dtVt;
    });
  } catch {
    activeSpecimenCardId = null;
    delete document.documentElement.dataset.dtVt;
    applyState();
  }
}

/**
 * T0 Hot-Path Discrete Crossing Tracker:
 * Zero per-frame object allocation during 60fps CAD vertex/splice drag.
 * Replays a single cached WAAPI Animation ONLY when whole-pack rounding (`ceil`)
 * crosses an integer boundary (e.g. 62 -> 63 boxes) or budget threshold flips.
 */
export interface CrateCrossingTracker {
  reset: (boxes: number | null, overBudget: boolean) => void;
  onLiveSample: (
    boxes: number | null,
    overBudget: boolean,
    targets: {
      badgeEl?: HTMLElement | null;
      packEl?: HTMLElement | null;
      grandEl?: HTMLElement | null;
    },
  ) => void;
}

export function createCrateCrossingTracker(): CrateCrossingTracker {
  let prevBoxes: number | null = null;
  let prevOverBudget: boolean | null = null;
  let packAnim: Animation | null = null;
  let packAnimHost: HTMLElement | null = null;
  let badgeAnim: Animation | null = null;
  let badgeAnimHost: HTMLElement | null = null;
  let clearBadgeTimer: number | null = null;

  function replayPulse(
    el: HTMLElement | null | undefined,
    cached: Animation | null,
    cachedHost: HTMLElement | null,
    keyframes: Keyframe[],
    duration: number,
  ): [Animation | null, HTMLElement | null] {
    if (!el || typeof el.animate !== 'function' || prefersReducedMotion()) {
      return [cached, cachedHost];
    }
    if (cached && cachedHost === el) {
      cached.currentTime = 0;
      cached.play();
      return [cached, cachedHost];
    }
    const next = el.animate(keyframes, {
      duration,
      easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
    });
    return [next, el];
  }

  return {
    reset(boxes, overBudget) {
      prevBoxes = boxes;
      prevOverBudget = overBudget;
    },
    onLiveSample(boxes, overBudget, targets) {
      if (boxes != null && prevBoxes != null && boxes !== prevBoxes) {
        const delta = boxes - prevBoxes;
        const sign = delta > 0 ? `+${delta}` : `${delta}`;
        if (targets.badgeEl) {
          targets.badgeEl.textContent = `${prevBoxes} → ${boxes} 箱 (${sign} 整箱跳变)`;
          targets.badgeEl.dataset.dir = delta > 0 ? 'up' : 'down';
          targets.badgeEl.hidden = false;
          [badgeAnim, badgeAnimHost] = replayPulse(
            targets.badgeEl,
            badgeAnim,
            badgeAnimHost,
            [
              { transform: 'translate3d(0, 4px, 0) scale(0.96)', opacity: 0.45 },
              { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 },
            ],
            220,
          );
          if (clearBadgeTimer !== null) window.clearTimeout(clearBadgeTimer);
          clearBadgeTimer = window.setTimeout(() => {
            if (targets.badgeEl) targets.badgeEl.hidden = true;
          }, 1900);
        }
        [packAnim, packAnimHost] = replayPulse(
          targets.packEl,
          packAnim,
          packAnimHost,
          [
            { transform: 'translate3d(0, -3px, 0)', color: '#f4a761' },
            { transform: 'translate3d(0, 0, 0)', color: 'inherit' },
          ],
          240,
        );
      }
      if (prevOverBudget !== null && overBudget !== prevOverBudget && targets.grandEl) {
        if (!prefersReducedMotion() && typeof targets.grandEl.animate === 'function') {
          targets.grandEl.animate(
            [
              { transform: 'translate3d(0, -2px, 0)', filter: 'brightness(1.25)' },
              { transform: 'translate3d(0, 0, 0)', filter: 'brightness(1)' },
            ],
            { duration: 240, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
          );
        }
      }
      prevBoxes = boxes;
      prevOverBudget = overBudget;
    },
  };
}
