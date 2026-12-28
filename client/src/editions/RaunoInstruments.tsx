import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { StudioTab } from './useAuroraEngine';

export type LayerChannelId = 'floor' | 'wall' | 'ceiling' | 'detail';

export interface LayerChannelSpec {
  id: LayerChannelId;
  index: string;
  channel: string;
  label: string;
  shortLabel: string;
}

export const AURORA_LAYER_CHANNELS: readonly LayerChannelSpec[] = [
  { id: 'floor', index: '01', channel: 'L1', label: '地面', shortLabel: '地面' },
  { id: 'wall', index: '02', channel: 'L2', label: '墙面', shortLabel: '墙面' },
  { id: 'ceiling', index: '03', channel: 'L3', label: '吊顶', shortLabel: '吊顶' },
  { id: 'detail', index: '04', channel: 'L4', label: '节点', shortLabel: '节点' },
] as const;

const STUDIO_TAB_INDEX: Record<StudioTab, number> = {
  plan: 0,
  compare: 1,
  discover: 2,
  schedule: 3,
  tectonic: 4,
};

/* ==========================================================================
 * 1. RAUNO BARCODE CALIPER GAUGE (Top-left optical step indicator)
 * ========================================================================== */
export function RaunoBarcodeGauge({
  activeTab,
  isArchive = false,
}: {
  activeTab: StudioTab;
  isArchive?: boolean;
}) {
  const activeIdx = isArchive ? -1 : STUDIO_TAB_INDEX[activeTab];
  return (
    <div className="rn-barcode" aria-hidden="true">
      <span className="rn-bc-tick" />
      <span className="rn-bc-tick" />
      {[0, 1, 2, 3, 4].map((idx) => (
        <span key={idx} className="rn-bc-group">
          <span className={`rn-bc-block ${idx === activeIdx ? 'is-active' : ''} ${isArchive ? 'is-archive' : ''}`} />
          {idx < 4 && <span className="rn-bc-tick is-soft" />}
        </span>
      ))}
    </div>
  );
}

/* ==========================================================================
 * 2. RAUNO FLASHLIGHT SPECULAR-RIM TABS
 * ========================================================================== */
export interface FlashlightTabItem<T extends string = string> {
  id: T;
  stepNo: string;
  label: string;
  badge?: ReactNode;
  disabled?: boolean;
}

export function RaunoFlashlightTabs<T extends string>({
  items,
  activeId,
  onSelect,
  ariaLabel = '主工作流程切换',
}: {
  items: readonly FlashlightTabItem<T>[];
  activeId: T;
  onSelect: (id: T) => void;
  ariaLabel?: string;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [glider, setGlider] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    const sync = () => {
      const btn = btnRefs.current[activeId];
      if (!btn || !trackRef.current) {
        setGlider((g) => (g.ready ? { ...g, ready: false } : g));
        return;
      }
      setGlider({
        left: btn.offsetLeft,
        width: btn.offsetWidth,
        ready: true,
      });
    };
    sync();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    if (ro && trackRef.current) {
      ro.observe(trackRef.current);
      for (const el of Object.values(btnRefs.current)) {
        if (el) ro.observe(el);
      }
    }
    window.addEventListener('resize', sync);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, [activeId, items]);

  return (
    <div ref={trackRef} className="rn-fl-track" role="tablist" aria-label={ariaLabel}>
      <span
        className="rn-fl-glider"
        aria-hidden="true"
        style={{
          width: `${glider.width}px`,
          transform: `translate3d(${glider.left}px, 0, 0)`,
          opacity: glider.ready ? 1 : 0,
        }}
      />
      {items.map((item) => {
        const active = item.id === activeId;
        return (
          <button
            key={item.id}
            ref={(el) => { btnRefs.current[item.id] = el; }}
            type="button"
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            disabled={item.disabled}
            className={`rn-fl-btn ${active ? 'is-on' : ''}`}
            onClick={() => onSelect(item.id)}
            onKeyDown={(e) => {
              const enabled = items.filter((it) => !it.disabled);
              if (enabled.length < 2) return;
              const cur = enabled.findIndex((it) => it.id === item.id);
              let nextIdx = -1;
              if (e.key === 'ArrowRight') nextIdx = (cur + 1) % enabled.length;
              else if (e.key === 'ArrowLeft') nextIdx = (cur - 1 + enabled.length) % enabled.length;
              else if (e.key === 'Home') nextIdx = 0;
              else if (e.key === 'End') nextIdx = enabled.length - 1;
              if (nextIdx >= 0) {
                e.preventDefault();
                const target = enabled[nextIdx];
                onSelect(target.id);
                btnRefs.current[target.id]?.focus();
              }
            }}
          >
            <span className="rn-fl-idx code-mono">{item.stepNo}</span>
            <span>{item.label}</span>
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}

/* ==========================================================================
 * 3. UNIFIED MONOCHROME LAYER RAIL (Rauno Flashlight Specular-Rim Switcher)
 * ========================================================================== */
export function TeLayerEncoders({
  activeChannel,
  onSelect,
}: {
  activeChannel: LayerChannelId;
  onSelect: (channel: LayerChannelId) => void;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [glider, setGlider] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    const sync = () => {
      const btn = btnRefs.current[activeChannel];
      if (!btn || !railRef.current) return;
      setGlider({ left: btn.offsetLeft, width: btn.offsetWidth, ready: true });
    };
    sync();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    if (ro && railRef.current) {
      ro.observe(railRef.current);
      for (const el of Object.values(btnRefs.current)) {
        if (el) ro.observe(el);
      }
    }
    window.addEventListener('resize', sync);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, [activeChannel]);

  return (
    <div ref={railRef} className="rn-layer-rail" role="group" aria-label="建筑构造图层切换">
      <span
        className="rn-layer-glider"
        aria-hidden="true"
        style={{
          width: `${glider.width}px`,
          transform: `translate3d(${glider.left}px, 0, 0)`,
          opacity: glider.ready ? 1 : 0,
        }}
      />
      {AURORA_LAYER_CHANNELS.map((item) => {
        const active = item.id === activeChannel;
        return (
          <button
            key={item.id}
            ref={(el) => { btnRefs.current[item.id] = el; }}
            type="button"
            className={`rn-layer-key ${active ? 'is-active' : ''}`}
            aria-pressed={active}
            title={`${item.channel} · ${item.label}`}
            aria-label={`${item.channel} ${item.label}`}
            onClick={() => onSelect(item.id)}
          >
            <span className="rn-layer-idx code-mono">{item.channel}</span>
            <span className="rn-layer-lbl">{item.shortLabel}</span>
          </button>
        );
      })}
    </div>
  );
}
