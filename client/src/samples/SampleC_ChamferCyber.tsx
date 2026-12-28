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
import { CyberIsometricWireframe, MaterialTextureTile } from './SamplePlans';

export default function SampleC_ChamferCyber() {
  const [realm, setRealm] = useState<RealmMode>('studio');
  const [tab, setTab] = useState<StudioTab>('plan');
  const [activeZoneId, setActiveZoneId] = useState<string>('zn-01');
  const [scheme, setScheme] = useState<'baseline' | 'replacement'>('replacement');
  const [viewMode, setViewMode] = useState<'iso' | '2d'>('iso');
  const [versionId, setVersionId] = useState('v3');
  const [compareScope, setCompareScope] = useState<'micro' | 'macro'>('micro');
  const [presentation, setPresentation] = useState(false);
  const [assignments, setAssignments] = useState<Record<string, string>>(
    () => ({ ...ARCHIVE_VERSIONS[2].assignments }),
  );
  const [activeTool, setActiveTool] = useState<'select' | 'vertex' | 'dim' | 'splice'>('select');
  const [aiQuery, setAiQuery] = useState('展厅防滑 R10 微水泥大板，控制总价较基准省 20%');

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

  const arcNodes = [
    { id: 'v1', y: 26, x: 26, tag: 'v1.0', sub: '基准' },
    { id: 'v2', y: 68, x: 40, tag: 'v2.0', sub: '降本' },
    { id: 'v3', y: 110, x: 26, tag: 'v3.2', sub: '深化' },
  ];

  return (
    <div className="sample-c">
      {/* Sculpted Chamfered Cyber-Header w/ Protruding Kinetic Blue Track (Ref #10 + #02) */}
      {!presentation && (
        <header className="sc-header sc-chamfer-sm">
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <span className="mono" style={{ fontSize: 13, fontWeight: 700, letterSpacing: '0.06em' }}>
              AURORA // 材研
            </span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                type="button"
                className="mono"
                onClick={() => setRealm('studio')}
                style={{
                  padding: '2px 8px',
                  fontSize: 10.5,
                  border: '1px solid',
                  borderColor: realm === 'studio' ? 'var(--sc-ink)' : 'var(--sc-line)',
                  background: realm === 'studio' ? 'var(--sc-ink)' : 'transparent',
                  color: realm === 'studio' ? '#FFFFFF' : 'var(--sc-muted)',
                }}
              >
                [STUDIO]
              </button>
              <button
                type="button"
                className="mono"
                onClick={() => setRealm('archive')}
                style={{
                  padding: '2px 8px',
                  fontSize: 10.5,
                  border: '1px solid',
                  borderColor: realm === 'archive' ? 'var(--sc-blue)' : 'var(--sc-line)',
                  background: realm === 'archive' ? 'var(--sc-blue)' : 'transparent',
                  color: realm === 'archive' ? '#FFFFFF' : 'var(--sc-muted)',
                }}
              >
                [ARCHIVE]
              </button>
            </div>
          </div>

          {/* Center Kinetic Track + Protruding Electric Blue Pill */}
          <nav className="sc-kinetic-track" aria-label="主模式切换">
            {realm === 'studio' ? (
              (
                [
                  ['plan', '01 空间画布'],
                  ['compare', '02 比选'],
                  ['discover', '03 寻材'],
                  ['schedule', '04 清单'],
                ] as const
              ).map(([id, lbl]) => (
                <button
                  key={id}
                  type="button"
                  className={`sc-kinetic-btn ${tab === id ? 'is-on' : ''}`}
                  onClick={() => setTab(id)}
                >
                  {lbl}
                </button>
              ))
            ) : (
              <span className="sc-kinetic-btn is-on" style={{ display: 'inline-flex', alignItems: 'center' }}>
                ARCHIVE // 多方案分支节点库
              </span>
            )}
          </nav>

          <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 10.5, color: 'var(--sc-muted)' }}>
            <span>SYN // 60FPS · {versionId.toUpperCase()}</span>
            <span style={{ color: 'var(--sc-blue)' }}>⊕</span>
          </div>
        </header>
      )}

      {/* Main Asymmetric 3-Column Cyber Layout */}
      <div className="sc-body-grid">
        {/* LEFT KINETIC RAIL: Curved Arc Timeline + Indexed Zones */}
        <aside className="sc-left-rail sc-chamfer-sm">
          <div>
            <div className="mono" style={{ fontSize: 10, color: 'var(--sc-muted)', letterSpacing: '0.08em', marginBottom: 4 }}>
              ARC_TIMELINE // 演化弧轨
            </div>
            <div style={{ position: 'relative', height: 136 }}>
              <svg viewBox="0 0 184 136" style={{ width: '100%', height: '100%', overflow: 'visible' }}>
                {/* Smooth Ref #02 curved arc */}
                <path d="M 16 10 Q 56 68 16 126" fill="none" stroke="#BCC3CE" strokeWidth="1.2" />
                {arcNodes.map((n) => {
                  const on = versionId === n.id;
                  return (
                    <g key={n.id} onClick={() => applyVersion(n.id)} style={{ cursor: 'pointer' }}>
                      {on && <circle cx={n.x} cy={n.y} r="9" fill="#0C6CF0" fillOpacity="0.16" />}
                      <circle
                        cx={n.x}
                        cy={n.y}
                        r={on ? 5 : 3.5}
                        fill={on ? '#0C6CF0' : '#FFFFFF'}
                        stroke={on ? '#0C6CF0' : '#737A86'}
                        strokeWidth="1.5"
                      />
                      <text
                        x={n.x + 14}
                        y={n.y + 3.5}
                        fill={on ? '#0C6CF0' : '#4B525E'}
                        fontSize={on ? '12' : '11'}
                        fontFamily="JBM, monospace"
                        fontWeight={on ? '700' : '500'}
                      >
                        {n.tag} · {n.sub}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="mono" style={{ fontSize: 10, color: 'var(--sc-muted)', letterSpacing: '0.08em', borderTop: '1px solid var(--sc-line)', paddingTop: 10 }}>
              ZONES // 空间索引
            </div>
            {INITIAL_ZONES.map((z) => {
              const on = z.id === activeZoneId;
              return (
                <button
                  key={z.id}
                  type="button"
                  onClick={() => setActiveZoneId(z.id)}
                  style={{
                    padding: '7px 9px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    fontSize: 11.5,
                    background: on ? '#FFFFFF' : 'transparent',
                    border: '1px solid',
                    borderColor: on ? 'var(--sc-blue)' : 'var(--sc-line)',
                    fontWeight: on ? 600 : 400,
                  }}
                >
                  <span>{z.code} {z.name}</span>
                  <span className="mono" style={{ fontSize: 10.5, color: on ? 'var(--sc-blue)' : 'var(--sc-muted)' }}>
                    {z.areaM2}m²
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        {/* CENTER CYBER-MESH STAGE */}
        <main className="sc-center-stage sc-chamfer-lg">
          {realm === 'studio' && tab === 'plan' && (
            <>
              <div style={{ height: 38, padding: '0 16px', borderBottom: '1px solid var(--sc-line)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ width: 8, height: 8, background: 'var(--sc-mint)', display: 'inline-block' }} />
                  <span className="mono" style={{ fontWeight: 600 }}>MESH // {activeZone.code} · {activeZone.name}</span>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <div style={{ display: 'inline-flex', border: '1px solid var(--sc-line)', background: '#FFFFFF' }}>
                    <button
                      type="button"
                      onClick={() => setScheme('baseline')}
                      style={{ padding: '2px 8px', fontSize: 10.5, background: scheme === 'baseline' ? 'var(--sc-ink)' : 'transparent', color: scheme === 'baseline' ? '#FFFFFF' : 'var(--sc-muted)' }}
                    >
                      基准
                    </button>
                    <button
                      type="button"
                      onClick={() => setScheme('replacement')}
                      style={{ padding: '2px 8px', fontSize: 10.5, background: scheme === 'replacement' ? 'var(--sc-blue)' : 'transparent', color: scheme === 'replacement' ? '#FFFFFF' : 'var(--sc-muted)' }}
                    >
                      替换
                    </button>
                  </div>
                  <div style={{ display: 'inline-flex', border: '1px solid var(--sc-line)', background: '#FFFFFF' }}>
                    <button
                      type="button"
                      onClick={() => setViewMode('iso')}
                      style={{ padding: '2px 8px', fontSize: 10.5, background: viewMode === 'iso' ? 'var(--sc-ink)' : 'transparent', color: viewMode === 'iso' ? '#FFFFFF' : 'var(--sc-muted)' }}
                    >
                      ISO 轴测
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('2d')}
                      style={{ padding: '2px 8px', fontSize: 10.5, background: viewMode === '2d' ? 'var(--sc-ink)' : 'transparent', color: viewMode === '2d' ? '#FFFFFF' : 'var(--sc-muted)' }}
                    >
                      2D 平面
                    </button>
                  </div>
                </div>
              </div>

              <div style={{ flex: 1, minHeight: 0, padding: '10px 18px 46px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <CyberIsometricWireframe
                  zones={INITIAL_ZONES}
                  activeZoneId={activeZoneId}
                  onSelectZone={setActiveZoneId}
                  viewMode={viewMode}
                />
              </div>

              <div
                className="sc-chamfer-sm"
                style={{
                  position: 'absolute',
                  bottom: 12,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  background: '#E1E4E8',
                  border: '1px solid #9DA5B2',
                  padding: '4px 16px',
                  display: 'flex',
                  gap: 14,
                  fontSize: 11,
                }}
              >
                {(
                  [
                    ['select', '选择'],
                    ['vertex', '顶点'],
                    ['dim', `边长 ${activeZone.widthM}m`],
                    ['splice', '双拼'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setActiveTool(k)}
                    style={{
                      fontWeight: activeTool === k ? 700 : 500,
                      color: activeTool === k ? 'var(--sc-blue)' : 'var(--sc-ink)',
                    }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </>
          )}

          {realm === 'studio' && tab === 'compare' && (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: 14, gap: 12, minHeight: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    onClick={() => setCompareScope('micro')}
                    style={{ padding: '4px 10px', border: '1px solid var(--sc-line)', background: compareScope === 'micro' ? 'var(--sc-blue)' : '#FFFFFF', color: compareScope === 'micro' ? '#FFFFFF' : 'var(--sc-ink)', fontSize: 11, fontWeight: 600 }}
                  >
                    ◈ 单区材料对决
                  </button>
                  <button
                    type="button"
                    onClick={() => setCompareScope('macro')}
                    style={{ padding: '4px 10px', border: '1px solid var(--sc-line)', background: compareScope === 'macro' ? 'var(--sc-blue)' : '#FFFFFF', color: compareScope === 'macro' ? '#FFFFFF' : 'var(--sc-ink)', fontSize: 11, fontWeight: 600 }}
                  >
                    ❖ 全屋总方案对比
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setPresentation((p) => !p)}
                  style={{ padding: '4px 10px', border: '1px solid var(--sc-ink)', background: presentation ? 'var(--sc-obsidian)' : '#FFFFFF', color: presentation ? 'var(--sc-mint)' : 'var(--sc-ink)', fontSize: 11, fontWeight: 600 }}
                >
                  {presentation ? '✕ 退出汇报' : '⤢ 纯净汇报'}
                </button>
              </div>
              <div style={{ flex: 1, display: 'grid', gridTemplateColumns: compareScope === 'micro' ? 'repeat(2, 1fr)' : '1fr 1fr', gap: 10, overflowY: 'auto' }}>
                {compareScope === 'micro'
                  ? SAMPLE_MATERIALS.map((m) => {
                      const mc = calcZoneMetrics(activeZone, m.id);
                      const on = currentMap[activeZone.id] === m.id;
                      return (
                        <div key={m.id} className="sc-chamfer-sm" style={{ background: '#FFFFFF', border: on ? '1.5px solid var(--sc-blue)' : '1px solid var(--sc-line)', padding: 12, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <div>
                              <div style={{ fontWeight: 600, fontSize: 13 }}>{m.name}</div>
                              <div className="mono" style={{ fontSize: 10.5, color: 'var(--sc-muted)' }}>{m.spec} · {m.slipRating}</div>
                            </div>
                            <MaterialTextureTile kind={m.swatchKind} size={40} style={{ border: '1px solid var(--sc-line)' }} />
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
                            <span className="mono" style={{ fontSize: 17, fontWeight: 700, color: on ? 'var(--sc-blue)' : 'var(--sc-ink)' }}>
                              {formatMoney(mc.floorCost)} ({mc.packs}箱)
                            </span>
                            <button
                              type="button"
                              onClick={() => assignMaterial(activeZone.id, m.id)}
                              style={{ padding: '4px 10px', background: on ? 'var(--sc-blue)' : 'var(--sc-tray)', color: on ? '#FFFFFF' : 'var(--sc-ink)', fontSize: 11, fontWeight: 600 }}
                            >
                              {on ? '已采用' : '采用'}
                            </button>
                          </div>
                        </div>
                      );
                    })
                  : [
                      { title: '基准全案 (v1.0)', tot: baselineTotals, col: 'var(--sc-ink)' },
                      { title: '当前推演全案', tot: currentTotals, col: 'var(--sc-blue)' },
                    ].map((b, i) => (
                      <div key={i} style={{ background: '#FFFFFF', border: i === 1 ? '1.5px solid var(--sc-blue)' : '1px solid var(--sc-line)', padding: 14 }}>
                        <div className="mono" style={{ fontSize: 11, color: b.col, fontWeight: 600 }}>{b.title}</div>
                        <div className="display-light" style={{ fontSize: 32, color: b.col, margin: '8px 0' }}>{formatMoney(b.tot.knownTotal)}</div>
                        {b.tot.items.map((it) => (
                          <div key={it.zone.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 0', borderBottom: '1px solid #ECEEF2', fontSize: 11.5 }}>
                            <span>{it.zone.code} {it.material.name}</span>
                            <span className="mono">{formatMoney(it.totalCost)}</span>
                          </div>
                        ))}
                      </div>
                    ))}
              </div>
            </div>
          )}

          {realm === 'studio' && tab === 'discover' && (
            <div style={{ flex: 1, padding: 14, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
              <div style={{ display: 'flex', gap: 8 }}>
                <input value={aiQuery} onChange={(e) => setAiQuery(e.target.value)} style={{ flex: 1, height: 34, padding: '0 10px', border: '1px solid var(--sc-line)', background: '#FFFFFF', fontSize: 12 }} />
                <button type="button" style={{ padding: '0 14px', background: 'var(--sc-blue)', color: '#FFFFFF', fontSize: 11.5, fontWeight: 600 }}>AI 检索</button>
              </div>
              {SAMPLE_MATERIALS.map((m) => (
                <div key={m.id} style={{ background: '#FFFFFF', border: '1px solid var(--sc-line)', padding: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                    <MaterialTextureTile kind={m.swatchKind} size={42} />
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{m.name}</div>
                      <div className="mono" style={{ fontSize: 10.5, color: 'var(--sc-muted)' }}>{m.provenance.sourceLabel}</div>
                    </div>
                  </div>
                  <button type="button" onClick={() => assignMaterial(activeZone.id, m.id)} style={{ padding: '5px 10px', border: '1px solid var(--sc-blue)', color: 'var(--sc-blue)', fontSize: 11, fontWeight: 600 }}>
                    应用
                  </button>
                </div>
              ))}
            </div>
          )}

          {realm === 'studio' && tab === 'schedule' && (
            <div style={{ flex: 1, padding: 16, overflowY: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
                <thead>
                  <tr style={{ borderBottom: '1.5px solid var(--sc-ink)', textAlign: 'left' }} className="mono">
                    <th style={{ padding: '7px 4px' }}>ZONE</th>
                    <th>MATERIAL</th>
                    <th>NET</th>
                    <th>PACKS</th>
                    <th style={{ textAlign: 'right' }}>TOTAL</th>
                  </tr>
                </thead>
                <tbody>
                  {currentTotals.items.map((it) => (
                    <tr key={it.zone.id} style={{ borderBottom: '1px solid var(--sc-line)' }}>
                      <td style={{ padding: '8px 4px', fontWeight: 600 }}>{it.zone.code} {it.zone.name}</td>
                      <td>{it.material.name}</td>
                      <td className="mono">{it.netArea}m²</td>
                      <td className="mono">{it.packs} 箱</td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 600 }}>{formatMoney(it.totalCost)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {realm === 'archive' && (
            <div style={{ flex: 1, padding: 14, display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
              {ARCHIVE_VERSIONS.map((v) => {
                const vt = calcPlanTotals(INITIAL_ZONES, v.assignments);
                const on = versionId === v.id;
                return (
                  <div key={v.id} className="sc-chamfer-sm" style={{ background: '#FFFFFF', border: on ? '1.5px solid var(--sc-blue)' : '1px solid var(--sc-line)', padding: 14, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                    <div>
                      <div className="mono" style={{ fontSize: 10, color: 'var(--sc-muted)' }}>{v.revCode} · SHA {v.sha}</div>
                      <div style={{ fontSize: 14, fontWeight: 600, marginTop: 4 }}>{v.tag} {v.label}</div>
                      <div className="display-light" style={{ fontSize: 28, color: on ? 'var(--sc-blue)' : 'var(--sc-ink)', margin: '8px 0' }}>{formatMoney(vt.knownTotal)}</div>
                      <p style={{ fontSize: 11, color: 'var(--sc-muted)' }}>{v.summary}</p>
                    </div>
                    <button type="button" onClick={() => { applyVersion(v.id); setRealm('studio'); setTab('plan'); }} style={{ height: 30, background: on ? 'var(--sc-blue)' : 'var(--sc-ink)', color: '#FFFFFF', fontSize: 11, fontWeight: 600 }}>
                      {on ? '● 当前已载入' : '载入方案'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </main>

        {/* RIGHT ASYMMETRIC COLUMN: Single Deep Obsidian Core + Light Spec Tray */}
        <aside className="sc-right-col">
          {/* Upper 45° Chamfered Obsidian Focal Bay (Glowing Mint-Cyan Vector Data) */}
          <div className="sc-obsidian-core sc-chamfer-lg">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="mono" style={{ fontSize: 10, color: '#00DDA8', letterSpacing: '0.08em' }}>
                CORE // {activeMetrics.material.code}
              </span>
              <span className="mono" style={{ fontSize: 10, color: '#6E7A88' }}>0.35 0.17 0.88</span>
            </div>

            {/* Isometric Mint-Cyan Wireframe Assembly SVG (Ref #01 inspired) */}
            <div style={{ display: 'flex', justifyContent: 'center', margin: '2px 0' }}>
              <svg width="168" height="106" viewBox="0 0 168 106" aria-hidden="true">
                <path d="M 8 16 V 8 H 16 M 152 8 H 160 V 16 M 8 90 V 98 H 16 M 152 98 H 160 V 90" fill="none" stroke="#283542" strokeWidth="1" />
                <g transform="translate(84, 52)">
                  <polygon points="-58,0 0,-30 58,0 0,30" fill="rgba(0,221,168,0.12)" stroke="#00DDA8" strokeWidth="1.25" />
                  <polygon points="-58,-15 0,-45 58,-15 0,15" fill="rgba(12,108,240,0.16)" stroke="#00DDA8" strokeWidth="1.25" />
                  <polygon points="-58,15 0,-15 58,15 0,45" fill="none" stroke="#00DDA8" strokeWidth="0.9" strokeDasharray="3 2" />
                  <line x1="-58" y1="-15" x2="-58" y2="15" stroke="#00DDA8" strokeWidth="1.05" />
                  <line x1="58" y1="-15" x2="58" y2="15" stroke="#00DDA8" strokeWidth="1.05" />
                  <line x1="0" y1="15" x2="0" y2="45" stroke="#00DDA8" strokeWidth="1.05" />
                </g>
              </svg>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <span className="mono" style={{ fontSize: 10, color: '#6E7A88' }}>[SINGULARITY] RESPONSE</span>
                <span className="mono" style={{ fontSize: 10, color: '#00DDA8' }}>60FPS</span>
              </div>
              <div className="display-light" style={{ fontSize: 38, lineHeight: 1.05, color: '#FFFFFF', marginTop: 4 }}>
                {formatMoney(currentTotals.knownTotal)}
              </div>
              <div className="mono" style={{ fontSize: 12, color: '#00DDA8', marginTop: 5, fontWeight: 600 }}>
                {deltaTotal <= 0 ? `较基准省 ${formatMoney(Math.abs(deltaTotal))}` : `较基准增 ${formatMoney(deltaTotal)}`}
              </div>
            </div>

            <div style={{ borderTop: '1px solid #1E252D', paddingTop: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div className="sc-cad-wrap">
                <DetailDiagram svgKey={activeZone.svgKey} />
              </div>
              <div className="mono" style={{ textAlign: 'right', fontSize: 10.5, color: '#8FA3AE', lineHeight: 1.5 }}>
                <div style={{ color: '#00DDA8', fontWeight: 600 }}>{activeZone.detailCode}</div>
                <div>{activeZone.perimeterM} m · {activeMetrics.detailPacks} 根</div>
                <div>{formatMoney(activeMetrics.detailCost)}</div>
              </div>
            </div>
          </div>

          {/* Lower Light Technical Grey Spec Tray */}
          <div className="sc-light-spec-tray sc-chamfer-sm">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="mono" style={{ fontSize: 10.5, fontWeight: 600 }}>{activeMetrics.material.name}</span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--sc-blue)' }}>
                {activeMetrics.packs}箱 · {activeMetrics.material.slipRating}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
              {SAMPLE_MATERIALS.map((m) => {
                const on = activeMetrics.material.id === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => assignMaterial(activeZone.id, m.id)}
                    style={{
                      padding: 2,
                      border: on ? '2px solid var(--sc-blue)' : '1px solid var(--sc-line)',
                      background: '#FFFFFF',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                    }}
                  >
                    <MaterialTextureTile kind={m.swatchKind} size={46} />
                  </button>
                );
              })}
            </div>
            <div className="mono" style={{ fontSize: 10, color: 'var(--sc-muted)', display: 'flex', justifyContent: 'space-between' }}>
              <span>{activeMetrics.material.spec}</span>
              <span>{provenanceText(activeMetrics.material.provenance.slip)}</span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
