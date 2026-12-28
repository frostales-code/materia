import { useMemo, useState } from 'react';
import DetailDiagram from '../DetailDiagram';
import {
  ARCHIVE_VERSIONS,
  INITIAL_ZONES,
  SAMPLE_MATERIALS,
  calcPlanTotals,
  calcZoneMetrics,
  formatMoney,
  getMaterial,
  provenanceText,
  type RealmMode,
  type StudioTab,
} from './sampleData';
import { MaterialTextureTile, SwissHalftonePlan } from './SamplePlans';

export default function SampleA_SwissEditorial() {
  const [realm, setRealm] = useState<RealmMode>('studio');
  const [tab, setTab] = useState<StudioTab>('plan');
  const [activeZoneId, setActiveZoneId] = useState<string>('zn-01');
  const [scheme, setScheme] = useState<'baseline' | 'replacement'>('replacement');
  const [mode25D, setMode25D] = useState(false);
  const [activeTool, setActiveTool] = useState<'select' | 'vertex' | 'dim' | 'splice'>('select');
  const [compareScope, setCompareScope] = useState<'micro' | 'macro'>('micro');
  const [presentation, setPresentation] = useState(false);
  const [versionId, setVersionId] = useState('v3');
  const [assignments, setAssignments] = useState<Record<string, string>>(
    () => ({ ...ARCHIVE_VERSIONS[2].assignments }),
  );
  const [spliceRatio, setSpliceRatio] = useState(0.32);
  const [aiQuery, setAiQuery] = useState('展厅公区 R10 以上防滑，免结晶养护，控制单方 ¥600 内');
  const [scanDone, setScanDone] = useState(true);
  const [savedNotice, setSavedNotice] = useState('');

  const activeZone = useMemo(
    () => INITIAL_ZONES.find((z) => z.id === activeZoneId) ?? INITIAL_ZONES[0],
    [activeZoneId],
  );

  const baselineMap = useMemo(
    () => Object.fromEntries(INITIAL_ZONES.map((z) => [z.id, z.baselineMaterialId])),
    [],
  );

  const currentMap = scheme === 'baseline' ? baselineMap : assignments;
  const currentTotals = useMemo(() => calcPlanTotals(INITIAL_ZONES, currentMap), [currentMap]);
  const baselineTotals = useMemo(() => calcPlanTotals(INITIAL_ZONES, baselineMap), [baselineMap]);

  const activeMetrics = useMemo(
    () => calcZoneMetrics(activeZone, currentMap[activeZone.id] ?? activeZone.defaultReplacementId),
    [activeZone, currentMap],
  );

  const deltaTotal = currentTotals.knownTotal - baselineTotals.knownTotal;
  const deltaPct = baselineTotals.knownTotal > 0 ? Math.round((deltaTotal / baselineTotals.knownTotal) * 1000) / 10 : 0;
  const floorSharePct =
    activeMetrics.totalCost && activeMetrics.floorCost
      ? Math.round((activeMetrics.floorCost / activeMetrics.totalCost) * 100)
      : 84;

  const assignMaterial = (zoneId: string, matId: string) => {
    setScheme('replacement');
    setAssignments((prev) => ({ ...prev, [zoneId]: matId }));
  };

  const applyVersion = (verId: string) => {
    const v = ARCHIVE_VERSIONS.find((x) => x.id === verId);
    if (!v) return;
    setVersionId(verId);
    setAssignments({ ...v.assignments });
    setScheme('replacement');
  };

  const triggerSave = () => {
    setSavedNotice('REV.04 已冻结');
    window.setTimeout(() => setSavedNotice(''), 2200);
  };

  // Dot matrix visualization (36 dots total = crate scale)
  const crateDots = Array.from({ length: 36 }, (_, idx) => {
    if (idx < Math.min(36, activeMetrics.packs)) return 'is-blue';
    if (idx < Math.min(36, currentTotals.totalPacks)) return 'is-ink';
    return '';
  });

  const ringCirc = 2 * Math.PI * 24;
  const ringDash = `${(floorSharePct / 100) * ringCirc} ${ringCirc}`;

  return (
    <div className="sample-a">
      {/* Top Edge-to-Edge Hairline Header */}
      {!presentation && (
        <header className="sa-header">
          <div className="sa-brand-cell">
            <span className="sa-logo-mark">AURORA · 材研</span>
            <div className="sa-realm-pair">
              <button
                type="button"
                className={`sa-realm-btn ${realm === 'studio' ? 'is-on' : ''}`}
                onClick={() => setRealm('studio')}
              >
                STUDIO
              </button>
              <button
                type="button"
                className={`sa-realm-btn ${realm === 'archive' ? 'is-on' : ''}`}
                onClick={() => setRealm('archive')}
              >
                ARCHIVE
              </button>
            </div>
          </div>

          <nav className="sa-tabs-cell" aria-label="主模式切换">
            {realm === 'studio' ? (
              <>
                {(
                  [
                    ['plan', '01 空间画布'],
                    ['compare', '02 横向比选'],
                    ['discover', '03 AI 寻材'],
                    ['schedule', '04 清单'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`sa-tab-btn ${tab === id ? 'is-on' : ''}`}
                    onClick={() => setTab(id)}
                  >
                    {label}
                  </button>
                ))}
              </>
            ) : (
              <span className="sa-tab-btn is-on">ARCHIVE // 方案演化分支与历史版本库</span>
            )}
          </nav>

          <div className="sa-action-cell">
            <span className="mono" style={{ fontSize: 10.5, color: 'var(--sa-muted)' }}>
              {savedNotice || `${versionId.toUpperCase()} · 60FPS SYNC`}
            </span>
            <button type="button" className="sa-save-btn" onClick={triggerSave}>
              保存快照
            </button>
          </div>
        </header>
      )}

      {/* Main 3-Column Swiss Hairline Grid */}
      <div className="sa-body-grid">
        {/* LEFT COLUMN */}
        <aside className="sa-col-left">
          {/* Top Solid Graphite Hero Tile (Ref #04 inspired) */}
          <div className="sa-hero-dark">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="sa-eyebrow mono">
                {scheme === 'baseline' ? 'BASELINE TOTAL' : 'EST. TOTAL (ALL ZONES)'}
              </span>
              <span className="mono" style={{ fontSize: 10, color: '#8E95A2' }}>116.5 m²</span>
            </div>
            <div className="sa-hero-num display-light">{formatMoney(currentTotals.knownTotal)}</div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5 }}>
              <span className="mono" style={{ color: deltaTotal <= 0 ? '#7990FF' : '#F87171', fontWeight: 600 }}>
                {deltaTotal === 0
                  ? '0.0% · 基准对照组'
                  : `${deltaPct > 0 ? '+' : ''}${deltaPct}% · 省 ${formatMoney(Math.abs(deltaTotal))}`}
              </span>
              <span className="mono" style={{ fontSize: 10, color: '#8E95A2' }}>DECIMAL OK</span>
            </div>
          </div>

          {/* Middle Room Zone Selector */}
          <div className="sa-zones-cell">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
              <span className="sa-eyebrow mono">SPATIAL ZONES</span>
              <span className="mono" style={{ fontSize: 10, color: 'var(--sa-muted)' }}>4 区</span>
            </div>
            {INITIAL_ZONES.map((z) => {
              const on = z.id === activeZoneId;
              const mat = getMaterial(currentMap[z.id] ?? z.defaultReplacementId);
              return (
                <button
                  key={z.id}
                  type="button"
                  className={`sa-zone-item ${on ? 'is-on' : ''}`}
                  onClick={() => setActiveZoneId(z.id)}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span
                      style={{
                        width: 6,
                        height: 6,
                        background: on ? 'var(--sa-blue)' : '#9BA1B0',
                        flexShrink: 0,
                      }}
                    />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {z.code} {z.name}
                    </span>
                  </span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    <span className="mono" style={{ fontSize: 11, color: on ? 'var(--sa-blue)' : 'var(--sa-muted)' }}>
                      {z.areaM2}m²
                    </span>
                    {on && <span className="mono" style={{ color: 'var(--sa-blue)', fontSize: 11 }}>┐</span>}
                    {!on && z.locked && <span className="mono" style={{ fontSize: 9.5, color: 'var(--sa-muted)' }}>🔒</span>}
                  </span>
                  <span className="sr-only">{mat.name}</span>
                </button>
              );
            })}
            <div style={{ marginTop: 'auto', paddingTop: 8, borderTop: '1px solid var(--sa-line)', fontSize: 11, color: 'var(--sa-muted)' }}>
              当前材料：<strong style={{ color: 'var(--sa-ink)', fontWeight: 600 }}>{activeMetrics.material.name}</strong>
            </div>
          </div>

          {/* Bottom Denominator + Dot-Matrix Cell */}
          <div className="sa-dot-matrix-cell">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
              <span className="sa-eyebrow mono" style={{ whiteSpace: 'nowrap' }}>CRATES · QTY</span>
              <div className="mono" style={{ fontSize: 17, fontWeight: 400, whiteSpace: 'nowrap', flexShrink: 0 }}>
                <strong style={{ color: 'var(--sa-blue)', fontWeight: 600 }}>{activeMetrics.packs}</strong>
                <span style={{ color: 'var(--sa-muted)', fontSize: 12.5 }}> / {currentTotals.totalPacks} 箱</span>
              </div>
            </div>

            <div className="sa-dots-grid" aria-hidden="true">
              {crateDots.map((cls, i) => (
                <span key={i} className={`sa-dot-unit ${cls}`} />
              ))}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 6, borderTop: '1px solid var(--sa-line)' }}>
              <span className="sa-eyebrow mono">SNAPSHOT</span>
              <div style={{ display: 'flex', gap: 6 }}>
                {ARCHIVE_VERSIONS.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    className="mono"
                    onClick={() => applyVersion(v.id)}
                    style={{
                      fontSize: 10.5,
                      padding: '1px 6px',
                      border: '1px solid',
                      borderColor: versionId === v.id ? 'var(--sa-blue)' : 'var(--sa-line)',
                      background: versionId === v.id ? 'var(--sa-blue)' : '#FFFFFF',
                      color: versionId === v.id ? '#FFFFFF' : 'var(--sa-muted)',
                    }}
                  >
                    {v.tag}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </aside>

        {/* CENTER STAGE */}
        <main className="sa-col-center">
          {realm === 'studio' && tab === 'plan' && (
            <>
              <div className="sa-center-bar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {activeZone.code} · {activeZone.name}
                  </span>
                  <span style={{ color: 'var(--sa-muted)' }}>
                    {activeZone.wallName} · {activeZone.detailCode}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <div className="sa-toggle-grp">
                    <button
                      type="button"
                      className={`sa-toggle-btn ${scheme === 'baseline' ? 'is-on' : ''}`}
                      onClick={() => setScheme('baseline')}
                    >
                      基准
                    </button>
                    <button
                      type="button"
                      className={`sa-toggle-btn ${scheme === 'replacement' ? 'is-on' : ''}`}
                      onClick={() => setScheme('replacement')}
                    >
                      替换
                    </button>
                  </div>
                  <div className="sa-toggle-grp">
                    <button
                      type="button"
                      className={`sa-toggle-btn ${!mode25D ? 'is-on' : ''}`}
                      onClick={() => setMode25D(false)}
                    >
                      2D 平面
                    </button>
                    <button
                      type="button"
                      className={`sa-toggle-btn ${mode25D ? 'is-on' : ''}`}
                      onClick={() => setMode25D(true)}
                    >
                      2.5D 轴测
                    </button>
                  </div>
                </div>
              </div>

              <div className="sa-canvas-stage">
                <SwissHalftonePlan
                  zones={INITIAL_ZONES}
                  activeZoneId={activeZoneId}
                  onSelectZone={setActiveZoneId}
                  mode25D={mode25D}
                  spliceRatio={spliceRatio}
                />
              </div>

              <div className="sa-bottom-strip">
                {(
                  [
                    ['select', '↖ 选择'],
                    ['vertex', '◇ 顶点'],
                    ['dim', `↔ 边长 ${activeZone.widthM.toFixed(2)}m`],
                    ['splice', '✂ 双拼切分'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={`sa-strip-btn ${activeTool === k ? 'is-on' : ''}`}
                    onClick={() => setActiveTool(k)}
                  >
                    {lbl}
                  </button>
                ))}
                {activeTool === 'splice' && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px', fontSize: 11 }}>
                    <span className="mono">副材比例</span>
                    <input
                      type="range"
                      min={0.15}
                      max={0.5}
                      step={0.01}
                      value={spliceRatio}
                      onChange={(e) => setSpliceRatio(Number(e.target.value))}
                      style={{ width: 68, accentColor: '#0E2DF2' }}
                    />
                    <span className="mono">{Math.round(spliceRatio * 100)}%</span>
                  </div>
                )}
              </div>
            </>
          )}

          {realm === 'studio' && tab === 'compare' && (
            <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
              <div className="sa-center-bar">
                <div className="sa-toggle-grp">
                  <button
                    type="button"
                    className={`sa-toggle-btn ${compareScope === 'micro' ? 'is-on' : ''}`}
                    onClick={() => setCompareScope('micro')}
                  >
                    ◈ 单区材料对决 ({activeZone.code})
                  </button>
                  <button
                    type="button"
                    className={`sa-toggle-btn ${compareScope === 'macro' ? 'is-on' : ''}`}
                    onClick={() => setCompareScope('macro')}
                  >
                    ❖ 全屋方案总对比
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setPresentation((p) => !p)}
                  style={{
                    padding: '4px 10px',
                    border: '1px solid var(--sa-ink)',
                    background: presentation ? 'var(--sa-blue)' : '#FFFFFF',
                    color: presentation ? '#FFFFFF' : 'var(--sa-ink)',
                    fontSize: 11,
                    fontWeight: 600,
                  }}
                >
                  {presentation ? '✕ 退出甲方汇报态' : '⤢ 纯净甲方汇报态'}
                </button>
              </div>

              {compareScope === 'micro' ? (
                <div
                  style={{
                    flex: 1,
                    display: 'grid',
                    gridTemplateColumns: 'repeat(4, 1fr)',
                    minHeight: 0,
                  }}
                >
                  {SAMPLE_MATERIALS.map((mat, idx) => {
                    const mCalc = calcZoneMetrics(activeZone, mat.id);
                    const baseCalc = calcZoneMetrics(activeZone, activeZone.baselineMaterialId);
                    const diff =
                      mCalc.floorCost != null && baseCalc.floorCost != null
                        ? mCalc.floorCost - baseCalc.floorCost
                        : null;
                    const isSelected = currentMap[activeZone.id] === mat.id;
                    return (
                      <div
                        key={mat.id}
                        style={{
                          borderRight: idx < 3 ? '1px solid var(--sa-line)' : 0,
                          padding: 16,
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          background: isSelected ? '#F5F7FF' : '#FFFFFF',
                          borderTop: isSelected ? '3px solid var(--sa-blue)' : '3px solid transparent',
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5 }}>
                            <span className="mono" style={{ color: isSelected ? 'var(--sa-blue)' : 'var(--sa-muted)', fontWeight: 600 }}>
                              {mat.code}
                            </span>
                            <span className="mono" style={{ color: isSelected ? 'var(--sa-blue)' : 'var(--sa-muted)' }}>
                              {mat.aiTag}
                            </span>
                          </div>
                          <div>
                            <div style={{ fontSize: 14, fontWeight: 600 }}>{mat.name}</div>
                            <div className="mono" style={{ fontSize: 11, color: 'var(--sa-muted)' }}>{mat.spec}</div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid var(--sa-line)', borderBottom: '1px solid var(--sa-line)' }}>
                            <MaterialTextureTile kind={mat.swatchKind} size={46} style={{ border: '1px solid var(--sa-line)' }} />
                            <div>
                              <div className="display-light" style={{ fontSize: 24, lineHeight: 1.05, color: isSelected ? 'var(--sa-blue)' : 'var(--sa-ink)' }}>
                                {formatMoney(mCalc.floorCost)}
                              </div>
                              <div className="mono" style={{ fontSize: 10.5, color: 'var(--sa-muted)', marginTop: 2 }}>
                                {mCalc.packs} 箱 · {mCalc.purchasedArea}m²
                              </div>
                            </div>
                          </div>
                          <div style={{ fontSize: 11, display: 'grid', gap: 4 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                              <span style={{ color: 'var(--sa-muted)' }}>较基准差额</span>
                              <span className="mono" style={{ color: diff != null && diff < 0 ? 'var(--sa-blue)' : 'var(--sa-ink)', fontWeight: 600 }}>
                                {diff == null ? '待计' : diff === 0 ? '基准' : `${diff < 0 ? '-' : '+'}${formatMoney(Math.abs(diff))}`}
                              </span>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                              <span style={{ color: 'var(--sa-muted)' }}>防滑 / 防火</span>
                              <span className="mono">{mat.slipRating} · {mat.fireRating}</span>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                              <span style={{ color: 'var(--sa-muted)' }}>证据来源</span>
                              <span className="mono">{provenanceText(mat.provenance.slip)}</span>
                            </div>
                          </div>
                          <p style={{ fontSize: 11, color: 'var(--sa-muted)', lineHeight: 1.45, margin: 0 }}>{mat.note}</p>
                        </div>

                        <button
                          type="button"
                          onClick={() => assignMaterial(activeZone.id, mat.id)}
                          style={{
                            height: 30,
                            border: '1px solid',
                            borderColor: isSelected ? 'var(--sa-blue)' : 'var(--sa-ink)',
                            background: isSelected ? 'var(--sa-blue)' : '#FFFFFF',
                            color: isSelected ? '#FFFFFF' : 'var(--sa-ink)',
                            fontSize: 11.5,
                            fontWeight: 600,
                          }}
                        >
                          {isSelected ? '● 当前方案已应用' : '设为当前区替换材'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div style={{ flex: 1, padding: 20, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                  <div style={{ border: '1px solid var(--sa-line)', padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <span className="sa-eyebrow mono">BASELINE FULL SCHEME (v1.0)</span>
                    <div className="display-light" style={{ fontSize: 40 }}>{formatMoney(baselineTotals.knownTotal)}</div>
                    <div style={{ display: 'grid', gap: 8, borderTop: '1px solid var(--sa-line)', paddingTop: 12 }}>
                      {baselineTotals.items.map((it) => (
                        <div key={it.zone.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                          <span>{it.zone.code} {it.zone.name} · {it.material.name}</span>
                          <span className="mono">{formatMoney(it.totalCost)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div style={{ border: '2px solid var(--sa-blue)', background: '#F6F8FF', padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span className="sa-eyebrow mono" style={{ color: 'var(--sa-blue)' }}>CURRENT WORKING SCHEME</span>
                      <span className="mono" style={{ color: 'var(--sa-blue)', fontWeight: 600 }}>
                        {deltaPct}% ({formatMoney(Math.abs(deltaTotal))} 节省)
                      </span>
                    </div>
                    <div className="display-light" style={{ fontSize: 40, color: 'var(--sa-blue)' }}>{formatMoney(currentTotals.knownTotal)}</div>
                    <div style={{ display: 'grid', gap: 8, borderTop: '1px solid var(--sa-line)', paddingTop: 12 }}>
                      {currentTotals.items.map((it) => (
                        <div key={it.zone.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                          <span>{it.zone.code} {it.zone.name} · <strong>{it.material.name}</strong></span>
                          <span className="mono" style={{ fontWeight: 600 }}>{formatMoney(it.totalCost)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {realm === 'studio' && tab === 'discover' && (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
              <div style={{ padding: 16, borderBottom: '1px solid var(--sa-line)', display: 'grid', gridTemplateColumns: '1.3fr 1fr', gap: 16, background: 'var(--sa-cell)' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <span className="sa-eyebrow mono">AGENT AUTONOMOUS SEARCH · 意图自主搜材</span>
                  <div style={{ display: 'flex', gap: 0 }}>
                    <input
                      value={aiQuery}
                      onChange={(e) => setAiQuery(e.target.value)}
                      style={{ flex: 1, height: 34, padding: '0 10px', border: '1px solid var(--sa-ink)', background: '#FFFFFF', fontSize: 12 }}
                    />
                    <button type="button" className="sa-save-btn" style={{ height: 34 }}>检索入池</button>
                  </div>
                </div>
                <div style={{ border: '1px dashed var(--sa-blue)', background: '#FFFFFF', padding: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <div>
                    <div className="mono" style={{ fontSize: 10.5, color: 'var(--sa-blue)', fontWeight: 600 }}>多模态小样识图补全</div>
                    <div style={{ fontSize: 11, color: 'var(--sa-muted)' }}>
                      {scanDone ? '已识别 750×1500 · 联网补全 R10 / 2.25m²/箱' : '拖拽或 Ctrl+V 粘贴色卡图/手册截图'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setScanDone((v) => !v)}
                    style={{ padding: '4px 10px', border: '1px solid var(--sa-line)', fontSize: 11 }}
                  >
                    {scanDone ? '重置示例' : '运行识别'}
                  </button>
                </div>
              </div>
              <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '1fr 1fr', overflowY: 'auto' }}>
                {SAMPLE_MATERIALS.map((mat, i) => {
                  const applied = currentMap[activeZone.id] === mat.id;
                  return (
                    <div
                      key={mat.id}
                      style={{
                        padding: 16,
                        borderRight: i % 2 === 0 ? '1px solid var(--sa-line)' : 0,
                        borderBottom: '1px solid var(--sa-line)',
                        display: 'flex',
                        gap: 14,
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                        <MaterialTextureTile kind={mat.swatchKind} size={52} style={{ border: '1px solid var(--sa-line)' }} />
                        <div>
                          <div style={{ fontSize: 13.5, fontWeight: 600 }}>{mat.name}</div>
                          <div className="mono" style={{ fontSize: 11, color: 'var(--sa-muted)' }}>{mat.spec} · {mat.slipRating} · ¥{mat.unitPrice}/m²</div>
                          <div className="mono" style={{ fontSize: 10.5, color: 'var(--sa-blue)', marginTop: 3 }}>{mat.provenance.sourceLabel}</div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => assignMaterial(activeZone.id, mat.id)}
                        style={{
                          padding: '6px 12px',
                          border: '1px solid var(--sa-blue)',
                          background: applied ? 'var(--sa-blue)' : '#FFFFFF',
                          color: applied ? '#FFFFFF' : 'var(--sa-blue)',
                          fontSize: 11,
                          fontWeight: 600,
                        }}
                      >
                        {applied ? '已选定' : `应用至 ${activeZone.code}`}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {realm === 'studio' && tab === 'schedule' && (
            <div style={{ flex: 1, padding: 18, overflowY: 'auto' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 12 }}>
                <span style={{ fontSize: 14, fontWeight: 600 }}>工程算量与整箱采购明细 (BOQ)</span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--sa-muted)' }}>CRATE CEILING VERIFIED</span>
              </div>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--sa-ink)', textAlign: 'left', color: 'var(--sa-muted)' }} className="mono">
                    <th style={{ padding: '8px 6px' }}>空间</th>
                    <th>材料与规格</th>
                    <th>净面积</th>
                    <th>实买箱数</th>
                    <th>收口节点</th>
                    <th style={{ textAlign: 'right' }}>分项合计</th>
                  </tr>
                </thead>
                <tbody>
                  {currentTotals.items.map((it) => (
                    <tr key={it.zone.id} style={{ borderBottom: '1px solid var(--sa-line)' }}>
                      <td style={{ padding: '10px 6px', fontWeight: 600 }}>{it.zone.code} {it.zone.name}</td>
                      <td>{it.material.name} <span className="mono" style={{ color: 'var(--sa-muted)', fontSize: 11 }}>({it.material.spec})</span></td>
                      <td className="mono">{it.netArea} m²</td>
                      <td className="mono">{it.packs} 箱 ({it.purchasedArea}m²)</td>
                      <td className="mono" style={{ fontSize: 11 }}>{it.zone.detailCode} · {it.detailPacks}根</td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 600, color: 'var(--sa-blue)' }}>{formatMoney(it.totalCost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {realm === 'archive' && (
            <div style={{ flex: 1, padding: 18, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 14, overflowY: 'auto' }}>
              {ARCHIVE_VERSIONS.map((v) => {
                const vTotals = calcPlanTotals(INITIAL_ZONES, v.assignments);
                const on = versionId === v.id;
                return (
                  <div
                    key={v.id}
                    style={{
                      border: on ? '2px solid var(--sa-blue)' : '1px solid var(--sa-line)',
                      padding: 16,
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      background: on ? '#F6F8FF' : '#FFFFFF',
                    }}
                  >
                    <div style={{ display: 'grid', gap: 10 }}>
                      <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--sa-muted)' }}>
                        <span>{v.revCode} · SHA {v.sha}</span>
                        <span>{v.date}</span>
                      </div>
                      <div style={{ fontSize: 15, fontWeight: 600 }}>{v.tag} {v.label}</div>
                      <div className="display-light" style={{ fontSize: 32, color: on ? 'var(--sa-blue)' : 'var(--sa-ink)' }}>
                        {formatMoney(vTotals.knownTotal)}
                      </div>
                      <p style={{ fontSize: 11.5, color: 'var(--sa-muted)', margin: 0, lineHeight: 1.5 }}>{v.summary}</p>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {Object.values(v.assignments).slice(0, 3).map((mid, idx) => (
                          <MaterialTextureTile key={idx} kind={getMaterial(mid).swatchKind} size={28} style={{ border: '1px solid var(--sa-line)' }} />
                        ))}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => { applyVersion(v.id); setRealm('studio'); setTab('plan'); }}
                      style={{
                        marginTop: 14,
                        height: 30,
                        border: '1px solid var(--sa-ink)',
                        background: on ? 'var(--sa-blue)' : '#FFFFFF',
                        color: on ? '#FFFFFF' : 'var(--sa-ink)',
                        fontSize: 11.5,
                        fontWeight: 600,
                      }}
                    >
                      {on ? '● 当前激活快照' : '载入 STUDIO 画布'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </main>

        {/* RIGHT COLUMN (3 Balanced Swiss Rhythm Cells) */}
        <aside className="sa-col-right">
          {/* Cell 1: Specimen Swatch + Quick Swap + Floor Cost Donut Ring */}
          <div className="sa-right-swatch">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="sa-eyebrow mono">SPECIMEN // {activeMetrics.material.code}</span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--sa-blue)' }}>
                {provenanceText(activeMetrics.material.provenance.slip)}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <MaterialTextureTile
                  kind={activeMetrics.material.swatchKind}
                  size={68}
                  style={{ border: '1px solid var(--sa-line)' }}
                />
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>{activeMetrics.material.name}</div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--sa-muted)' }}>
                    {activeMetrics.material.spec}
                  </div>
                  <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>
                    {formatMoney(activeMetrics.floorCost)} ({activeMetrics.packs}箱)
                  </div>
                </div>
              </div>

              {/* Clean SVG Swiss Donut Gauge */}
              <svg width="64" height="64" viewBox="0 0 64 64" style={{ flexShrink: 0 }}>
                <circle cx="32" cy="32" r="24" fill="none" stroke="#DDE1EB" strokeWidth="6" />
                <circle
                  cx="32"
                  cy="32"
                  r="24"
                  fill="none"
                  stroke="#0E2DF2"
                  strokeWidth="6"
                  strokeDasharray={ringDash}
                  transform="rotate(-90 32 32)"
                />
                <text x="32" y="30" textAnchor="middle" fill="#1B1C20" fontSize="11" fontFamily="JBM, monospace" fontWeight="600">
                  {floorSharePct}%
                </text>
                <text x="32" y="41" textAnchor="middle" fill="#6B7080" fontSize="8">
                  地面占比
                </text>
              </svg>
            </div>

            {/* Instant 4-chip Material Switcher */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4 }}>
              {SAMPLE_MATERIALS.map((m) => {
                const on = activeMetrics.material.id === m.id;
                const shortLabel =
                  m.id === 'mat-travertine'
                    ? '白洞石'
                    : m.id === 'mat-microcement'
                      ? '微水泥'
                      : m.id === 'mat-quartz'
                        ? '石英砖'
                        : '白橡木';
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => assignMaterial(activeZone.id, m.id)}
                    style={{
                      padding: '4px 6px',
                      border: '1px solid',
                      borderColor: on ? 'var(--sa-blue)' : 'var(--sa-line)',
                      background: on ? 'var(--sa-blue)' : '#FFFFFF',
                      color: on ? '#FFFFFF' : 'var(--sa-ink)',
                      fontSize: 10.5,
                      fontWeight: on ? 600 : 400,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {shortLabel}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Cell 2: Oversized Ultralight Area Metric */}
          <div className="sa-right-area">
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span className="sa-eyebrow mono">ACTIVE NET AREA</span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--sa-muted)' }}>
                周长 {activeZone.perimeterM}m
              </span>
            </div>
            <div className="sa-area-giant display-light">
              {activeMetrics.netArea.toFixed(1)}<span style={{ fontSize: 22, marginLeft: 3 }}>m²</span>
            </div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--sa-muted)' }}>
              {activeMetrics.material.slipRating} 防滑 · {activeMetrics.material.fireRating} · 损耗 {Math.round(activeMetrics.material.wasteRate * 100)}%
            </div>
          </div>

          {/* Cell 3: Solid Klein-Blue CAD Construction Node Cell */}
          <div className="sa-right-blue">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="mono" style={{ fontSize: 10, letterSpacing: '0.08em', opacity: 0.85 }}>
                CAD DETAIL // {activeZone.detailCode}
              </span>
              <span className="mono" style={{ fontSize: 11, fontWeight: 600 }}>
                {formatMoney(activeMetrics.detailCost)}
              </span>
            </div>

            <div className="sa-cad-wrap" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', margin: '4px 0' }}>
              <DetailDiagram svgKey={activeZone.svgKey} />
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: 11.5 }}>
              <span style={{ fontWeight: 600 }}>{activeZone.detailName}</span>
              <span className="mono" style={{ opacity: 0.9 }}>
                {activeZone.perimeterM}m · {activeMetrics.detailPacks}根
              </span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
