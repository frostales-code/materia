import { useMemo, useState } from 'react';
import DetailDiagram from '../DetailDiagram';
import {
  ARCHIVE_VERSIONS,
  INITIAL_ZONES,
  SAMPLE_MATERIALS,
  calcPlanTotals,
  calcZoneMetrics,
  formatMoney,
  provenanceText,
  type RealmMode,
  type StudioTab,
} from './sampleData';
import { FluidThreadPlan, MaterialTextureTile } from './SamplePlans';

export default function SampleD_FluidThread() {
  const [realm, setRealm] = useState<RealmMode>('studio');
  const [tab, setTab] = useState<StudioTab>('plan');
  const [activeZoneId, setActiveZoneId] = useState<string>('zn-01');
  const [scheme, setScheme] = useState<'baseline' | 'replacement'>('replacement');
  const [versionId, setVersionId] = useState('v3');
  const [compareScope, setCompareScope] = useState<'micro' | 'macro'>('micro');
  const [presentation, setPresentation] = useState(false);
  const [assignments, setAssignments] = useState<Record<string, string>>(
    () => ({ ...ARCHIVE_VERSIONS[2].assignments }),
  );
  const [activeTool, setActiveTool] = useState<'select' | 'vertex' | 'dim' | 'splice'>('select');
  const [aiQuery, setAiQuery] = useState('展厅主区 R10 柔光微水泥 + 白橡木双拼平替');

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

  return (
    <div className="sample-d">
      {/* Sculpted Concave Charcoal-Olive Header Ribbon (Ref #05 exact mood) */}
      {!presentation && (
        <header className="sd-top-shell">
          <svg className="sd-ribbon-svg" viewBox="0 0 1440 54" preserveAspectRatio="none" aria-hidden="true">
            <path d="M 320 0 C 400 0, 415 50, 495 50 L 1440 50 L 1440 0 Z" fill="#3C3D3B" />
          </svg>

          <div className="sd-top-left">
            <span style={{ fontSize: 14, fontWeight: 600, letterSpacing: '-0.01em' }}>Aurora · 材研</span>
            <div style={{ display: 'inline-flex', padding: 2, borderRadius: 999, border: '1px solid var(--sd-line)', background: '#FFFFFF' }}>
              <button
                type="button"
                onClick={() => setRealm('studio')}
                style={{
                  padding: '3px 10px',
                  borderRadius: 999,
                  fontSize: 11,
                  fontWeight: 600,
                  background: realm === 'studio' ? '#1E1F1D' : 'transparent',
                  color: realm === 'studio' ? '#FFFFFF' : 'var(--sd-muted)',
                }}
              >
                STUDIO
              </button>
              <button
                type="button"
                onClick={() => setRealm('archive')}
                style={{
                  padding: '3px 10px',
                  borderRadius: 999,
                  fontSize: 11,
                  fontWeight: 600,
                  background: realm === 'archive' ? '#E9FA46' : 'transparent',
                  color: '#1E1F1D',
                }}
              >
                ARCHIVE
              </button>
            </div>
          </div>

          <nav className="sd-top-right" aria-label="主模式切换">
            {realm === 'studio' ? (
              (
                [
                  ['plan', '01 空间画布'],
                  ['compare', '02 横向比选'],
                  ['discover', '03 AI 寻材'],
                  ['schedule', '04 清单'],
                ] as const
              ).map(([id, lbl]) => (
                <button
                  key={id}
                  type="button"
                  className={`sd-pill-tab ${tab === id ? 'is-on' : ''}`}
                  onClick={() => setTab(id)}
                >
                  {lbl}
                </button>
              ))
            ) : (
              <span className="sd-pill-tab is-on" style={{ display: 'inline-flex', alignItems: 'center' }}>
                ARCHIVE // 演化节点连线视图
              </span>
            )}
          </nav>
        </header>
      )}

      {/* Calm Horizontal Parameter Strip (Ref #05 signature) */}
      <div className="sd-metrics-strip">
        <div className="sd-metric-kv">
          <span className="sd-metric-k">当前空间 ({activeZone.code})</span>
          <span className="sd-metric-v">{activeZone.name}</span>
        </div>
        <div className="sd-metric-kv">
          <span className="sd-metric-k">净面积 / 周长</span>
          <span className="sd-metric-v mono">{activeMetrics.netArea} m² · {activeZone.perimeterM} m</span>
        </div>
        <div className="sd-metric-kv">
          <span className="sd-metric-k">全屋综合造价</span>
          <span className="sd-metric-v mono">{formatMoney(currentTotals.knownTotal)}</span>
        </div>
        <div className="sd-metric-kv">
          <span className="sd-metric-k">较原基准变化</span>
          <span className="sd-metric-v mono">
            {deltaTotal === 0 ? '基准对照' : `节省 ${formatMoney(Math.abs(deltaTotal))}`}
          </span>
        </div>
        <div className="sd-metric-kv">
          <span className="sd-metric-k">实买箱数 (整箱取整)</span>
          <span className="sd-metric-v mono">{activeMetrics.packs} 箱 · {activeMetrics.purchasedArea} m²</span>
        </div>
      </div>

      {/* Main Fluid Workspace */}
      {realm === 'studio' && tab === 'plan' && (
        <div className="sd-workspace">
          <div className="sd-upper-stage">
            {/* Left Floating Calm Plan Card */}
            <div className="sd-float-card" style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <div style={{ display: 'flex', gap: 6 }}>
                  {INITIAL_ZONES.map((z) => (
                    <button
                      key={z.id}
                      type="button"
                      onClick={() => setActiveZoneId(z.id)}
                      style={{
                        padding: '3px 10px',
                        borderRadius: 999,
                        border: '1px solid',
                        borderColor: activeZoneId === z.id ? '#1E1F1D' : 'var(--sd-line)',
                        background: activeZoneId === z.id ? '#E9FA46' : '#FFFFFF',
                        color: '#1E1F1D',
                        fontSize: 11,
                        fontWeight: activeZoneId === z.id ? 600 : 400,
                      }}
                    >
                      {z.name}
                    </button>
                  ))}
                </div>
                <div style={{ display: 'inline-flex', borderRadius: 999, border: '1px solid var(--sd-line)', padding: 2, background: '#F4F4F1' }}>
                  <button
                    type="button"
                    onClick={() => setScheme('baseline')}
                    style={{
                      padding: '2px 9px',
                      borderRadius: 999,
                      fontSize: 10.5,
                      background: scheme === 'baseline' ? '#1E1F1D' : 'transparent',
                      color: scheme === 'baseline' ? '#FFFFFF' : 'var(--sd-muted)',
                    }}
                  >
                    基准
                  </button>
                  <button
                    type="button"
                    onClick={() => setScheme('replacement')}
                    style={{
                      padding: '2px 9px',
                      borderRadius: 999,
                      fontSize: 10.5,
                      background: scheme === 'replacement' ? '#1E1F1D' : 'transparent',
                      color: scheme === 'replacement' ? '#FFFFFF' : 'var(--sd-muted)',
                    }}
                  >
                    替换
                  </button>
                </div>
              </div>
              <div style={{ flex: 1, minHeight: 0 }}>
                <FluidThreadPlan zones={INITIAL_ZONES} activeZoneId={activeZoneId} onSelectZone={setActiveZoneId} />
              </div>
            </div>

            {/* Right Clean Specimen & CAD Cards */}
            <div style={{ display: 'grid', gridTemplateRows: '1fr auto', gap: 12, minHeight: 0 }}>
              <div className="sd-float-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 13.5, fontWeight: 600 }}>{activeMetrics.material.name}</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--sd-muted)' }}>{activeMetrics.material.spec}</span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
                  <MaterialTextureTile kind={activeMetrics.material.swatchKind} size={76} style={{ borderRadius: 10, border: '1px solid var(--sd-line)' }} />
                  <div style={{ display: 'grid', gap: 4 }}>
                    <div className="mono" style={{ fontSize: 22, fontWeight: 600 }}>{formatMoney(activeMetrics.floorCost)}</div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--sd-muted)' }}>
                      {activeMetrics.packs} 箱 · 防滑 {activeMetrics.material.slipRating} · {activeMetrics.material.fireRating}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--sd-muted)' }}>{activeMetrics.material.provenance.sourceLabel}</div>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {SAMPLE_MATERIALS.map((m) => {
                    const on = activeMetrics.material.id === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => assignMaterial(activeZone.id, m.id)}
                        style={{
                          padding: '4px 10px',
                          borderRadius: 999,
                          border: '1px solid',
                          borderColor: on ? '#1E1F1D' : 'var(--sd-line)',
                          background: on ? '#1E1F1D' : '#F8F8F6',
                          color: on ? '#FFFFFF' : 'var(--sd-ink)',
                          fontSize: 11,
                          fontWeight: on ? 600 : 400,
                        }}
                      >
                        {m.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                className="sd-float-card"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  '--la-draw-ink': '#1E1F1D',
                  '--la-draw-accent': '#3C3D3B',
                  '--la-draw-accent-deep': '#1E1F1D',
                } as React.CSSProperties}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <DetailDiagram svgKey={activeZone.svgKey} compact />
                  <div>
                    <div style={{ fontSize: 12.5, fontWeight: 600 }}>{activeZone.detailCode} · {activeZone.detailName}</div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--sd-muted)' }}>
                      {activeZone.wallName} · {activeMetrics.detailPacks} 根
                    </div>
                  </div>
                </div>
                <span className="mono" style={{ fontSize: 13, fontWeight: 600 }}>{formatMoney(activeMetrics.detailCost)}</span>
              </div>
            </div>
          </div>

          {/* Lower Connected-Thread Flow Band w/ Acid-Lime Node */}
          <div className="sd-thread-band">
            {/* Timeline Milestone Nodes Sitting Along Continuous Thread (y=17px center) */}
            <div style={{ position: 'relative', height: 34, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 24px', zIndex: 2 }}>
              <div style={{ position: 'absolute', left: 0, right: 0, top: '50%', height: 1, background: '#C2C4BE', zIndex: 0 }} aria-hidden="true" />
              <div style={{ position: 'relative', zIndex: 2, display: 'flex', alignItems: 'center', gap: 28 }}>
                {ARCHIVE_VERSIONS.map((v) => {
                  const on = versionId === v.id;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => applyVersion(v.id)}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '4px 13px',
                        borderRadius: 999,
                        background: on ? '#E9FA46' : '#FFFFFF',
                        border: '1px solid',
                        borderColor: on ? '#1E1F1D' : '#C5C7C1',
                        fontSize: 11.5,
                        fontWeight: on ? 600 : 500,
                      }}
                    >
                      <span style={{ width: 6, height: 6, borderRadius: '50%', background: on ? '#1E1F1D' : '#A0A29C' }} />
                      <span>{v.tag} {v.label}</span>
                    </button>
                  );
                })}
              </div>

              <span className="mono" style={{ position: 'relative', zIndex: 2, fontSize: 10.5, color: 'var(--sd-muted)', background: '#E7E8E4', padding: '0 10px' }}>
                THREAD SYNC // 60FPS
              </span>
            </div>

            {/* Aligned Vertical Connector Ticks (flush y=17px -> capsule top) + Tool Dock */}
            <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
              <div style={{ display: 'flex', gap: 12 }}>
                {[
                  {
                    key: 'floor',
                    node: <>主地面 · <strong>{activeMetrics.material.name}</strong> <span className="mono">({formatMoney(activeMetrics.floorCost)})</span></>,
                    dark: false,
                  },
                  {
                    key: 'detail',
                    node: <>收口节点 · <strong>{activeZone.detailName}</strong> <span className="mono">({activeZone.perimeterM}m)</span></>,
                    dark: false,
                  },
                  {
                    key: 'prov',
                    node: <>{activeMetrics.material.slipRating} · {provenanceText(activeMetrics.material.provenance.slip)}</>,
                    dark: true,
                  },
                ].map((item) => (
                  <div key={item.key} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                    <svg width="24" height="49" viewBox="0 0 24 49" aria-hidden="true" style={{ marginTop: -17, display: 'block', zIndex: 1 }}>
                      <path d="M 4 0 L 4 22 Q 4 32, 12 32 L 12 49" fill="none" stroke="#9A9C96" strokeWidth="1.2" />
                      <circle cx="4" cy="1" r="2.5" fill="#1E1F1D" />
                    </svg>
                    <div
                      style={{
                        height: 32,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '0 14px',
                        borderRadius: 999,
                        background: item.dark ? '#3C3D3B' : '#FFFFFF',
                        color: item.dark ? '#FFFFFF' : '#1E1F1D',
                        border: item.dark ? '1px solid #3C3D3B' : '1px solid var(--sd-line)',
                        fontSize: 11.5,
                      }}
                    >
                      {item.node}
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ display: 'inline-flex', padding: 3, borderRadius: 999, background: '#FFFFFF', border: '1px solid var(--sd-line)', gap: 2 }}>
                {(
                  [
                    ['select', '选择'],
                    ['vertex', '顶点'],
                    ['dim', '边长'],
                    ['splice', '双拼'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setActiveTool(k)}
                    style={{
                      padding: '4px 12px',
                      borderRadius: 999,
                      fontSize: 11,
                      fontWeight: 600,
                      background: activeTool === k ? '#E9FA46' : 'transparent',
                      color: '#1E1F1D',
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {realm === 'studio' && tab === 'compare' && (
        <div className="sd-workspace" style={{ overflowY: 'auto' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'inline-flex', padding: 3, borderRadius: 999, background: '#FFFFFF', border: '1px solid var(--sd-line)' }}>
              <button type="button" onClick={() => setCompareScope('micro')} style={{ padding: '4px 12px', borderRadius: 999, fontSize: 11.5, fontWeight: 600, background: compareScope === 'micro' ? '#1E1F1D' : 'transparent', color: compareScope === 'micro' ? '#FFFFFF' : 'var(--sd-ink)' }}>
                ◈ 单区对决 ({activeZone.name})
              </button>
              <button type="button" onClick={() => setCompareScope('macro')} style={{ padding: '4px 12px', borderRadius: 999, fontSize: 11.5, fontWeight: 600, background: compareScope === 'macro' ? '#1E1F1D' : 'transparent', color: compareScope === 'macro' ? '#FFFFFF' : 'var(--sd-ink)' }}>
                ❖ 全屋方案总对比
              </button>
            </div>
            <button
              type="button"
              onClick={() => setPresentation((p) => !p)}
              style={{ padding: '6px 14px', borderRadius: 999, background: presentation ? '#E9FA46' : '#3C3D3B', color: presentation ? '#1E1F1D' : '#FFFFFF', fontSize: 11.5, fontWeight: 600 }}
            >
              {presentation ? '✕ 退出汇报态' : '⤢ 纯净甲方汇报态'}
            </button>
          </div>
          <div style={{ flex: 1, display: 'grid', gridTemplateColumns: compareScope === 'micro' ? 'repeat(4, 1fr)' : '1fr 1fr', gap: 14 }}>
            {compareScope === 'micro'
              ? SAMPLE_MATERIALS.map((m) => {
                  const mc = calcZoneMetrics(activeZone, m.id);
                  const on = currentMap[activeZone.id] === m.id;
                  return (
                    <div key={m.id} className="sd-float-card" style={{ border: on ? '2px solid #1E1F1D' : '1px solid var(--sd-line)', background: on ? '#FFFFFF' : 'rgba(255,255,255,0.72)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                      <div style={{ display: 'grid', gap: 10 }}>
                        <span style={{ padding: '2px 8px', borderRadius: 999, background: on ? '#E9FA46' : '#EFEFED', fontSize: 10.5, fontWeight: 600, width: 'fit-content' }}>
                          {m.aiTag}
                        </span>
                        <div style={{ fontSize: 15, fontWeight: 600 }}>{m.name}</div>
                        <MaterialTextureTile kind={m.swatchKind} size={62} style={{ borderRadius: 10, border: '1px solid var(--sd-line)' }} />
                        <div className="mono" style={{ fontSize: 22, fontWeight: 600 }}>{formatMoney(mc.floorCost)}</div>
                        <div className="mono" style={{ fontSize: 11, color: 'var(--sd-muted)' }}>{mc.packs} 箱 · {m.slipRating} · {m.fireRating}</div>
                        <p style={{ fontSize: 11.5, color: 'var(--sd-muted)', margin: 0 }}>{m.note}</p>
                      </div>
                      <button type="button" onClick={() => assignMaterial(activeZone.id, m.id)} style={{ height: 32, borderRadius: 999, background: on ? '#E9FA46' : '#1E1F1D', color: on ? '#1E1F1D' : '#FFFFFF', fontSize: 11.5, fontWeight: 600 }}>
                        {on ? '● 当前采用' : '应用材料'}
                      </button>
                    </div>
                  );
                })
              : [
                  { title: '基准全案 (v1.0)', tot: baselineTotals, accent: false },
                  { title: '当前流体优化方案', tot: currentTotals, accent: true },
                ].map((c, idx) => (
                  <div key={idx} className="sd-float-card" style={{ border: c.accent ? '2px solid #1E1F1D' : '1px solid var(--sd-line)' }}>
                    <span style={{ padding: '2px 10px', borderRadius: 999, background: c.accent ? '#E9FA46' : '#EFEFED', fontSize: 11, fontWeight: 600 }}>{c.title}</span>
                    <div className="display-light" style={{ fontSize: 38, margin: '10px 0' }}>{formatMoney(c.tot.knownTotal)}</div>
                    {c.tot.items.map((it) => (
                      <div key={it.zone.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 0', borderBottom: '1px solid #ECECE8', fontSize: 12 }}>
                        <span>{it.zone.name} · {it.material.name}</span>
                        <span className="mono">{formatMoney(it.totalCost)}</span>
                      </div>
                    ))}
                  </div>
                ))}
          </div>
        </div>
      )}

      {realm === 'studio' && tab === 'discover' && (
        <div className="sd-workspace" style={{ overflowY: 'auto' }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <input value={aiQuery} onChange={(e) => setAiQuery(e.target.value)} style={{ flex: 1, height: 38, padding: '0 16px', borderRadius: 999, border: '1px solid var(--sd-line)', background: '#FFFFFF', fontSize: 12.5 }} />
            <button type="button" style={{ height: 38, padding: '0 18px', borderRadius: 999, background: '#E9FA46', border: '1px solid #1E1F1D', fontSize: 12, fontWeight: 600 }}>AI 寻材入池</button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            {SAMPLE_MATERIALS.map((m) => (
              <div key={m.id} className="sd-float-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  <MaterialTextureTile kind={m.swatchKind} size={50} style={{ borderRadius: 8 }} />
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>{m.name}</div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--sd-muted)' }}>{m.provenance.sourceLabel}</div>
                  </div>
                </div>
                <button type="button" onClick={() => assignMaterial(activeZone.id, m.id)} style={{ padding: '6px 14px', borderRadius: 999, background: '#1E1F1D', color: '#FFFFFF', fontSize: 11, fontWeight: 600 }}>
                  应用于 {activeZone.name}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {realm === 'studio' && tab === 'schedule' && (
        <div className="sd-workspace" style={{ overflowY: 'auto' }}>
          <div className="sd-float-card">
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead>
                <tr style={{ borderBottom: '1.5px solid #1E1F1D', textAlign: 'left' }} className="mono">
                  <th style={{ padding: '10px 8px' }}>空间</th>
                  <th>材料规格</th>
                  <th>净面积</th>
                  <th>整箱实买</th>
                  <th>CAD节点</th>
                  <th style={{ textAlign: 'right' }}>分项合计</th>
                </tr>
              </thead>
              <tbody>
                {currentTotals.items.map((it) => (
                  <tr key={it.zone.id} style={{ borderBottom: '1px solid #ECECE8' }}>
                    <td style={{ padding: '10px 8px', fontWeight: 600 }}>{it.zone.name}</td>
                    <td>{it.material.name} ({it.material.spec})</td>
                    <td className="mono">{it.netArea}m²</td>
                    <td className="mono">{it.packs} 箱</td>
                    <td className="mono">{it.zone.detailName} · {it.detailPacks}根</td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(it.totalCost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {realm === 'archive' && (
        <div className="sd-workspace" style={{ overflowY: 'auto' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 }}>
            {ARCHIVE_VERSIONS.map((v) => {
              const vt = calcPlanTotals(INITIAL_ZONES, v.assignments);
              const on = versionId === v.id;
              return (
                <div key={v.id} className="sd-float-card" style={{ border: on ? '2px solid #1E1F1D' : '1px solid var(--sd-line)', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                  <div>
                    <span style={{ padding: '2px 10px', borderRadius: 999, background: on ? '#E9FA46' : '#EFEFED', fontSize: 11, fontWeight: 600 }}>
                      {v.tag} · {v.date}
                    </span>
                    <div style={{ fontSize: 16, fontWeight: 600, marginTop: 10 }}>{v.label}</div>
                    <div className="display-light" style={{ fontSize: 34, margin: '8px 0' }}>{formatMoney(vt.knownTotal)}</div>
                    <p style={{ fontSize: 12, color: 'var(--sd-muted)' }}>{v.summary}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => { applyVersion(v.id); setRealm('studio'); setTab('plan'); }}
                    style={{ height: 34, borderRadius: 999, background: on ? '#E9FA46' : '#1E1F1D', color: on ? '#1E1F1D' : '#FFFFFF', border: '1px solid #1E1F1D', fontSize: 12, fontWeight: 600, marginTop: 12 }}
                  >
                    {on ? '● 当前激活分支' : '载入工作室'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
