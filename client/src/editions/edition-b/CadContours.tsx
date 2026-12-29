import { useEffect, useMemo, useRef, useState } from 'react';
import type { DraftTool } from '@/DrawingSurface';
import type { AuroraEngine } from '../useAuroraEngine';
import { cadAdoption, cadDimensions, cadFeedback, cadLayers, cadRegistration, cadSelection, type CadPreviewResult, type UnitOverride } from '../studyCanvas';
import { guestUnavailable } from '../providerCapabilities';
import './cadContours.css';

function CadContourSvgMap({
  contours,
  bounds,
  preview,
  selectedSet,
  names,
  hovered,
  onHover,
  onToggle,
}: {
  contours: CadPreviewResult['contours'];
  bounds: CadPreviewResult['bounds'];
  preview?: string;
  selectedSet: Set<string>;
  names: Record<string, string>;
  hovered: string | null;
  onHover: (id: string | null) => void;
  onToggle: (id: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const plan = useMemo(() => {
    const { viewBox, project } = cadRegistration(bounds);
    return {
      viewBox,
      fontSize: Math.min(bounds.width / 42, bounds.height / 14),
      rooms: [...contours].sort((a, b) => b.areaRaw - a.areaRaw).map(c => {
        const [x, y] = project(c.centroid);
        return { id: c.id, name: c.name, points: c.points.map(p => project(p).join(',')).join(' '), x, y };
      }),
    };
  }, [contours, bounds]);

  return (
    <div>
      {failed && <p role="alert">底图加载失败，仅显示轮廓，请核对原图。</p>}
      <svg className="dt-cad-svg-map" viewBox={plan.viewBox} role="group" aria-label="CAD 闭合轮廓平面预览">
        {preview && <image href={preview} width={bounds.width} height={bounds.height}
          preserveAspectRatio="none" pointerEvents="none" onError={() => setFailed(true)} />}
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
              {(plan.rooms.length <= 12 || hovered === room.id) && <text x={room.x} y={room.y} fontSize={plan.fontSize} textAnchor="middle" dominantBaseline="central">
                {label}
              </text>}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function CadContours({ engine, onOpen, primary = false }: {
  engine: AuroraEngine; onOpen: () => void; primary?: boolean;
}) {
  const plan = engine.floorplan;
  if (!plan || !['pdf', 'dxf'].includes(plan.format)) return null;
  const reason = !engine.capabilities.cadContourExtraction ? guestUnavailable.cadContourExtraction
    : engine.hasDraft ? '请先保存或撤销当前修改，再提取轮廓'
    : engine.canvasLocked ? '请等待画布同步完成' : undefined;
  const count = plan.extracted_contour_count ?? 0;
  return <button type="button" className={primary ? 'dt-primary' : undefined} aria-haspopup="dialog"
    disabled={!!reason} title={reason} onClick={onOpen}>
    {primary ? '提取 CAD 轮廓' : '提取轮廓'}{primary && count > 0 ? ` (${count})` : ''}
  </button>;
}

export function CadContourDialog({ engine, onClose, start }: {
  engine: AuroraEngine; onClose: () => void; start: (tool: DraftTool) => void;
}) {
  const [result, setResult] = useState<CadPreviewResult>();
  const [names, setNames] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  const [adoptionFailed, setAdoptionFailed] = useState(false);
  const [bridge, setBridge] = useState(true);
  const [blocks, setBlocks] = useState(true);
  const [layers, setLayers] = useState<string[] | null>(null);
  const [unitOverride, setUnitOverride] = useState<UnitOverride>('auto');
  const [adoptOpenings, setAdoptOpenings] = useState(true);
  const [confirmScale, setConfirmScale] = useState(false);
  const [page, setPage] = useState(engine.floorplan?.page_index ?? 0);
  const [previewRevision, setPreviewRevision] = useState<number>();
  const version = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    dialog.current?.showModal();
    void load(bridge, blocks, layers, page, unitOverride);
    return () => { version.current++; };
  }, []);

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  if (!engine.floorplan) return null;

  const load = async (
    bridgeOpenings: boolean,
    includeBlocks: boolean,
    includeLayers: string[] | null,
    pageIndex = page,
    unit: UnitOverride = unitOverride,
  ) => {
    const request = ++version.current;
    setPending(true);
    setAdoptionFailed(false);
    setPreviewRevision(engine.saved?.study.revision);
    setError('');
    setConfirmScale(false);
    const response = await engine.previewContours({
      bridge_openings: bridgeOpenings,
      include_blocks: includeBlocks,
      include_layers: includeLayers,
      page_index: pageIndex,
      unit_override: unit === 'auto' ? null : unit,
    }).catch(err => ({ data: null, error: err instanceof Error ? err.message : '轮廓预览失败，请重试。' }));
    if (version.current !== request) return;
    setResult(response.data ?? undefined);
    // A null filter keeps the server visibility policy, including hidden
    // entities on a layer that also has visible geometry.
    setLayers(includeLayers);
    setPending(false);
    setError(response.error || (response.data ? '' : '底图不可用，请重试。'));
    const contours = response.data?.contours ?? [];
    const next = cadSelection(contours, selected, !stale ? names : {});
    // Truncated plans may contain hundreds of tiny symbols. Ask for a
    // deliberate selection instead of treating the first batch as rooms.
    setSelected(response.data?.report.truncation?.rooms ? [] : next.selected);
    setNames(next.names);
  };

  const active = layers ?? cadLayers(result?.layers ?? []);
  const pageChanged = page !== (engine.floorplan.page_index ?? 0);
  const stale = previewRevision !== engine.saved?.study.revision;
  const adoption = result && cadAdoption(engine.draft?.canvas, result, selected, names, pageChanged);
  const close = () => {
    version.current++;
    onClose();
  };
  const adopt = async (pageOnly: boolean, thenDraft?: DraftTool) => {
    if (stale || pending || (pageOnly ? !pageChanged : !!error)) return;
    const state = pageOnly ? cadAdoption(engine.draft?.canvas, result, [], names, true) : adoption;
    if (!state) return;
    if (state.needsConfirmation && !window.confirm(
      `将移除或覆盖 ${state.removed} 个现有分区及其材料、墙面和拼接设置。${state.losesCalibration ? '换页将清除当前校准。' : ''}可从画布工具恢复替换前的版本。确认继续？`,
    )) return;
    setPending(true);
    const ok = await engine.extractContours({
      selected_ids: state.selected_ids, name_overrides: state.name_overrides,
      bridge_openings: bridge, include_blocks: blocks, include_layers: layers,
      page_index: page, page_only: pageOnly, confirm_replace: state.needsConfirmation,
      unit_override: unitOverride === 'auto' ? null : unitOverride,
      adopt_openings: !pageOnly && adoptOpenings,
      apply_unit_scale: !pageOnly && confirmScale,
      confirmed_scale: !pageOnly && confirmScale &&
        (result?.report.scaleProvenance === 'inferred' || result?.report.scaleProvenance === 'manual_override' || unitOverride !== 'auto')
        ? result?.report.suggestedScaleFactor ?? undefined : undefined,
    });
    if (ok) {
      close();
      if (thenDraft) start(thenDraft);
    } else {
      setPending(false);
      setAdoptionFailed(true);
    }
  };
  const fallback = (tool: DraftTool) => {
    if (pageChanged) return void adopt(true, tool);
    close();
    start(tool);
  };
  const toggleRoom = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <dialog
      ref={dialog}
      onCancel={ev => { ev.preventDefault(); if (!engine.busy) close(); }}
      className="dt-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="CAD 轮廓预览"
    >
      <section className="dt-dialog dt-cad-dialog" aria-busy={pending}>
        <div className="dt-cad-review">
          <div className="dt-room">
            <h2>CAD 施工图轮廓清洗与预览</h2>
            <button autoFocus disabled={engine.busy} onClick={close}>
              关闭
            </button>
          </div>

          <div className="dt-actions">
            {(engine.floorplan.page_count ?? 1) > 1 && (
              <label>底图页{' '}
                <select disabled={engine.busy} aria-label="底图页" value={page} onChange={ev => {
                  const next = Number(ev.target.value);
                  setPage(next);
                  setLayers(null);
                  void load(bridge, blocks, null, next);
                }}>
                  {Array.from({ length: engine.floorplan.page_count! }, (_, i) =>
                    <option key={i} value={i}>第 {i + 1} 页</option>)}
                </select>
              </label>
            )}
            {engine.floorplan.format === 'dxf' && <>
              <label>
                图纸单位{' '}
                <select
                  aria-label="图纸单位"
                  disabled={engine.busy || pending}
                  value={unitOverride}
                  onChange={(ev) => {
                    const nextUnit = ev.target.value as UnitOverride;
                    setUnitOverride(nextUnit);
                    void load(bridge, blocks, layers, page, nextUnit);
                  }}
                >
                  <option value="auto">
                    自动预判{result?.report.inferredUnit ? ` (${result.report.inferredUnit})` : ''}
                  </option>
                  <option value="mm">毫米 mm (0.001 m)</option>
                  <option value="cm">厘米 cm (0.01 m)</option>
                  <option value="m">米 m (1.0 m)</option>
                  <option value="inch">英寸 inch (0.0254 m)</option>
                  <option value="ft">英尺 ft (0.3048 m)</option>
                </select>
              </label>
              <label>
                <input
                  type="checkbox"
                  disabled={engine.busy}
                  checked={bridge}
                  onChange={(ev) => {
                    setBridge(ev.target.checked);
                    void load(ev.target.checked, blocks, layers, page, unitOverride);
                  }}
                />{' '}
                桥接门洞缺口
              </label>
              <label>
                <input
                  type="checkbox"
                  disabled={engine.busy}
                  checked={blocks}
                  onChange={(ev) => {
                    setBlocks(ev.target.checked);
                    void load(bridge, ev.target.checked, layers, page, unitOverride);
                  }}
                />{' '}
                展开建筑图块
              </label>
              <label>
                <input
                  type="checkbox"
                  disabled={engine.busy}
                  checked={adoptOpenings}
                  onChange={(ev) => setAdoptOpenings(ev.target.checked)}
                />{' '}
                同步门窗洞口{result?.openings?.length ? ` (${result.openings.length})` : ''}
              </label>
            </>}
            {!pending && result?.contours.length ? (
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
                const checked = active.includes(layer.name);
                return (
                  <button
                    key={layer.name}
                    type="button"
                    aria-pressed={checked}
                    disabled={pending}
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

          {!pending && result && (
            <div className="dt-cad-feedback" role="status">
              {!!result.report.truncation?.rooms && <strong>仅显示部分候选，可能包含图例。请核对后勾选房间。</strong>}
              {result.report.evidenceSummary && (
                <span>
                  单位识别：{result.report.activeUnit || result.report.inferredUnit || result.report.unit}
                  {' · '}
                  {result.report.evidenceSummary}
                </span>
              )}
              {cadFeedback(result.report).map(message => <span key={message}>{message}</span>)}
            </div>
          )}
          {pending ? (
            <p>正在切分墙线并提取闭合区域…</p>
          ) : error ? (
            <div role="alert" className="dt-warn">{error}
              <button onClick={() => void load(bridge, blocks, layers)}>重试预览</button>
            </div>
          ) : result && result.contours.length ? (
            <div className="dt-cad-preview-grid">
              <CadContourSvgMap
                contours={result.contours}
                key={page}
                bounds={result.bounds}
                preview={engine.drawingPreview && `${engine.drawingPreview}&page_index=${page}`}
                selectedSet={selectedSet}
                names={names}
                hovered={hovered}
                onHover={setHovered}
                onToggle={toggleRoom}
              />
              <div className="dt-cad-contour-list">
                {result.contours.map((c) => (
                  <div key={c.id}>
                    <div
                      className={`dt-contour ${hovered === c.id ? 'is-hovered' : ''}`}
                      title={c.sourceLayers?.join(', ') || c.layer}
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
                    <small>{cadDimensions(c, result.report)}</small>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="dt-cad-empty">
              <strong>当前设置下没有可采纳的闭合轮廓</strong>
              <p>{!active.length && result?.layers.length ? '请选中包含墙线的图层。'
                : result?.report.excludedReview ? '嵌套边界可能包含孔洞。请单独选择房间图层，或沿内墙手绘分区。'
                : engine.floorplan.format === 'pdf' ? '扫描图或断开的线段无法围成房间。请检查页码和矢量图层，或沿底图描绘。'
                : '墙线可能断开或位于图块内。请检查墙线图层、展开图块和门洞桥接设置。'}</p>
              {pageChanged && <p>继续将切换到预览页作为底图。</p>}
            </div>
          )}

          {stale && !pending && <p role="alert">方案已更新，请关闭并重新预览。</p>}
        </div>
        <div className="dt-cad-feedback">
          {!pending && !result?.contours.length && (
            <div className="dt-actions">
              <button disabled={engine.canvasLocked || stale} onClick={() => fallback('calibrate')}>关闭并校准比例</button>
              <button disabled={engine.canvasLocked || stale} onClick={() => fallback('draw')}>关闭并手绘分区</button>
            </div>
          )}
          {adoption && !pending && !error && !!result?.contours.length && (
            <span>新增 {adoption.added} · 保留 {adoption.retained} · 移除 {adoption.removed}</span>
          )}
          {!pending && !!result?.contours.length && engine.floorplan.format === 'dxf' && !result.report.scaleConfirmed &&
            result.report.suggestedScaleFactor && (
              <label>
                <input type="checkbox" checked={confirmScale} onChange={ev => setConfirmScale(ev.target.checked)} />
                确认每图纸单位为 {result.report.suggestedScaleFactor} m（{result.report.activeUnit || result.report.inferredUnit || unitOverride}，未勾选则仅用于几何提取、保持待校准）
              </label>
            )}
          {adoption?.needsConfirmation && (pageChanged || !!selected.length) && !pending && !error && (
            <p role="alert">将替换 {adoption.removed} 个现有分区，相关材料与空间设置将被移除。
              {adoption.losesCalibration && '换页后需重新校准。'}</p>
          )}
          <div className="dt-actions">
            {adoptionFailed && <p role="alert" className="dt-warn">{engine.error || '采纳未完成，请核对方案版本与比例。'}</p>}
            {!!result?.contours.length && <button className="dt-primary"
              disabled={pending || stale || engine.busy || engine.hasDraft || !selected.length || !!error}
              title={!selected.length ? '请先选择要采纳的房间' : undefined}
              onClick={() => void adopt(false)}>
              采纳所选 {selected.length} 个房间
            </button>}
            {pageChanged && <button
              disabled={pending || stale || engine.busy || engine.hasDraft}
              onClick={() => void adopt(true)}>切换此页为底图</button>}
          </div>
        </div>
      </section>
    </dialog>
  );
}
