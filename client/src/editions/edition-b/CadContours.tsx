import { useEffect, useMemo, useRef, useState } from 'react';
import type { AuroraEngine } from '../useAuroraEngine';
import type { CadPreviewResult } from '../studyCanvas';

function CadContourSvgMap({
  contours,
  yUp,
  selectedSet,
  names,
  hovered,
  onHover,
  onToggle,
}: {
  contours: CadPreviewResult['contours'];
  yUp: boolean;
  selectedSet: Set<string>;
  names: Record<string, string>;
  hovered: string | null;
  onHover: (id: string | null) => void;
  onToggle: (id: string) => void;
}) {
  const plan = useMemo(() => {
    const pts = contours.flatMap((c) => c.points);
    if (!pts.length) return null;
    const xs = pts.map(([x]) => x);
    const ys = pts.map(([, y]) => y);
    const left = Math.min(...xs);
    const top = yUp ? Math.max(...ys) : Math.min(...ys);
    const width = Math.max(1e-3, Math.max(...xs) - left);
    const height = Math.max(1e-3, Math.max(...ys) - Math.min(...ys));
    const pad = Math.max(width, height) * 0.04;
    const yPos = (y: number) => (yUp ? top - y : y - top);
    return {
      viewBox: [-pad, -pad, width + 2 * pad, height + 2 * pad].join(' '),
      fontSize: Math.max(width / 42, height / 14),
      rooms: [...contours]
        .sort((a, b) => b.areaRaw - a.areaRaw)
        .map((c) => ({
          id: c.id,
          name: c.name,
          points: c.points.map(([x, y]) => `${x - left},${yPos(y)}`).join(' '),
          x: c.centroid[0] - left,
          y: yPos(c.centroid[1]),
        })),
    };
  }, [contours, yUp]);

  if (!plan) return null;

  return (
    <svg className="dt-cad-svg-map" viewBox={plan.viewBox} role="group" aria-label="CAD 闭合轮廓平面预览">
      {plan.rooms.map((room) => {
        const label = names[room.id] || room.name;
        const checked = selectedSet.has(room.id);
        return (
          <g
            key={room.id}
            role="checkbox"
            tabIndex={0}
            aria-label={label}
            aria-checked={checked}
            className={hovered === room.id ? 'is-hovered' : ''}
            onPointerEnter={() => onHover(room.id)}
            onPointerLeave={() => onHover(null)}
            onFocus={() => onHover(room.id)}
            onBlur={() => onHover(null)}
            onClick={() => onToggle(room.id)}
            onKeyDown={(ev) => {
              if (ev.key === ' ' || ev.key === 'Enter') {
                ev.preventDefault();
                if (!ev.repeat) onToggle(room.id);
              }
            }}
          >
            <title>{label}</title>
            <polygon points={room.points} vectorEffect="non-scaling-stroke" />
            <text x={room.x} y={room.y} fontSize={plan.fontSize} textAnchor="middle" dominantBaseline="central">
              {label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function CadContours({ engine }: { engine: AuroraEngine }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<CadPreviewResult>();
  const [names, setNames] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [bridge, setBridge] = useState(true);
  const [blocks, setBlocks] = useState(true);
  const [layers, setLayers] = useState<string[] | null>(null);
  const version = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);

  if (!engine.floorplan || !['pdf', 'dxf'].includes(engine.floorplan.format)) return null;

  const load = async (bridgeOpenings: boolean, includeBlocks: boolean, includeLayers: string[] | null) => {
    const request = ++version.current;
    setPending(true);
    setError('');
    const response = await engine.previewContours({
      bridge_openings: bridgeOpenings,
      include_blocks: includeBlocks,
      include_layers: includeLayers,
    });
    if (version.current !== request) return;
    setResult(response.data ?? undefined);
    setPending(false);
    setError(response.error || '');
    const contours = response.data?.contours ?? [];
    setSelected(contours.map((c) => c.id));
    setNames(Object.fromEntries(contours.map((c) => [c.id, c.name])));
  };

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const toggleRoom = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <>
      <button
        disabled={engine.canvasLocked}
        onClick={() => {
          setOpen(true);
          void load(bridge, blocks, layers);
        }}
      >
        提取轮廓
      </button>
      {open && (
        <dialog
          ref={dialog}
          onCancel={() => setOpen(false)}
          className="dt-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="CAD 轮廓预览"
          onKeyDown={(ev) => {
            if (ev.key === 'Escape') setOpen(false);
          }}
        >
          <section className="dt-dialog dt-cad-dialog">
            <div className="dt-room">
              <h2>CAD 施工图轮廓清洗与预览</h2>
              <button autoFocus onClick={() => setOpen(false)}>
                关闭
              </button>
            </div>

            <div className="dt-actions">
              <label>
                <input
                  type="checkbox"
                  checked={bridge}
                  onChange={(ev) => {
                    setBridge(ev.target.checked);
                    void load(ev.target.checked, blocks, layers);
                  }}
                />{' '}
                桥接门洞缺口
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={blocks}
                  onChange={(ev) => {
                    setBlocks(ev.target.checked);
                    void load(bridge, ev.target.checked, layers);
                  }}
                />{' '}
                展开建筑图块
              </label>
              {result?.contours.length ? (
                <div className="dt-tools-right">
                  <button type="button" onClick={() => setSelected(result.contours.map((c) => c.id))}>
                    全选
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setSelected(result.contours.filter((c) => !selectedSet.has(c.id)).map((c) => c.id))
                    }
                  >
                    反选
                  </button>
                </div>
              ) : null}
            </div>

            {result?.layers.length ? (
              <div className="dt-actions dt-layer-chips">
                {result.layers.map((layer) => {
                  const active = layers ?? result.layers.filter((l) => l.recommended).map((l) => l.name);
                  const checked = active.includes(layer.name);
                  return (
                    <button
                      key={layer.name}
                      type="button"
                      aria-pressed={checked}
                      onClick={() => {
                        const next = checked
                          ? active.filter((id) => id !== layer.name)
                          : [...active, layer.name];
                        setLayers(next);
                        void load(bridge, blocks, next);
                      }}
                    >
                      {layer.name} ({layer.entityCount})
                    </button>
                  );
                })}
              </div>
            ) : null}

            {pending ? (
              <p>正在切分墙线并提取闭合区域…</p>
            ) : error ? (
              <p role="alert" className="dt-warn">{error}</p>
            ) : result?.contours.length ? (
              <div className="dt-cad-preview-grid">
                <CadContourSvgMap
                  contours={result.contours}
                  yUp={engine.floorplan?.format === 'dxf'}
                  selectedSet={selectedSet}
                  names={names}
                  hovered={hovered}
                  onHover={setHovered}
                  onToggle={toggleRoom}
                />
                <div className="dt-cad-contour-list">
                  {result.contours.map((c) => (
                    <div
                      className={`dt-contour ${hovered === c.id ? 'is-hovered' : ''}`}
                      key={c.id}
                      onPointerEnter={() => setHovered(c.id)}
                      onPointerLeave={() => setHovered(null)}
                    >
                      <input
                        type="checkbox"
                        aria-label={'采纳 ' + c.name}
                        checked={selectedSet.has(c.id)}
                        onChange={() => toggleRoom(c.id)}
                      />
                      <input
                        aria-label={'轮廓名称 ' + c.name}
                        value={names[c.id] ?? ''}
                        onChange={(ev) => setNames({ ...names, [c.id]: ev.target.value })}
                      />
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p>当前图层未提取到闭合轮廓。</p>
            )}

            <button
              className="dt-primary"
              disabled={pending || engine.busy || !selected.length}
              onClick={async () => {
                if (
                  await engine.extractContours({
                    selected_ids: selected,
                    name_overrides: names,
                    bridge_openings: bridge,
                    include_blocks: blocks,
                    include_layers: layers,
                  })
                )
                  setOpen(false);
              }}
            >
              采纳所选 {selected.length} 个房间
            </button>
          </section>
        </dialog>
      )}
    </>
  );
}
