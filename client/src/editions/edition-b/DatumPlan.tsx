import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  PanelRightClose,
  Pencil,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import { LiveCanvasStage } from '../EditionSharedViews';
import { formatPriceBadge, PriceSpectrumBar } from '../MaterialLibraryViews';
import { fmtArea, fmtMoney, fmtUnitPrice } from '../fmt';
import {
  spatialCrates,
  boxesLine,
  type AuroraEngine,
  type MaterialSurface,
  type NovaCard,
} from '../useAuroraEngine';
import { polygonAreaM2, type Point2D } from '@/fastCalc';
import { allocateSpatialRow, SURFACE_NAMES } from '@/spatialCost';
import { formatAreaDisplay } from '@/nova/novaShared';
import DetailDiagram from '@/DetailDiagram';
import { Specimen } from './Specimen';
import type { DraftTool } from '@/DrawingSurface';
import { CadContours, CadContourDialog } from './CadContours';
import { guestUnavailable } from '../providerCapabilities';
import { cadFeedback, type UnitOverride } from '../studyCanvas';
import { SPATIAL_SPECIMEN_PACK } from '@/spatial3d/materialSpecimens';
import { transitionDatumView } from './datumMotion';

const KEY_PANEL_STORAGE = 'aurora_datum_key_open_v2';
function readKeyOpen(): boolean {
  try {
    return localStorage.getItem(KEY_PANEL_STORAGE) === '1';
  } catch {
    return false;
  }
}

export function DatumPlan({
  engine: e,
  edit,
  theme = 'light',
  underlayMode = false,
  inspectorOpen = true,
  onToggleInspector,
  notice,
}: {
  engine: AuroraEngine;
  edit: (card: NovaCard) => void;
  theme?: 'light' | 'dark';
  underlayMode?: boolean;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  notice?: React.ReactNode;
}) {
  const file = useRef<HTMLInputElement>(null);
  const canImport = e.capabilities.floorplanImport;
  const [dragOver, setDragOver] = useState(false);
  const importFloorplan = () => {
    if (e.canImportFloorplan()) file.current?.click();
  };
  const [cadToolsOpen, setCadToolsOpen] = useState(false);
  const [cadOpen, setCadOpen] = useState(false);
  const [draftTool, setDraftTool] = useState<DraftTool | null>(null);
  const [unitChoice, setUnitChoice] = useState<UnitOverride>('auto');
  const [magicStrength, setMagicStrength] = useState<'strict' | 'normal' | 'aggressive'>('normal');
  const [manualSeals, setManualSeals] = useState<[Point2D, Point2D][]>([]);
  const closeDrawers = () => {
    setCadToolsOpen(false);
    setKeyOpen(false);
  };
  const startDraft = (tool: DraftTool) => {
    closeDrawers();
    e.setCanvasView('2d');
    setDraftTool(tool);
  };
  const openContours = () => {
    setCadToolsOpen(false);
    setCadOpen(true);
  };
  useEffect(() => {
    setDraftTool(null);
    setCadOpen(false);
    setUnitChoice('auto');
    setManualSeals([]);
  }, [e.saved?.study.id, e.floorplan?.id]);

  const rawInferred = String(e.floorplan?.cleanup_report?.activeUnit || e.floorplan?.cleanup_report?.inferredUnit || '').trim().toLowerCase();
  const inferredUnit = ['mm', 'cm', 'm', 'inch', 'ft'].includes(rawInferred) ? rawInferred : '';
  const effectiveUnitForApply = (
    unitChoice !== 'auto'
      ? unitChoice
      : (inferredUnit || null)
  ) as 'mm' | 'cm' | 'm' | 'inch' | 'ft' | null;
  const missingSpecimens = useMemo(() => {
    const skus = new Set(e.allCards.map((c) => c.sku).filter(Boolean));
    return SPATIAL_SPECIMEN_PACK.filter((s) => !skus.has(s.sku)).length;
  }, [e.allCards]);
  const [renamingZoneId, setRenamingZoneId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [keyOpen, setKeyOpen] = useState<boolean>(readKeyOpen);

  const toggleKey = () => {
    setCadToolsOpen(false);
    setKeyOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(KEY_PANEL_STORAGE, next ? '1' : '0');
      } catch {
        /* ignore storage error */
      }
      return next;
    });
  };

  const surface: MaterialSurface = e.rightTab === 'prov' ? 'floor' : e.rightTab;
  const card = e.compareCurrent;
  const zone = e.zone;
  const zones = e.source?.zones ?? [];
  const room = e.spatial.rooms[e.selectedId];
  const points = e.pointsByZone[e.selectedId] ?? zone?.points;
  const geometry = points && e.baseScaleFactor ? polygonAreaM2(points, e.activeScale) : null;
  const measured = e.measurement?.quantity;
  const disabled = !zone || e.editLocked || e.budgetDirty;
  const splice = e.selectedSplice;
  const wall = e.selectedWall;
  const ceiling = e.selectedCeiling;
  const catalog = e.spatialCatalog;

  const detailCategoryBySurface = {
    floor: 'floor_splice',
    wall: 'wall_floor',
    ceiling: 'ceiling_cove',
  } as const;
  const details = catalog.details.filter((d) => d.category === detailCategoryBySurface[surface]);
  const nodeId =
    surface === 'floor' ? splice.detailId : surface === 'wall' ? wall.detailId : ceiling.coveDetailId;
  const node = details.find((d) => d.id === nodeId);

  const surfaceRows = e.spatial.rows.filter(
    (r) => r.layer === 'material' && r.surface === surface && r.zoneIds.includes(e.selectedId),
  );
  const matchedSpatialRow = card
    ? surfaceRows.find(
        (r) => r.id === card.id || r.id === card.applyToken || r.name === card.name,
      )
    : undefined;
  const row =
    card && surface === 'floor' && e.scheme === 'baseline'
      ? (matchedSpatialRow ?? e.compareRow(card))
      : matchedSpatialRow;
  const finishRename = () => {
    const next = renameDraft.trim();
    if (zone && renamingZoneId === zone.id && !e.canvasLocked && !disabled && next && next !== zone.name) {
      e.renameRoom(next);
    }
    setRenamingZoneId(null);
  };
  const isRenaming = Boolean(zone && renamingZoneId === e.selectedId && !e.canvasLocked);

  // Per-surface allocated status & room subtotal (powers the 3 surface tabs + sticky room footer)
  const roomBreakdown = useMemo(() => {
    const emptySlot = { enabled: false, pending: false, anchorUsed: false, amount: 0 };
    const bySurface: Record<MaterialSurface, typeof emptySlot> = {
      floor: { enabled: Boolean(zone), pending: false, anchorUsed: false, amount: 0 },
      wall: { enabled: wall.enabled && wall.materialId !== 'wall-none', pending: false, anchorUsed: false, amount: 0 },
      ceiling: { enabled: ceiling.enabled && Boolean(ceiling.materialId), pending: false, anchorUsed: false, amount: 0 },
    };
    if (!e.selectedId) {
      return { bySurface, detailAmount: 0, total: null as number | null, knownSubtotal: 0, anchorUsed: false };
    }
    const zRows = e.spatial.rows.filter((r) => r.zoneIds.includes(e.selectedId));
    let known = 0;
    let detailAmount = 0;
    let anyPending = false;
    let anyAnchor = false;
    for (const r of zRows) {
      const share = Number(allocateSpatialRow(r)[e.selectedId] ?? 0);
      const isRowAnchor = Boolean(e.anchorFillEnabled && r.source?.startsWith('锚点预估'));
      if (r.amount == null) anyPending = true;
      if (isRowAnchor) anyAnchor = true;
      known += share;
      if (r.surface === 'detail') {
        detailAmount += share;
      } else if (r.layer === 'material') {
        const slot = bySurface[r.surface];
        slot.enabled = true;
        slot.amount += share;
        if (r.amount == null) slot.pending = true;
        if (isRowAnchor) slot.anchorUsed = true;
      }
    }
    return {
      bySurface,
      detailAmount,
      total: anyPending ? null : known,
      knownSubtotal: known,
      anchorUsed: anyAnchor,
    };
  }, [e.selectedId, e.spatial.rows, e.anchorFillEnabled, zone, wall.enabled, wall.materialId, ceiling.enabled, ceiling.materialId]);

  const header = zone?.name.split(' · ') || [];
  const locate = (index: number) => {
    if (!zones.length) return;
    setRenamingZoneId(null);
    e.selectZone(zones[(index + zones.length) % zones.length].id);
  };
  const compare = () => {
    transitionDatumView(() => {
      e.setCompareScope('micro');
      e.setTab('compare');
    }, card?.id);
  };

  const isDemoCard = card?.sourceKind === 'study_mock' || card?.sourceKind === 'wall_library';
  const isAnchorEstimate = Boolean(e.anchorFillEnabled && card && card.unitPrice == null && row?.unitPrice != null);
  const validSpecs = card
    ? [
        card.thickness && !/^(待核|待补|待补充|未知|—|-)$/.test(card.thickness.trim()) ? card.thickness : null,
        card.fireRating && !/^(待核|待补|待补充|未知|—|-)$/.test(card.fireRating.trim())
          ? `防火 ${card.fireRating.replace(/（模拟基准）$/, '')}`
          : null,
        surface === 'floor' && card.slipRating && !/^(待核|待补|待补充|未知|—|-)$/.test(card.slipRating.trim())
          ? `防滑 ${card.slipRating}`
          : null,
        surface === 'ceiling' && card.nrc ? `NRC ${card.nrc}` : null,
        card.packSizeM2 != null ? `${card.packSizeM2} m²/${card.packUnit || '箱'}` : null,
      ].filter(Boolean)
    : [];

  return (
    <div
      className={`dt-plan ${underlayMode ? 'is-underlay-mode' : ''} ${!inspectorOpen ? 'is-inspector-collapsed' : ''}`}
      data-underlay={underlayMode ? 'true' : undefined}
    >
      <section className="dt-paper">
        <input
          id="dt-floorplan-file"
          name="floorplan_file"
          ref={file}
          type="file"
          disabled={!canImport}
          hidden
          accept=".dxf,.pdf,.png,.jpg,.jpeg,.webp"
          onChange={(event) => {
            const picked = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (picked) void e.moveFloorplan(picked);
          }}
        />
        {!underlayMode && (
          <div className="dt-tools">
            <div className="dt-seg">
              {(['2d', 'split', '3d'] as const).map((mode, i) => (
                <button key={mode} aria-pressed={e.canvasView === mode} onClick={() => e.setCanvasView(mode)}>
                  {['平面', '双视图', '轴测'][i]}
                </button>
              ))}
            </div>
            <button aria-disabled={!canImport || e.canvasLocked || e.hasDraft}
              title={!canImport ? guestUnavailable.floorplanImport : e.hasDraft ? '请先保存或撤销当前修改' : undefined}
              onClick={importFloorplan}>
              导入底图
            </button>
            {e.capabilities.serverMaterialIntake && missingSpecimens > 0 && (
              <button
                type="button"
                disabled={e.canvasLocked || e.editLocked}
                title="一键载入 12 款地面/墙面/吊顶空间验收样板材质（标注试算参考价）"
                onClick={() => void e.seedSpecimenPack()}
              >
                载入 12 款空间样板
              </button>
            )}
            <div className="dt-tools-right">
              {e.canvasView === '2d' && (
                <button
                  className="dt-key-toggle"
                  aria-expanded={keyOpen}
                  aria-controls="dt-drawing-key"
                  title={keyOpen ? '收起区域明细栏' : '展开区域面积与图例'}
                  onClick={toggleKey}
                >
                  区域台账
                </button>
              )}
              <button
                type="button"
                aria-expanded={cadToolsOpen}
                onClick={() => { setKeyOpen(false); setCadToolsOpen((v) => !v); }}
              >
                <span>画布工具</span>
                <ChevronDown size={12} className={cadToolsOpen ? 'dt-rot-180' : ''} />
              </button>
            </div>
          </div>
        )}
        <div
          className="dt-sheet"
          data-drag-over={dragOver || undefined}
          data-view={underlayMode ? '2d' : e.canvasView}
          data-cad-tools={!underlayMode && cadToolsOpen ? 'open' : undefined}
          data-key-hidden={underlayMode || !keyOpen ? 'true' : undefined}
          onDragOver={(event) => {
            if (underlayMode || !event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={event => {
            if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragOver(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            setDragOver(false);
            const f = event.dataTransfer.files[0];
            if (f && !underlayMode) void e.moveFloorplan(f);
          }}
        >
          {!underlayMode && cadToolsOpen && (
            <div className="dt-cad-drawer">
              <select
                id="dt-cad-scheme"
                name="cad_scheme"
                aria-label="画布方案"
                value={e.scheme}
                onChange={(ev) => e.setScheme(ev.target.value as typeof e.scheme)}
              >
                <option value="baseline">方案 A · 基准</option>
                <option value="replacement">方案 B · 推演</option>
              </select>
              {canImport && e.floorplan && (
                <button disabled={e.canvasLocked || e.hasDraft} title={e.hasDraft ? '请先保存或撤销当前修改' : '移除导入的底图并恢复默认底图'} onClick={() => void e.moveFloorplan()}>
                  恢复底图
                </button>
              )}
              <CadContours engine={e} onOpen={openContours} />
              {canImport && e.floorplan?.rollback_revision && (
                <button disabled={e.canvasLocked || e.hasDraft} title={e.hasDraft ? '请先保存当前修改' : undefined} onClick={() => void e.moveFloorplan(undefined, true)}>
                  恢复替换前版本
                </button>
              )}
              {e.floorplan && (
                <details className="dt-cad-disclosure">
                  <summary>底图说明{e.floorplan.page_count ? ` · 第 ${(e.floorplan.page_index ?? 0) + 1} 页` : ''}</summary>
                  <p>{e.floorplan.filename}</p>
                  {Array.from(new Set([...e.floorplan.warnings, ...(e.floorplan.cleanup_report
                    ? cadFeedback(e.floorplan.cleanup_report) : [])])).map(text => <p key={text}>{text}</p>)}
                </details>
              )}
              <button
                disabled={!e.canExport}
                title={!e.capabilities.serverFileExports ? guestUnavailable.serverFileExports : e.hasDraft ? '请先保存当前修改' : !e.canExport ? '请先等待同步完成并核对版本' : undefined}
                onClick={() => void e.exportCadDxf(e.floorplan?.format === 'dxf' ? 'source_copy' : 'overlay')}
              >
                导出 DXF
              </button>
            </div>
          )}
          {cadOpen && e.floorplan && !underlayMode && (
            <CadContourDialog key={e.floorplan.id} engine={e} onClose={() => setCadOpen(false)} start={startDraft} />
          )}
          {!underlayMode && e.floorplan && e.canvasView !== '3d' && (
            <div className="dt-scale-magic-bar" role="region" aria-label="图纸单位调整与智能识房">
              <div className="dt-sm-group">
                <span className={`dt-sm-pill ${e.baseScaleFactor ? 'is-ok' : 'is-warn'}`}>
                  {e.baseScaleFactor
                    ? `✓ 计价比例 ${Number(e.baseScaleFactor).toPrecision(4)} m/单位`
                    : inferredUnit
                      ? `几何预判 ${inferredUnit}（未锁计价）`
                      : '比例待校准'}
                </span>
                <label className="dt-sm-field">
                  <span>单位</span>
                  <select
                    aria-label="图纸单位手动调整"
                    disabled={e.canvasLocked}
                    value={unitChoice}
                    onChange={(ev) => setUnitChoice(ev.target.value as UnitOverride)}
                  >
                    <option value="auto">自动预判{inferredUnit ? ` (${inferredUnit})` : ''}</option>
                    <option value="mm">mm (0.001 m)</option>
                    <option value="cm">cm (0.01 m)</option>
                    <option value="m">m (1.0 m)</option>
                    <option value="inch">inch (0.0254 m)</option>
                    <option value="ft">ft (0.3048 m)</option>
                  </select>
                </label>
                <button
                  type="button"
                  disabled={!effectiveUnitForApply || !e.capabilities.magicRoomPick || e.canvasLocked}
                  title={!effectiveUnitForApply ? '当前底图未预判出确定单位，请先在左侧选择单位或使用两点校准' : !e.capabilities.magicRoomPick ? guestUnavailable.magicRoomPick : `按 ${effectiveUnitForApply} 确认计价比例（同时保存当前分区草稿）`}
                  onClick={() => effectiveUnitForApply && void e.applyDrawingUnit(effectiveUnitForApply)}
                >
                  {effectiveUnitForApply ? `确认按 ${effectiveUnitForApply} 计量` : '请先选择单位'}
                </button>
                <button
                  type="button"
                  disabled={e.canvasLocked}
                  onClick={() => startDraft('calibrate')}
                >
                  两点校准
                </button>
              </div>
              <div className="dt-sm-group">
                <button
                  type="button"
                  aria-pressed={draftTool === 'magic'}
                  disabled={!e.capabilities.magicRoomPick || e.canvasLocked}
                  title={!e.capabilities.magicRoomPick ? guestUnavailable.magicRoomPick : '点一下房间空白处即可 <80ms 提取闭合分区'}
                  onClick={() => startDraft('magic')}
                >
                  魔棒识房
                </button>
                <select
                  aria-label="识房闭合强度"
                  disabled={!e.capabilities.magicRoomPick || e.canvasLocked}
                  value={magicStrength}
                  onChange={(ev) => setMagicStrength(ev.target.value as 'strict' | 'normal' | 'aggressive')}
                >
                  <option value="strict">严格闭合</option>
                  <option value="normal">标准闭合</option>
                  <option value="aggressive">强力闭合</option>
                </select>
                <button
                  type="button"
                  aria-pressed={draftTool === 'seal'}
                  disabled={!e.capabilities.magicRoomPick || e.canvasLocked}
                  title="在门洞或断墙缺口处拉一条临时封口线，防止魔棒溢流"
                  onClick={() => startDraft('seal')}
                >
                  补封口线{manualSeals.length ? ` (${manualSeals.length})` : ''}
                </button>
                {manualSeals.length > 0 && (
                  <button type="button" onClick={() => setManualSeals([])} title="清除所有临时封口线">
                    清封口
                  </button>
                )}
                <button
                  type="button"
                  disabled={!e.capabilities.magicRoomPick || e.canvasLocked}
                  title={!e.capabilities.magicRoomPick ? guestUnavailable.magicRoomPick : '自动扫描整张底图并批量添加闭合房间'}
                  onClick={() => void e.autoDetectRooms({ strength: magicStrength, unitOverride: unitChoice === 'auto' ? null : unitChoice })}
                >
                  自动识全图
                </button>
              </div>
            </div>
          )}
          <div className="dt-stage-row">
            <LiveCanvasStage engine={e} variant="b" theme={theme} force2D={underlayMode}
              drafting={underlayMode ? undefined : {
                tool: draftTool, start: startDraft, consume: () => setDraftTool(null), closeDrawers,
                contours: !cadToolsOpen && e.capabilities.cadContourExtraction && (
                  <CadContours engine={e} onOpen={openContours} primary={!zones.length} />
                ),
                magicPick: e.capabilities.magicRoomPick && e.floorplan
                  ? (pt) => e.pickMagicRoom({
                      point: pt,
                      strength: magicStrength,
                      manualSeals,
                      unitOverride: unitChoice === 'auto' ? null : unitChoice,
                    })
                  : undefined,
                manualSeals,
                onAddSeal: (seal) => setManualSeals((prev) => [...prev, seal].slice(-32)),
                onClearSeals: () => setManualSeals([]),
              }}
              onImportFloorplan={underlayMode ? undefined : importFloorplan} />
            {!underlayMode && (
            <aside id="dt-drawing-key" className="dt-drawing-key">
              <div className="dt-key-head">
                <h3>区域明细</h3>
                <button
                  type="button"
                  className="dt-key-close"
                  aria-label="收起区域明细"
                  title="收起区域明细释放画布宽度"
                  onClick={toggleKey}
                >
                  收起
                </button>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>区域</th>
                    <th>图形</th>
                    <th>计价 m²</th>
                  </tr>
                </thead>
                <tbody>
                  {zones.map((z) => {
                    const polygon = e.pointsByZone[z.id] ?? z.points;
                    const scale =
                      e.current?.spatial_inputs.scales[z.id] ??
                      (z.drawing_id === e.zone?.drawing_id ? e.baseScaleFactor : null);
                    return (
                      <tr key={z.id} data-selected={z.id === e.selectedId}>
                        <th>
                          <button onClick={() => e.selectZone(z.id)}>{z.name.split(' · ')[0]}</button>
                        </th>
                        <td ref={el => { e.refs.geometryAreaRefs.current[z.id] = el; }}>{polygon && scale ? polygonAreaM2(polygon, Number(scale)).toFixed(2) : '—'}</td>
                        <td
                          ref={(el) => {
                            e.refs.zoneAreaRefs.current[z.id] = el;
                          }}
                        >
                          {formatAreaDisplay(e.draft?.measurements[z.id]?.quantity)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {!zones.length && <p>绘制或采纳分区后显示面积。</p>}
              <div className="dt-key-bottom">
                <strong>图例 · 地面</strong>
                {[
                  ...new Map(
                    zones.map((z) => {
                      const id = e.materialKey(z.id, e.scheme);
                      const material = e.allCards.find((c) => c.applyToken === id || c.id === id);
                      return [id, material] as const;
                    }),
                  ).values(),
                ].map(
                  (m) =>
                    m && (
                      <p key={m.id}>
                        <i style={{ backgroundColor: m.color }} />
                        {m.name}
                      </p>
                    ),
                )}
              </div>
            </aside>
            )}
          </div>
          {!underlayMode && (
            <div className="dt-plan-status">
              {notice || <div className="dt-titleblock">
                <span>A-01</span>
                <strong title={e.floorplan?.filename || e.studyName}>{e.floorplan?.filename || e.studyName}</strong>
                <span>{e.canvasView === '3d' ? '轴测图' : '平面图'}　m / m²</span>
              </div>}
            </div>
          )}
        </div>
      </section>

      {!underlayMode && inspectorOpen && (
      <aside className="dt-plan-inspector" aria-label="当前分区配置栏">
        {/* 1. Single-Layer Translucent Room Switcher & Frameless 3-Surface Strip */}
        <div className="dt-channel-head">
          {isRenaming ? (
            <form
              className="dt-rename-form"
              onSubmit={(ev) => { ev.preventDefault(); finishRename(); }}
              onBlur={(ev) => {
                if (!ev.currentTarget.contains(ev.relatedTarget)) finishRename();
              }}
            >
              <input
                autoFocus
                aria-label="分区名称"
                value={renameDraft}
                maxLength={200}
                disabled={disabled || e.canvasLocked}
                onChange={(ev) => setRenameDraft(ev.target.value)}
                onKeyDown={(ev) => {
                  if (!ev.nativeEvent.isComposing && ev.key === 'Escape') setRenamingZoneId(null);
                }}
              />
              <button
                type="submit"
                disabled={disabled || e.canvasLocked}
                title="保存分区名称"
                aria-label="保存分区名称"
              >
                <Check size={13} />
              </button>
              <button
                type="button"
                title="取消重命名"
                aria-label="取消重命名"
                onClick={() => setRenamingZoneId(null)}
              >
                <X size={13} />
              </button>
            </form>
          ) : (
            <div className="dt-room">
              <div className="dt-room-title">
                <div className="dt-room-name-row">
                  <h2 title={zone?.name}>{header[0] || '选择分区'}</h2>
                  {zone && (
                    <div className="dt-room-tools">
                      <button
                        type="button"
                        className="dt-room-icon"
                        disabled={disabled || e.canvasLocked}
                        title="重命名当前分区"
                        aria-label="重命名当前分区"
                        onClick={() => {
                          setRenameDraft(zone.name);
                          setRenamingZoneId(zone.id);
                        }}
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        className="dt-room-icon"
                        disabled={disabled || e.canvasLocked}
                        title="删除当前分区"
                        aria-label="删除当前分区"
                        onClick={() => {
                          if (window.confirm(`删除分区「${zone.name}」及其面积绑定？`)) e.deleteRoom();
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  )}
                </div>
                {header.length > 1 && <small>{header.slice(1).join(' · ')}</small>}
              </div>
              <div className="dt-arrows">
                <button
                  type="button"
                  aria-label="上一个分区"
                  disabled={zones.length < 2}
                  title={zones.length < 2 ? '至少需要两个分区' : undefined}
                  onClick={() => locate(zones.findIndex((z) => z.id === e.selectedId) - 1)}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  aria-label="下一个分区"
                  disabled={zones.length < 2}
                  title={zones.length < 2 ? '至少需要两个分区' : undefined}
                  onClick={() => locate(zones.findIndex((z) => z.id === e.selectedId) + 1)}
                >
                  <ChevronRight size={14} />
                </button>
                {onToggleInspector && (
                  <button
                    type="button"
                    className="dt-inspector-collapse-btn"
                    title="收起右侧边栏 (快捷键 \\)"
                    aria-label="收起右侧属性边栏"
                    onClick={onToggleInspector}
                  >
                    <PanelRightClose size={14} />
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="dt-channels is-three" role="tablist" aria-label="房间饰面部位切换">
            {(['floor', 'wall', 'ceiling'] as const).map((id) => {
              const slot = roomBreakdown.bySurface[id];
              const active = id === surface;
              const statusText = !slot.enabled
                ? '未计入'
                : slot.pending
                  ? '待填单价'
                  : slot.anchorUsed
                    ? `≈ ${fmtMoney(slot.amount, 0)}`
                    : fmtMoney(slot.amount, 0);
              const dotTone = !slot.enabled
                ? 'is-off'
                : slot.pending
                  ? 'is-warn'
                  : slot.anchorUsed
                    ? 'is-est'
                    : 'is-ok';
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-pressed={active}
                  onClick={() => e.setRightTab(id)}
                >
                  <span className="dt-ch-top">
                    <strong>{SURFACE_NAMES[id]}</strong>
                    <i className={`dt-ch-dot ${dotTone}`} aria-hidden="true" />
                  </span>
                  <small className={slot.pending ? 'dt-warn' : ''}>{statusText}</small>
                </button>
              );
            })}
          </div>
        </div>

        {/* 2. Flat 3-Step Body: Net Quantity -> Material & Price -> Co-located Detail Node */}
        <div className="dt-inspector-sheet">
          {/* STEP 1: Net Area & Surface Dimensions */}
          <section className="dt-flat-sec">
            <div className="dt-sec-bar">
              <h3>{SURFACE_NAMES[surface]}算量尺寸</h3>
              {surface === 'floor' && e.hasGeometryEdits && (
                <button type="button" className="dt-text-link" onClick={e.onResetGeometry}>
                  <RotateCcw size={11} />
                  <span>复位顶点</span>
                </button>
              )}
            </div>

            {surface === 'floor' ? (
              <div className="dt-qty-stack">
                <span hidden ref={e.refs.activeZoneAreaRef}>
                  {formatAreaDisplay(measured)}
                </span>
                <form
                  className="dt-qty-row"
                  onSubmit={(ev) => {
                    ev.preventDefault();
                    e.confirmArea();
                  }}
                >
                  <label htmlFor="dt-floor-net-input">计价净面积</label>
                  <div className="dt-qty-ctrl">
                    <input
                      id="dt-floor-net-input"
                      aria-label="编辑计价净面积"
                      ref={e.refs.areaInputRef}
                      value={e.area}
                      readOnly={!!e.draft?.canvas}
                      title={e.draft?.canvas ? '按分区轮廓和比例自动计算，调整边长可修改面积' : undefined}
                      disabled={!zone || !!zone.locked || e.busy || !!e.uncertain}
                      onChange={(ev) => e.setArea(ev.target.value)}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Escape') e.setArea(formatAreaDisplay(measured));
                      }}
                    />
                    <span className="dt-unit">m²</span>
                    {e.areaDirty && !e.draft?.canvas && (
                      <button type="submit" className="dt-confirm-mini">
                        确认
                      </button>
                    )}
                  </div>
                </form>

                <div className="dt-qty-foot">
                  <span>
                    {e.draft?.canvas || geometry != null ? <>
                      {e.draft?.canvas ? '图形联动重算（测算 ' : '图纸图形测算 '}
                      <span ref={e.refs.geometryLabelRef}>{fmtArea(geometry)}</span>
                      {e.draft?.canvas ? '）' : ''}
                    </> : '按确认净量计价 · 整箱向上取整'}
                  </span>
                  {geometry != null && !e.draft?.canvas && Math.abs(geometry - Number(measured)) > 0.01 && (
                    <button
                      type="button"
                      className="dt-text-link"
                      disabled={disabled || !!zone?.locked}
                      onClick={() => e.commitArea(geometry.toFixed(8))}
                    >
                      同步图形面积
                    </button>
                  )}
                </div>
              </div>
            ) : surface === 'wall' ? (
              <div className="dt-qty-stack">
                <div className="dt-qty-row">
                  <span>墙面展开净量</span>
                  <strong ref={wall.enabled ? e.refs.wallAreaRef : undefined} className="dt-qty-readout">{wall.enabled ? fmtArea(room?.wall) : '未启用'}</strong>
                </div>
                {wall.enabled && (() => {
                  const s3d = e.draft?.canvas?.spatial3d;
                  const isStructuredWall = s3d?.rooms?.[e.selectedId]?.openingMode === 'structured';
                  const roomWallIds = new Set(
                    (s3d?.walls ?? [])
                      .filter((w) => w.faces.some((f) => f.zoneId === e.selectedId))
                      .map((w) => w.id),
                  );
                  const confirmedRoomOpeningsCount = (s3d?.openings ?? []).filter(
                    (o) => o.status === 'confirmed' && roomWallIds.has(o.wallId),
                  ).length;
                  return (
                    <div className="dt-dim-grid">
                      <label>
                        <span>层高 (m)</span>
                        <input
                          type="number"
                          min={2}
                          max={6}
                          step={0.1}
                          disabled={disabled}
                          value={wall.heightM}
                          onChange={(ev) => {
                            if (ev.target.value && ev.target.validity.valid) e.updateWall({ heightM: ev.target.value });
                          }}
                        />
                      </label>
                      {isStructuredWall ? (
                        <div className="dt-structured-deduct-box">
                          <span>门窗扣减模式</span>
                          <div className="dt-structured-readout">
                            <strong>3D 实体自动扣减（{confirmedRoomOpeningsCount} 处）</strong>
                            <button
                              type="button"
                              className="dt-text-link"
                              disabled={disabled}
                              onClick={() => e.toggleStructuredOpenings()}
                            >
                              改用手动面积
                            </button>
                          </div>
                        </div>
                      ) : (
                        <label>
                          <span>门窗扣减 (m²)</span>
                          <input
                            type="number"
                            min={0}
                            max={20}
                            step={0.1}
                            disabled={disabled}
                            value={wall.openingDeductionM2}
                            onChange={(ev) => {
                              if (ev.target.value && ev.target.validity.valid)
                                e.updateWall({ openingDeductionM2: ev.target.value });
                            }}
                          />
                          {confirmedRoomOpeningsCount > 0 && (
                            <button
                              type="button"
                              className="dt-text-link"
                              disabled={disabled}
                              onClick={() => e.toggleStructuredOpenings()}
                            >
                              切回 3D 洞口精准扣减（{confirmedRoomOpeningsCount} 处）
                            </button>
                          )}
                        </label>
                      )}
                    </div>
                  );
                })()}
              </div>
            ) : (
              <div className="dt-qty-stack">
                <div className="dt-qty-row">
                  <span>吊顶投影净量</span>
                  <strong ref={ceiling.enabled ? e.refs.ceilingAreaRef : undefined} className="dt-qty-readout">{ceiling.enabled ? fmtArea(room?.ceiling) : '未启用'}</strong>
                </div>
                {ceiling.enabled && (
                  <div className="dt-dim-grid">
                    <label>
                      <span>板材模数</span>
                      <select
                        disabled={disabled}
                        value={ceiling.moduleSize}
                        onChange={(ev) =>
                          e.updateCeiling({ moduleSize: ev.target.value as typeof ceiling.moduleSize })
                        }
                      >
                        {catalog.ceiling
                          .find((c) => c.id === ceiling.materialId)
                          ?.moduleSizes.map((size) => (
                            <option key={size}>{size}</option>
                          ))}
                      </select>
                    </label>
                    <label>
                      <span>吸声系数 NRC</span>
                      <input
                        type="number"
                        disabled={disabled}
                        min={0}
                        max={1}
                        step={0.01}
                        placeholder="待核"
                        value={ceiling.nrc ?? ''}
                        onChange={(ev) => {
                          if (ev.target.validity.valid) e.updateCeiling({ nrc: ev.target.value || null });
                        }}
                      />
                    </label>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* STEP 2: Material Selection & Clean 3-State Price */}
          <section className="dt-flat-sec">
            <div className="dt-sec-bar">
              <h3>选材与单价</h3>
              {zone && surface === 'floor' && e.scheme === 'replacement' && (
                <button type="button" className="dt-text-link" onClick={() => e.setScheme('baseline')}>
                  切回基准方案
                </button>
              )}
            </div>

            {surface === 'floor' ? (
              <select
                id="dt-mat-floor"
                name="floor_material"
                className="dt-mat-select"
                aria-label="选择地面材料"
                disabled={disabled}
                value={card?.id || ''}
                onChange={async (ev) => {
                  const next = e.allCards.find((c) => c.id === ev.target.value);
                  if (!next || !await e.applyCard(next)) e.setNotice('地面材料未应用，请核对分区和材料状态。');
                }}
              >
                <option value="" disabled>选择地面材料</option>
                {e.allCards
                  .filter((c) => c.domain === 'floor' && c.applyToken)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>
            ) : surface === 'wall' ? (
              <select
                id="dt-mat-wall"
                name="wall_material"
                className="dt-mat-select"
                aria-label="选择墙面材料"
                disabled={disabled}
                value={wall.enabled ? wall.materialId : 'wall-none'}
                onChange={(ev) =>
                  e.updateWall({ enabled: ev.target.value !== 'wall-none', materialId: ev.target.value })
                }
              >
                {catalog.wall.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            ) : (
              <select
                id="dt-mat-ceiling"
                name="ceiling_material"
                className="dt-mat-select"
                aria-label="选择吊顶材料"
                disabled={disabled}
                value={ceiling.enabled ? ceiling.materialId : ''}
                onChange={(ev) => {
                  const c = catalog.ceiling.find((m) => m.id === ev.target.value);
                  e.updateCeiling(
                    c
                      ? { enabled: true, materialId: c.id, moduleSize: c.moduleSizes[0], nrc: c.nrc }
                      : { enabled: false },
                  );
                }}
              >
                <option value="">暂不计入吊顶</option>
                {catalog.ceiling.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}

            {card ? (
              <div className="dt-selected-mat">
                <Specimen key={card.id} card={card} inspectable stage="card" vtActive label={card.spec} />

                <div className="dt-price-box">
                  <div className="dt-price-main-row">
                    <div className="dt-price-figure">
                      {card.unitPrice != null && row?.unitPrice != null ? (
                        <>
                          <strong>
                            {fmtUnitPrice(
                              row.unitPrice,
                              row.priceUnit === 'pack' ? row.packUnit || '包' : 'm²',
                            )}
                          </strong>
                          <span className="dt-stamp is-priced">{isDemoCard ? '示例单价' : '已填实价'}</span>
                        </>
                      ) : isAnchorEstimate && row?.unitPrice != null ? (
                        <>
                          <strong>≈ {fmtUnitPrice(row.unitPrice, 'm²')}</strong>
                          <span className="dt-stamp is-anchor">市场预估</span>
                        </>
                      ) : (
                        <>
                          <strong className="dt-warn">待填单价</strong>
                          <span className="dt-stamp is-baseline">
                            {formatPriceBadge(card, e.regionFactor, e.costLens).main}
                          </span>
                        </>
                      )}
                    </div>

                    <small className="dt-pack-inline" ref={surface === 'floor' ? e.refs.boxesRef : undefined}>
                      {surface !== 'floor' || e.scheme === 'replacement' || e.anchorFillEnabled
                        ? spatialCrates(e.spatial, e.selectedId, surface).line
                        : boxesLine(e.liveSnapshot, e.current, e.scheme)}
                    </small>
                  </div>

                  {/* Market range bar ONLY renders when unitPrice == null */}
                  <PriceSpectrumBar
                    card={card}
                    regionFactor={e.regionFactor}
                    costLens={e.costLens}
                    compact
                  />

                  {(validSpecs.length > 0 || card.brochureUrl) && (
                    <div className="dt-inline-specs">
                      <span>{[card.brand, ...validSpecs].filter(Boolean).join(' · ')}</span>
                      {card.brochureUrl && (
                        <a href={card.brochureUrl} target="_blank" rel="noreferrer" className="dt-cite-link">
                          手册 PDF ↗
                        </a>
                      )}
                    </div>
                  )}
                </div>

                <div className="dt-mat-actions">
                  <button type="button" className="dt-hero-cta" onClick={compare}>
                    <span>去横向比选方案</span>
                    <ArrowRight size={13} />
                  </button>
                  <div className="dt-mat-subactions">
                    <button
                      type="button"
                      disabled={disabled || e.hasDraft}
                      title={e.hasDraft ? '请先保存未同步草稿，再录入或修改材料单价' : undefined}
                      onClick={() => edit(card)}
                    >
                      {card.unitPrice == null ? '录入单价' : '改单价 / 参数'}
                    </button>
                    {card.unitPrice == null && !e.anchorFillEnabled && (
                      <button type="button" onClick={() => e.setAnchorFillEnabled(true)}>
                        按市场区间预估
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <p className="dt-empty-hint">
                {zone ? '选择上方材料即可纳入算量。' : '请先在平面上绘制或采纳分区，再配置材料。'}
              </p>
            )}
          </section>

          {/* STEP 3: Co-located Splice & Construction Detail Node (Zero L4 Deadlock) */}
          <section className="dt-flat-sec">
            <div className="dt-sec-bar">
              <h3>
                {surface === 'floor'
                  ? '双拼与接缝节点'
                  : surface === 'wall'
                    ? '墙地收口节点'
                    : '灯槽与收边节点'}
              </h3>
              {zone && node && (surface !== 'floor' || splice.enabled) && (
                <small className="dt-node-price">
                  {node.unitPrice != null ? fmtUnitPrice(node.unitPrice, 'm') : '待填价'}
                </small>
              )}
            </div>

            {surface === 'floor' ? (
              <div className="dt-node-stack">
                <label className="dt-check-row" htmlFor="dt-splice-enable">
                  <input
                    id="dt-splice-enable"
                    name="splice_enabled"
                    type="checkbox"
                    disabled={disabled || !zone?.points}
                    checked={splice.enabled}
                    onChange={(ev) => {
                      if (ev.target.checked && e.scheme === 'baseline') e.setScheme('replacement');
                      e.updateSplice({ enabled: ev.target.checked });
                    }}
                  />
                  <span>启用同室地面双拼与分隔条</span>
                </label>

                {splice.enabled ? (
                  <div className="dt-splice-box">
                    <div className="dt-dim-grid">
                      <label htmlFor="dt-splice-axis">
                        <span>切割方向</span>
                        <select
                          id="dt-splice-axis"
                          name="splice_axis"
                          aria-label="双拼切割方向"
                          disabled={disabled}
                          value={splice.axis}
                          onChange={(ev) => e.updateSplice({ axis: ev.target.value as 'x' | 'y' })}
                        >
                          <option value="x">X 轴切分</option>
                          <option value="y">Y 轴切分</option>
                        </select>
                      </label>
                      <label>
                        <span>切线位置 {Math.round(splice.ratio * 100)}%</span>
                        <input
                          aria-label="双拼切线位置"
                          type="range"
                          min={12}
                          max={88}
                          disabled={disabled}
                          value={Math.round(splice.ratio * 100)}
                          onChange={(ev) => e.updateSplice({ ratio: Number(ev.target.value) / 100 })}
                        />
                      </label>
                    </div>

                    <label className="dt-stack-field">
                      <span>双拼副材</span>
                      <select
                        aria-label="双拼副材"
                        disabled={disabled}
                        value={splice.secondaryMaterialId}
                        onChange={(ev) => e.updateSplice({ secondaryMaterialId: ev.target.value })}
                      >
                        {e.floorCandidates.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="dt-stack-field">
                      <span>接缝收口构造</span>
                      <select
                        aria-label="地面接缝施工节点"
                        disabled={disabled}
                        value={nodeId ?? ''}
                        onChange={(ev) => e.updateSplice({ detailId: ev.target.value || null })}
                      >
                        <option value="">不计接缝收口条</option>
                        {details.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    {node && <DetailDiagram svgKey={node.svgKey} />}
                  </div>
                ) : (
                  <p className="dt-empty-hint">
                    当前为单一材质通铺；勾选后可在同一房间切分主副两种地面材料并选择金属收口条。
                  </p>
                )}
              </div>
            ) : surface === 'wall' ? (
              wall.enabled ? (
                <div className="dt-node-stack">
                  <label className="dt-stack-field">
                    <span>踢脚 / 阴影缝构造</span>
                    <select
                      aria-label="墙地施工节点"
                      disabled={disabled}
                      value={nodeId ?? ''}
                      onChange={(ev) => e.updateWall({ detailId: ev.target.value || null })}
                    >
                      <option value="">本区不计墙地节点</option>
                      {details.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {node && <DetailDiagram svgKey={node.svgKey} />}
                </div>
              ) : (
                <p className="dt-empty-hint">选择墙面材料后，可在此配置踢脚线或墙地阴影缝收口构造。</p>
              )
            ) : ceiling.enabled ? (
              <div className="dt-node-stack">
                <div className="dt-dim-grid">
                  <label>
                    <span>灯槽长度 (m)</span>
                    <input
                      type="number"
                      disabled={disabled}
                      min={0}
                      max={1000000}
                      step={0.1}
                      placeholder="按房间周长"
                      value={ceiling.coveLengthM ?? ''}
                      onChange={(ev) => {
                        if (ev.target.validity.valid) e.updateCeiling({ coveLengthM: ev.target.value || null });
                      }}
                    />
                  </label>
                  <label>
                    <span>收边节点</span>
                    <select
                      aria-label="吊顶施工节点"
                      disabled={disabled}
                      value={nodeId ?? ''}
                      onChange={(ev) => e.updateCeiling({ coveDetailId: ev.target.value || null })}
                    >
                      <option value="">不计吊顶节点</option>
                      {details.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {node && <DetailDiagram svgKey={node.svgKey} />}
              </div>
            ) : (
              <p className="dt-empty-hint">选择吊顶材料后，可在此设置灯槽米数与边龙骨收口节点。</p>
            )}
          </section>
        </div>

        {/* 3. Pinned Room Total Footer (Replaces the redundant 5-row ledger table) */}
        <div className="dt-room-foot">
          <div className="dt-room-foot-lbl">
            <span>
              {roomBreakdown.total == null
                ? '本区已知小计（含待填单价项）'
                : roomBreakdown.anchorUsed
                  ? '本区预估合计（含市场参考价）'
                  : '本区造价合计'}
            </span>
            {roomBreakdown.detailAmount > 0 && (
              <small>含节点收口 {fmtMoney(roomBreakdown.detailAmount)}</small>
            )}
          </div>
          <strong>{fmtMoney(roomBreakdown.total ?? roomBreakdown.knownSubtotal)}</strong>
        </div>
      </aside>
      )}
    </div>
  );
}
