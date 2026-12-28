import { Box, Check, Download, RotateCcw, Save, Undo2 } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import DetailDiagram from '@/DetailDiagram';
import MaterialSwatch3D from '@/MaterialSwatch3D';
import { DETAIL_LIBRARY, WALL_MATERIALS, getDetailAssembly } from '@/detailLibrary';
import { formatMoneyFast } from '@/fastCalc';
import { ensureSwatchUrl, formatAreaDisplay } from '@/nova/novaShared';
import {
  LiveArchiveView,
  LiveCanvasStage,
  LiveCompareView,
  LiveDiscoverView,
  LiveScheduleView,
} from './EditionSharedViews';
import { boxesLine, moneyFmt, qtyFmt, type AuroraEngine } from './useAuroraEngine';
import { fmtArea, fmtMoney, fmtUnitPrice } from './fmt';

const TectonicWorkspace = lazy(() => import('@/tectonic/TectonicWorkspace'));

export default function AuroraEditionC({ engine }: { engine: AuroraEngine }) {
  const [specSubTab, setSpecSubTab] = useState<'mats' | 'splice' | 'wall'>('mats');

  const zones = engine.source?.zones ?? [];
  const activeDet = getDetailAssembly(
    engine.selectedSplice.enabled ? engine.selectedSplice.detailId : engine.selectedWall.detailId,
  );
  const detailOptions = DETAIL_LIBRARY.filter((d) =>
    engine.selectedSplice.enabled ? d.category === 'floor_splice' : d.category === 'wall_floor',
  );

  // Build up to 3 real nodes for the Ref #02 Curved Arc Timeline
  const arcItems = [
    ...engine.snapshots.map((s) => ({
      id: s.key,
      targetValue: s.targetValue,
      tag: s.tag,
      sub: s.label.replace('地面试算', '').slice(0, 5),
      active: s.targetValue === engine.targetValue && s.revision === engine.saved?.study.revision,
    })),
    ...engine.studies
      .filter((st) => !engine.snapshots.some((s) => s.studyId === st.id))
      .map((st) => ({
        id: `confirmed:${st.workspace}:${st.id}`,
        targetValue: `confirmed:${st.workspace}:${st.id}`,
        tag: `v${st.revision}`,
        sub: st.name.replace('地面试算', '').slice(0, 5),
        active: engine.targetValue === `confirmed:${st.workspace}:${st.id}`,
      })),
  ].slice(0, 3);

  const arcCoords = [
    { x: 24, y: 24 },
    { x: 38, y: 66 },
    { x: 24, y: 108 },
  ];

  return (
    <div className="edition-c" data-presentation={engine.presentation || undefined}>
      {/* CHAMFERED TOP HEADER W/ PROTRUDING KINETIC BLUE TRACK */}
      {!engine.presentation && (
        <header className="ec-header ec-chamfer-sm no-print">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span className="mono" style={{ fontSize: 12.5, fontWeight: 700, letterSpacing: '0.06em' }}>
              MATERIA // 材研
            </span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                type="button"
                className={`ec-tag-btn mono ${engine.realm === 'studio' ? 'is-ink' : ''}`}
                onClick={() => engine.setRealm('studio')}
              >
                [STUDIO]
              </button>
              <button
                type="button"
                className={`ec-tag-btn mono ${engine.realm === 'archive' ? 'is-blue' : ''}`}
                onClick={() => engine.setRealm('archive')}
              >
                [ARCHIVE]
              </button>
            </div>
            <select
              aria-label="切换研究"
              className="ec-study-sel mono"
              value={engine.targetValue}
              disabled={engine.busy || engine.loading}
              onChange={(e) => engine.switchStudy(e.target.value)}
            >
              <option value="legacy">四区域试算 · v{engine.saved?.study.revision ?? 1}</option>
              {engine.studies.map((s) => (
                <option key={`${s.workspace}:${s.id}`} value={`confirmed:${s.workspace}:${s.id}`}>
                  {s.name} · v{s.revision}
                </option>
              ))}
            </select>
          </div>

          <nav className="ec-kinetic-track" aria-label="主模式切换">
            {engine.realm === 'studio' ? (
              (
                [
                  ['plan', '01 空间画布'],
                  ['compare', '02 横向比选'],
                  ['discover', '03 AI 寻材'],
                  ['schedule', '04 清单'],
                  ['tectonic', '05 建构排雷'],
                ] as const
              ).map(([id, lbl]) => (
                <button
                  key={id}
                  type="button"
                  disabled={!engine.saved && id !== 'plan' && id !== 'tectonic'}
                  className={`ec-kinetic-btn ${engine.tab === id ? 'is-on' : ''}`}
                  onClick={() => engine.setTab(id)}
                >
                  {lbl}
                </button>
              ))
            ) : (
              <span className="ec-kinetic-btn is-on" style={{ display: 'inline-flex', alignItems: 'center' }}>
                ARCHIVE // 真实方案演进库
              </span>
            )}
          </nav>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="mono" ref={engine.refs.calcRef} style={{ fontSize: 10.5, color: 'var(--ed-muted)' }}>
              {engine.pending ? 'SYNCING…' : '60FPS · SYNC'}
            </span>
            <button
              type="button"
              className="ec-mini-act"
              title="撤销"
              disabled={!engine.hasDraft || engine.busy || !!engine.uncertain}
              onClick={engine.revert}
            >
              <Undo2 size={12} />
            </button>
            <button
              type="button"
              className="ec-mini-act"
              title="导出 CSV"
              disabled={!engine.canExport}
              onClick={() => void engine.exportCsv()}
            >
              <Download size={12} />
            </button>
            <button
              type="button"
              className={`ec-save-btn ${engine.canSave ? 'is-armed' : ''}`}
              disabled={!engine.canSave}
              onClick={() => void engine.save()}
            >
              <Save size={12} /> 保存 v{engine.saved?.study.revision ?? 1}
            </button>
            <span className="mono" style={{ color: 'var(--ed-accent)', fontSize: 12 }}>⊕</span>
          </div>
        </header>
      )}

      {!engine.saved || !engine.draft ? (
        <main className="ec-empty ec-chamfer-lg">
          <span className="mono" style={{ fontSize: 11, color: 'var(--ed-accent)' }}>CYBER-VECTOR // INITIALIZING</span>
          <h2 style={{ margin: '8px 0 4px', fontSize: 18 }}>{engine.loading ? '正在连接 MATERIA 算量内核…' : '尚未创建试算'}</h2>
          <p style={{ color: 'var(--ed-muted)', fontSize: 12.5 }}>{engine.error || '载入真实四区域 CAD 图纸与本地 Decimal 定价内核'}</p>
          {!engine.loading && !engine.error && (
            <button type="button" className="ec-save-btn is-armed" disabled={engine.busy || !engine.available} onClick={() => void engine.create()}>
              打开四区域样本
            </button>
          )}
          {engine.error && (
            <button type="button" className="ec-save-btn is-armed" onClick={() => void engine.load()}>
              重试
            </button>
          )}
        </main>
      ) : (
        <div className="ec-body-grid" data-hide-sides={engine.presentation || engine.tab !== 'plan' || engine.realm !== 'studio' ? 'true' : undefined}>
          {/* LEFT KINETIC RAIL: Curved Arc Timeline + Indexed Zones */}
          {!engine.presentation && engine.realm === 'studio' && engine.tab === 'plan' && (
            <aside className="ec-left-rail ec-chamfer-sm no-print">
              <div>
                <div className="mono" style={{ fontSize: 10, color: 'var(--ed-muted)', letterSpacing: '0.08em', marginBottom: 4 }}>
                  ARC_TIMELINE // 演化弧轨
                </div>
                <div style={{ height: 130 }}>
                  <svg viewBox="0 0 184 130" style={{ width: '100%', height: '100%', overflow: 'visible' }}>
                    <path d="M 16 10 Q 56 65 16 120" fill="none" stroke="#B6BDC9" strokeWidth="1.2" />
                    {arcItems.map((item, i) => {
                      const pt = arcCoords[i] ?? { x: 24, y: 24 + i * 40 };
                      return (
                        <g key={item.id} onClick={() => engine.switchStudy(item.targetValue)} style={{ cursor: 'pointer' }}>
                          {item.active && <circle cx={pt.x} cy={pt.y} r="9" fill="#0C6CF0" fillOpacity="0.16" />}
                          <circle
                            cx={pt.x}
                            cy={pt.y}
                            r={item.active ? 5 : 3.5}
                            fill={item.active ? '#0C6CF0' : '#FFFFFF'}
                            stroke={item.active ? '#0C6CF0' : '#737A86'}
                            strokeWidth="1.5"
                          />
                          <text
                            x={pt.x + 14}
                            y={pt.y + 3.5}
                            fill={item.active ? '#0C6CF0' : '#4B525E'}
                            fontSize={item.active ? '11.5' : '10.5'}
                            fontFamily="JBM, monospace"
                            fontWeight={item.active ? '700' : '500'}
                          >
                            {item.tag} · {item.sub}
                          </text>
                        </g>
                      );
                    })}
                  </svg>
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minHeight: 0, flex: 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--ed-line)', paddingTop: 10 }}>
                  <span className="mono" style={{ fontSize: 10, color: 'var(--ed-muted)', letterSpacing: '0.08em' }}>ZONES</span>
                  <span className="mono" ref={engine.refs.totalAreaRef} style={{ fontSize: 10.5, fontWeight: 600 }}>
                    {engine.displayArea} m²
                  </span>
                </div>
                <div className="ec-zone-list">
                  {zones.map((z, idx) => {
                    const on = z.id === engine.selectedId;
                    const key = engine.draft?.assignments[z.id];
                    const c = engine.allCards.find((item) => item.applyToken === key || item.id === key);
                    const m = engine.draft?.measurements[z.id];
                    return (
                      <button
                        key={z.id}
                        type="button"
                        className={`ec-zone-row ${on ? 'is-on' : ''}`}
                        onClick={() => engine.selectZone(z.id)}
                      >
                        <div style={{ minWidth: 0, textAlign: 'left' }}>
                          <div style={{ fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            0{idx + 1} · {z.name.split(' · ')[0]}
                          </div>
                          <div className="mono" style={{ fontSize: 9.5, color: 'var(--ed-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {c?.name ?? '待选材'}
                          </div>
                        </div>
                        <span className="mono" style={{ fontSize: 10.5, color: on ? 'var(--ed-accent)' : 'var(--ed-muted)', flexShrink: 0 }}>
                          <span ref={(el) => { engine.refs.zoneAreaRefs.current[z.id] = el; }}>{qtyFmt(m?.quantity)}</span>m²
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </aside>
          )}

          {/* CENTER CYBER-MESH STAGE */}
          <main className="ec-center-stage ec-chamfer-lg">
            {engine.realm === 'studio' && engine.tab === 'plan' && (
              <>
                <div className="ec-center-bar no-print">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ width: 8, height: 8, background: 'var(--ed-signal)', display: 'inline-block' }} />
                    <span className="mono" style={{ fontWeight: 600, fontSize: 11 }}>
                      MESH // {engine.zone?.name.split(' · ')[0] ?? 'ZONE'}
                    </span>
                    <span className="mono" style={{ fontSize: 10, color: 'var(--ed-muted)' }}>
                      {engine.scaleMultiplier.toFixed(2)}×
                    </span>
                    {engine.notice && (
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--ed-accent)', fontWeight: 600 }}>
                        ● {engine.notice}
                      </span>
                    )}
                    {engine.hasGeometryEdits && (
                      <button type="button" className="ea-mini-link mono" onClick={engine.onResetGeometry}>
                        <RotateCcw size={10} /> 复位
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <div className="ea-toggle-grp">
                      <button
                        type="button"
                        className={`ea-toggle-btn ${engine.scheme === 'baseline' ? 'is-on' : ''}`}
                        onClick={() => engine.setScheme('baseline')}
                      >
                        基准
                      </button>
                      <button
                        type="button"
                        className={`ea-toggle-btn ${engine.scheme === 'replacement' ? 'is-on' : ''}`}
                        onClick={() => engine.setScheme('replacement')}
                      >
                        替换
                      </button>
                    </div>
                    <div className="ea-toggle-grp">
                      {(
                        [
                          ['2d', '2D 平面'],
                          ['3d', '2.5D 轴测'],
                          ['split', '分屏'],
                        ] as const
                      ).map(([v, lbl]) => (
                        <button
                          key={v}
                          type="button"
                          className={`ea-toggle-btn ${engine.canvasView === v ? 'is-on' : ''}`}
                          onClick={() => engine.setCanvasView(v)}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="ea-stage-host" style={{ position: 'relative' }}>
                  <LiveCanvasStage engine={engine} variant="c" />
                </div>
              </>
            )}

            {engine.realm === 'studio' && engine.tab === 'compare' && <LiveCompareView engine={engine} variant="c" />}
            {engine.realm === 'studio' && engine.tab === 'discover' && <LiveDiscoverView engine={engine} variant="c" />}
            {engine.realm === 'studio' && engine.tab === 'schedule' && <LiveScheduleView engine={engine} variant="c" />}
            {engine.realm === 'studio' && engine.tab === 'tectonic' && (
              <Suspense fallback={<div className="grid h-full place-items-center text-xs text-muted-foreground">正在加载 TectonicLoop 建构排雷引擎…</div>}>
                <TectonicWorkspace engine={engine} />
              </Suspense>
            )}
            {engine.realm === 'archive' && <LiveArchiveView engine={engine} variant="c" />}
          </main>

          {/* RIGHT ASYMMETRIC COLUMN: Single Deep Obsidian Focal Bay + Light Spec Tray */}
          {!engine.presentation && engine.realm === 'studio' && engine.tab === 'plan' && (
            <aside className="ec-right-col no-print">
              {/* Upper 45° Chamfered Obsidian Core (Glowing Mint-Cyan Vector Data) */}
              <div className="ec-obsidian-core ec-chamfer-lg">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="mono" style={{ fontSize: 10, color: '#00DDA8', letterSpacing: '0.08em' }}>
                    CORE // {engine.currentCard?.sku || 'MAT'}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className="mono"
                      onClick={() => engine.setLedger3D((v) => !v)}
                      style={{
                        fontSize: 9.5,
                        padding: '2px 6px',
                        border: '1px solid #283542',
                        color: engine.ledger3D ? '#090B0E' : '#00DDA8',
                        background: engine.ledger3D ? '#00DDA8' : 'transparent',
                      }}
                    >
                      <Box size={10} style={{ display: 'inline', verticalAlign: '-1px', marginRight: 3 }} />
                      {engine.ledger3D ? '2D线框' : '3D样板'}
                    </button>
                  </div>
                </div>

                {engine.ledger3D && engine.currentCard ? (
                  <div style={{ height: 102, border: '1px solid #1E252D', overflow: 'hidden', margin: '4px 0' }}>
                    <MaterialSwatch3D
                      imageUrl={ensureSwatchUrl(engine.currentCard.imageUrl, engine.currentCard.color)}
                      name={engine.currentCard.name}
                      color={engine.currentCard.color}
                    />
                  </div>
                ) : (
                  <div style={{ display: 'flex', justifyContent: 'center', margin: '2px 0' }}>
                    <svg width="150" height="86" viewBox="0 0 150 86" aria-hidden="true">
                      <path d="M 8 14 V 6 H 16 M 134 6 H 142 V 14 M 8 72 V 80 H 16 M 134 80 H 142 V 72" fill="none" stroke="#283542" strokeWidth="1" />
                      <g transform="translate(75, 43)">
                        <polygon points="-50,0 0,-25 50,0 0,25" fill="rgba(0,221,168,0.12)" stroke="#00DDA8" strokeWidth="1.2" />
                        <polygon points="-50,-12 0,-37 50,-12 0,13" fill="rgba(12,108,240,0.16)" stroke="#00DDA8" strokeWidth="1.2" />
                        <polygon points="-50,12 0,-13 50,12 0,37" fill="none" stroke="#00DDA8" strokeWidth="0.9" strokeDasharray="3 2" />
                        <line x1="-50" y1="-12" x2="-50" y2="12" stroke="#00DDA8" strokeWidth="1" />
                        <line x1="50" y1="-12" x2="50" y2="12" stroke="#00DDA8" strokeWidth="1" />
                        <line x1="0" y1="13" x2="0" y2="37" stroke="#00DDA8" strokeWidth="1" />
                      </g>
                    </svg>
                  </div>
                )}

                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                    <span className="mono" style={{ fontSize: 10, color: '#6E7A88' }}>[GRAND TOTAL]</span>
                    <span className="mono" ref={engine.refs.boxesRef} style={{ fontSize: 10, color: '#8FA3AE' }}>
                      {boxesLine(engine.hasFast ? engine.liveSnapshot : null, engine.current, engine.scheme)}
                    </span>
                  </div>
                  <strong className="display-light" ref={engine.refs.grandRef} style={{ display: 'block', fontWeight: 300, fontSize: 34, lineHeight: 1.05, color: '#FFFFFF', marginTop: 2 }}>
                    {moneyFmt(engine.spatial.total)}
                  </strong>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
                    <span className="mono" style={{ fontSize: 11.5, color: '#00DDA8', fontWeight: 600 }}>
                      <span ref={engine.refs.diffLabelRef}>
                        {engine.rawDiff == null ? '基准差额' : engine.rawDiff <= 0 ? '较基准省' : '较基准增'}
                      </span>{' '}
                      <span ref={engine.refs.diffRef}>
                        {engine.rawDiff == null ? '待计' : formatMoneyFast(Math.abs(engine.rawDiff))}
                      </span>
                    </span>
                    <span className="mono" style={{ fontSize: 10, color: '#8FA3AE' }}>
                      附加 <b ref={engine.refs.addonRef}>{moneyFmt(engine.spatial.layers.linear.total)}</b>
                    </span>
                  </div>
                </div>

                {/* Glowing Mint-Cyan CAD Cross-Section inside Obsidian Bay */}
                <div style={{ borderTop: '1px solid #1E252D', paddingTop: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <div className="ec-cad-wrap">
                    <DetailDiagram svgKey={activeDet.svgKey} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0, textAlign: 'right' }}>
                    <select
                      aria-label="选择构造节点"
                      className="ec-obs-sel mono"
                      value={activeDet.id}
                      onChange={(e) =>
                        engine.selectedSplice.enabled
                          ? engine.updateSplice({ detailId: e.target.value })
                          : engine.updateWall({ detailId: e.target.value })
                      }
                    >
                      {detailOptions.map((d) => (
                        <option key={d.id} value={d.id} title={`${d.code} · ${d.name}`} style={{ color: '#131519' }}>
                          {d.code} · {d.name.slice(0, 10)}
                        </option>
                      ))}
                    </select>
                    <div className="mono" style={{ fontSize: 10, color: '#8FA3AE', marginTop: 3 }}>
                      {engine.spatial.rows.find(row => row.id === activeDet.id && row.zoneIds.includes(engine.selectedId))?.packCount ?? '—'} 根 · 含节点算量
                    </div>
                  </div>
                </div>
              </div>

              {/* Lower Technical Grey Interactive Swatch & Parameter Tray */}
              <div className="ec-light-tray ec-chamfer-sm">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {(
                      [
                        ['mats', '选材'],
                        ['splice', '双拼'],
                        ['wall', '墙面'],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        className={`ea-mini-tab ${specSubTab === k ? 'is-on' : ''}`}
                        onClick={() => setSpecSubTab(k)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <input
                      ref={engine.refs.areaInputRef}
                      aria-label="编辑净面积"
                      className="ea-inline-input mono"
                      value={engine.area}
                      disabled={engine.busy || engine.loading || !!engine.uncertain || !!engine.zone?.locked}
                      onChange={(e) => engine.setArea(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') engine.confirmArea();
                        if (e.key === 'Escape') engine.setArea(formatAreaDisplay(engine.measurement?.quantity));
                      }}
                    />
                    <span className="mono" style={{ fontSize: 10 }}>m²</span>
                    <button
                      type="button"
                      className={`ea-icon-act ${engine.areaDirty ? 'is-armed' : ''}`}
                      disabled={!engine.areaDirty}
                      onClick={engine.confirmArea}
                    >
                      <Check size={11} />
                    </button>
                  </div>
                </div>

                {specSubTab === 'mats' && (
                  <>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
                      {engine.allCards.slice(0, 4).map((card) => {
                        const on = card.id === engine.currentCard?.id;
                        return (
                          <button
                            key={card.id}
                            type="button"
                            title={`${card.name} (${card.unitPrice != null ? fmtUnitPrice(card.unitPrice, 'm²') : '待补'})`}
                            disabled={!engine.canApply(card)}
                            onClick={() => engine.applyCard(card)}
                            style={{
                              padding: 2,
                              border: on ? '2px solid var(--ed-accent)' : '1px solid var(--ed-line)',
                              background: '#FFFFFF',
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              gap: 2,
                            }}
                          >
                            <span style={{ width: '100%', height: 34, display: 'block', background: card.color, overflow: 'hidden' }}>
                              {card.imageUrl && <img src={card.imageUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
                            </span>
                            <span className="mono" style={{ fontSize: 9.5, color: on ? 'var(--ed-accent)' : 'var(--ed-muted)' }}>
                              {card.unitPrice != null ? fmtMoney(card.unitPrice, 0) : '待补'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 10.5 }}>
                      <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {engine.currentCard?.name ?? '待选材'}
                      </strong>
                      <button type="button" className="ea-mini-link mono" onClick={() => engine.setTab('compare')}>
                        比选矩阵 →
                      </button>
                    </div>
                  </>
                )}

                {specSubTab === 'splice' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <input
                        type="checkbox"
                        checked={engine.selectedSplice.enabled}
                        disabled={engine.editLocked || engine.scheme === 'baseline'}
                        onChange={(e) => engine.updateSplice({ enabled: e.target.checked })}
                      />
                      <span>启用双拼切分 ({engine.selectedSplice.axis.toUpperCase()}轴 · {Math.round(engine.selectedSplice.ratio * 100)}%)</span>
                    </label>
                    {engine.selectedSplice.enabled && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <button type="button" className="ea-mini-link" onClick={() => engine.updateSplice({ axis: engine.selectedSplice.axis === 'x' ? 'y' : 'x' })}>
                          {engine.selectedSplice.axis === 'x' ? '纵向X' : '横向Y'}
                        </button>
                        <input
                          type="range"
                          min={20}
                          max={80}
                          step={5}
                          value={Math.round(engine.selectedSplice.ratio * 100)}
                          onChange={(e) => engine.updateSplice({ ratio: Number(e.target.value) / 100 })}
                          style={{ flex: 1, accentColor: '#0C6CF0' }}
                        />
                      </div>
                    )}
                  </div>
                )}

                {specSubTab === 'wall' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <select
                      aria-label="选择墙面系统"
                      className="ea-sel"
                      value={engine.selectedWall.enabled ? engine.selectedWall.materialId : 'wall-none'}
                      onChange={(e) =>
                        engine.updateWall({
                          enabled: e.target.value !== 'wall-none',
                          materialId: e.target.value,
                        })
                      }
                    >
                      {WALL_MATERIALS.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.code} · {w.name}
                        </option>
                      ))}
                    </select>
                    <div className="mono" style={{ fontSize: 10, color: 'var(--ed-muted)' }}>
                      墙高 {engine.selectedWall.heightM} m · 门窗扣减 {fmtArea(engine.selectedWall.openingDeductionM2)}
                    </div>
                  </div>
                )}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
