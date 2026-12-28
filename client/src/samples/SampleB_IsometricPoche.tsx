import { ArrowRight } from 'lucide-react';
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
  type SampleMaterial,
  type StudioTab,
} from './sampleData';
import { EmeraldPochePlan, GraphicAxonSection, MaterialTextureTile } from './SamplePlans';

/** Minimalist white 3D isometric sandbox prism faithful to Ref #06 */
function IsoSandboxPrism({
  mat,
  index,
  selected,
  onClick,
}: {
  mat: SampleMaterial;
  index: number;
  selected: boolean;
  onClick: () => void;
}) {
  const isVerified = mat.provenance.price !== 'pending';
  return (
    <button
      type="button"
      className={`sb-prism-card ${selected ? 'is-on' : ''}`}
      onClick={onClick}
    >
      <svg width="116" height="74" viewBox="0 0 116 74" aria-hidden="true">
        {/* Top isometric face */}
        <polygon
          points="58,6 108,29 58,52 8,29"
          fill={selected ? '#FFFFFF' : '#F4F4F2'}
          stroke={selected ? '#1B1B1B' : '#4E514D'}
          strokeWidth={selected ? 1.5 : 1}
        />
        {/* Left side face */}
        <polygon
          points="8,29 58,52 58,68 8,45"
          fill="#EAEAE7"
          stroke={selected ? '#1B1B1B' : '#4E514D'}
          strokeWidth={selected ? 1.5 : 1}
        />
        {/* Right side face */}
        <polygon
          points="58,52 108,29 108,45 58,68"
          fill="#DFDFDC"
          stroke={selected ? '#1B1B1B' : '#4E514D'}
          strokeWidth={selected ? 1.5 : 1}
        />
        {/* Material color bar inlaid subtly on top face */}
        <polygon points="58,19 82,30 58,41 34,30" fill={mat.swatchHex} stroke="#B8B8B3" strokeWidth="0.6" />
        {/* Tiny micro-LED dots like Ref #06 */}
        <circle cx="94" cy="29" r="2.2" fill={isVerified ? '#7CB342' : '#D45B35'} />
        <circle cx="80" cy="49" r="1.5" fill="#D45B35" opacity="0.85" />
        <circle cx="74" cy="52" r="1.5" fill="#D45B35" opacity="0.55" />
        <circle cx="68" cy="55" r="1.5" fill="#C4C4BF" />
        {/* Upright legible isometric label tag rendered cleanly horizontally to prevent stroke warp */}
      </svg>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, fontWeight: selected ? 600 : 500 }}>
        <span className="mono" style={{ fontSize: 10, color: selected ? '#F04608' : '#686764' }}>
          #{String(index + 1).padStart(2, '0')}
        </span>
        <span>{mat.name}</span>
      </div>
      <div className="mono" style={{ fontSize: 10, color: '#686764' }}>
        {mat.unitPrice != null ? `¥${mat.unitPrice}/m²` : '待补价'} · {mat.slipRating}
      </div>
    </button>
  );
}

export default function SampleB_IsometricPoche() {
  const [realm, setRealm] = useState<RealmMode>('studio');
  const [tab, setTab] = useState<StudioTab>('plan');
  const [activeZoneId, setActiveZoneId] = useState<string>('zn-01');
  const [scheme, setScheme] = useState<'baseline' | 'replacement'>('replacement');
  const [compareScope, setCompareScope] = useState<'micro' | 'macro'>('micro');
  const [presentation, setPresentation] = useState(false);
  const [versionId, setVersionId] = useState('v3');
  const [assignments, setAssignments] = useState<Record<string, string>>(
    () => ({ ...ARCHIVE_VERSIONS[2].assignments }),
  );
  const [activeTool, setActiveTool] = useState<'select' | 'vertex' | 'splice'>('select');
  const [aiQuery, setAiQuery] = useState('展厅主区浅灰低光微水泥平替，R10 防滑');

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

  return (
    <div className="sample-b">
      {/* Slim Gallery Header */}
      {!presentation && (
        <header className="sb-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600, letterSpacing: '0.06em' }}>AURORA · 材研</span>
            <div style={{ display: 'flex', border: '1px solid var(--sb-line)', borderRadius: 2, background: '#FFFFFF' }}>
              <button
                type="button"
                onClick={() => setRealm('studio')}
                style={{
                  padding: '3px 10px',
                  fontSize: 10.5,
                  fontWeight: 600,
                  background: realm === 'studio' ? 'var(--sb-ink)' : 'transparent',
                  color: realm === 'studio' ? '#FFFFFF' : 'var(--sb-muted)',
                }}
              >
                STUDIO
              </button>
              <button
                type="button"
                onClick={() => setRealm('archive')}
                style={{
                  padding: '3px 10px',
                  fontSize: 10.5,
                  fontWeight: 600,
                  background: realm === 'archive' ? 'var(--sb-emerald)' : 'transparent',
                  color: realm === 'archive' ? '#FFFFFF' : 'var(--sb-muted)',
                }}
              >
                ARCHIVE
              </button>
            </div>
          </div>

          <nav className="sb-tabs" aria-label="主模式切换">
            {realm === 'studio' ? (
              (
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
                  className={`sb-tab-btn ${tab === id ? 'is-on' : ''}`}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))
            ) : (
              <span className="sb-tab-btn is-on">ARCHIVE // 方案演化与版本画廊</span>
            )}
          </nav>

          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ textAlign: 'right' }}>
              <div className="mono" style={{ fontSize: 14, fontWeight: 600 }}>
                {formatMoney(currentTotals.knownTotal)}
              </div>
              <div className="mono" style={{ fontSize: 10, color: deltaTotal <= 0 ? 'var(--sb-emerald)' : 'var(--sb-vermilion)' }}>
                {deltaTotal === 0 ? 'BASELINE REF' : `较基准省 ${formatMoney(Math.abs(deltaTotal))}`}
              </div>
            </div>
            <button
              type="button"
              className="sb-circle-cta"
              title="进入对比汇报模式"
              aria-label="进入对比汇报模式"
              onClick={() => {
                setRealm('studio');
                setTab('compare');
                setPresentation((p) => !p);
              }}
            >
              <ArrowRight size={15} strokeWidth={2} />
            </button>
          </div>
        </header>
      )}

      {/* Main Content Stage */}
      {realm === 'studio' && tab === 'plan' && (
        <div className="sb-stage">
          {/* Left Stage: Emerald Wall Poché Floorplan */}
          <section className="sb-stage-pane">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ width: 8, height: 8, background: 'var(--sb-emerald)', display: 'inline-block' }} />
                <span className="mono" style={{ fontSize: 11, fontWeight: 600, letterSpacing: '0.06em' }}>
                  PLAN // FLOOR POCHÉ · 轴网平面
                </span>
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                {INITIAL_ZONES.map((z, idx) => (
                  <button
                    key={z.id}
                    type="button"
                    onClick={() => setActiveZoneId(z.id)}
                    style={{
                      padding: '2px 8px',
                      fontSize: 10.5,
                      borderRadius: 999,
                      border: '1px solid',
                      borderColor: activeZoneId === z.id ? 'var(--sb-emerald)' : 'var(--sb-line)',
                      background: activeZoneId === z.id ? 'var(--sb-emerald)' : '#FFFFFF',
                      color: activeZoneId === z.id ? '#FFFFFF' : 'var(--sb-muted)',
                    }}
                  >
                    {idx + 1} {z.name}
                  </button>
                ))}
              </div>
            </div>
            <div style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <EmeraldPochePlan zones={INITIAL_ZONES} activeZoneId={activeZoneId} onSelectZone={setActiveZoneId} />
            </div>
          </section>

          {/* Right Stage: Graphic Black/White Axonometric + Vermilion Plane */}
          <section className="sb-stage-pane">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <span className="mono" style={{ fontSize: 11, color: 'var(--sb-muted)', letterSpacing: '0.06em' }}>
                VOLUME // {activeZone.code} {activeZone.name} · {activeMetrics.netArea}m²
              </span>
              <div style={{ display: 'inline-flex', border: '1px solid var(--sb-line)', background: '#FFFFFF' }}>
                <button
                  type="button"
                  onClick={() => setScheme('baseline')}
                  style={{
                    padding: '2px 10px',
                    fontSize: 10.5,
                    background: scheme === 'baseline' ? 'var(--sb-ink)' : 'transparent',
                    color: scheme === 'baseline' ? '#FFFFFF' : 'var(--sb-muted)',
                  }}
                >
                  基准
                </button>
                <button
                  type="button"
                  onClick={() => setScheme('replacement')}
                  style={{
                    padding: '2px 10px',
                    fontSize: 10.5,
                    background: scheme === 'replacement' ? 'var(--sb-vermilion)' : 'transparent',
                    color: scheme === 'replacement' ? '#FFFFFF' : 'var(--sb-muted)',
                  }}
                >
                  替换推演
                </button>
              </div>
            </div>
            <div style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <GraphicAxonSection zones={INITIAL_ZONES} activeZoneId={activeZoneId} onSelectZone={setActiveZoneId} />
            </div>
          </section>
        </div>
      )}

      {realm === 'studio' && tab === 'compare' && (
        <div style={{ flex: 1, minHeight: 0, padding: '16px 24px', display: 'flex', flexDirection: 'column', gap: 14, background: '#F7F7F6' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button
                type="button"
                onClick={() => setCompareScope('micro')}
                style={{
                  padding: '5px 12px',
                  borderRadius: 999,
                  fontSize: 11.5,
                  fontWeight: 600,
                  background: compareScope === 'micro' ? 'var(--sb-ink)' : '#FFFFFF',
                  color: compareScope === 'micro' ? '#FFFFFF' : 'var(--sb-ink)',
                  border: '1px solid var(--sb-line)',
                }}
              >
                ◈ 单区对决 ({activeZone.name})
              </button>
              <button
                type="button"
                onClick={() => setCompareScope('macro')}
                style={{
                  padding: '5px 12px',
                  borderRadius: 999,
                  fontSize: 11.5,
                  fontWeight: 600,
                  background: compareScope === 'macro' ? 'var(--sb-ink)' : '#FFFFFF',
                  color: compareScope === 'macro' ? '#FFFFFF' : 'var(--sb-ink)',
                  border: '1px solid var(--sb-line)',
                }}
              >
                ❖ 全屋方案总对比
              </button>
            </div>
            <button
              type="button"
              onClick={() => setPresentation((p) => !p)}
              style={{
                padding: '5px 14px',
                borderRadius: 999,
                border: '1px solid var(--sb-ink)',
                background: presentation ? 'var(--sb-vermilion)' : '#FFFFFF',
                color: presentation ? '#FFFFFF' : 'var(--sb-ink)',
                fontSize: 11.5,
                fontWeight: 600,
              }}
            >
              {presentation ? '✕ 退出汇报态' : '⤢ 纯净甲方汇报态'}
            </button>
          </div>

          {compareScope === 'micro' ? (
            <div style={{ flex: 1, display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 14, minHeight: 0 }}>
              {SAMPLE_MATERIALS.map((m) => {
                const mc = calcZoneMetrics(activeZone, m.id);
                const on = currentMap[activeZone.id] === m.id;
                return (
                  <div
                    key={m.id}
                    style={{
                      background: '#FFFFFF',
                      border: on ? '2px solid var(--sb-emerald)' : '1px solid var(--sb-line)',
                      padding: 16,
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div style={{ display: 'grid', gap: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span className="mono" style={{ fontSize: 10.5, color: on ? 'var(--sb-emerald)' : 'var(--sb-muted)', fontWeight: 600 }}>
                          {m.aiTag}
                        </span>
                        <span style={{ width: 8, height: 8, borderRadius: '50%', background: on ? 'var(--sb-emerald)' : '#D4D4D2' }} />
                      </div>
                      <div style={{ fontSize: 15, fontWeight: 600 }}>{m.name}</div>
                      <MaterialTextureTile kind={m.swatchKind} size={62} style={{ border: '1px solid var(--sb-line)' }} />
                      <div className="mono" style={{ fontSize: 22, fontWeight: 600, color: on ? 'var(--sb-emerald)' : 'var(--sb-ink)' }}>
                        {formatMoney(mc.floorCost)}
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--sb-muted)' }}>
                        {mc.packs} 箱 · {mc.purchasedArea}m² · {m.slipRating} · {m.fireRating}
                      </div>
                      <p style={{ fontSize: 11.5, color: 'var(--sb-muted)', margin: 0 }}>{m.note}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => assignMaterial(activeZone.id, m.id)}
                      style={{
                        height: 32,
                        background: on ? 'var(--sb-emerald)' : 'var(--sb-ink)',
                        color: '#FFFFFF',
                        fontSize: 11.5,
                        fontWeight: 600,
                      }}
                    >
                      {on ? '● 当前已采用' : '应用至该区域'}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
              <div style={{ background: '#FFFFFF', border: '1px solid var(--sb-line)', padding: 20 }}>
                <div className="mono" style={{ fontSize: 11, color: 'var(--sb-muted)' }}>BASELINE // 基准全案</div>
                <div className="display-light" style={{ fontSize: 38, margin: '8px 0' }}>{formatMoney(baselineTotals.knownTotal)}</div>
                {baselineTotals.items.map((it) => (
                  <div key={it.zone.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 0', borderBottom: '1px solid #ECECE9', fontSize: 12 }}>
                    <span>{it.zone.name} · {it.material.name}</span>
                    <span className="mono">{formatMoney(it.totalCost)}</span>
                  </div>
                ))}
              </div>
              <div style={{ background: '#FFFFFF', border: '2px solid var(--sb-emerald)', padding: 20 }}>
                <div className="mono" style={{ fontSize: 11, color: 'var(--sb-emerald)', fontWeight: 600 }}>ACTIVE // 优化替代全案</div>
                <div className="display-light" style={{ fontSize: 38, color: 'var(--sb-emerald)', margin: '8px 0' }}>{formatMoney(currentTotals.knownTotal)}</div>
                {currentTotals.items.map((it) => (
                  <div key={it.zone.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 0', borderBottom: '1px solid #ECECE9', fontSize: 12 }}>
                    <span>{it.zone.name} · <strong>{it.material.name}</strong></span>
                    <span className="mono" style={{ fontWeight: 600 }}>{formatMoney(it.totalCost)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {realm === 'studio' && tab === 'discover' && (
        <div style={{ flex: 1, padding: '18px 24px', background: '#F7F7F6', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <input
              value={aiQuery}
              onChange={(e) => setAiQuery(e.target.value)}
              style={{ flex: 1, height: 36, padding: '0 12px', border: '1px solid var(--sb-ink)', background: '#FFFFFF', fontSize: 12.5 }}
            />
            <button type="button" style={{ height: 36, padding: '0 16px', background: 'var(--sb-emerald)', color: '#FFFFFF', fontSize: 12, fontWeight: 600 }}>
              AI 寻材入池
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            {SAMPLE_MATERIALS.map((m) => (
              <div key={m.id} style={{ background: '#FFFFFF', border: '1px solid var(--sb-line)', padding: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  <MaterialTextureTile kind={m.swatchKind} size={50} style={{ border: '1px solid var(--sb-line)' }} />
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>{m.name}</div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--sb-muted)' }}>{m.spec} · {provenanceText(m.provenance.slip)}</div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => assignMaterial(activeZone.id, m.id)}
                  style={{ padding: '6px 12px', border: '1px solid var(--sb-ink)', fontSize: 11, fontWeight: 600 }}
                >
                  应用到 {activeZone.name}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {realm === 'studio' && tab === 'schedule' && (
        <div style={{ flex: 1, padding: '20px 24px', background: '#F7F7F6', overflowY: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, background: '#FFFFFF', border: '1px solid var(--sb-line)' }}>
            <thead>
              <tr style={{ borderBottom: '2px solid var(--sb-ink)', textAlign: 'left' }} className="mono">
                <th style={{ padding: '10px 12px' }}>房间</th>
                <th>材料规格</th>
                <th>净面积</th>
                <th>箱数 (整箱向上)</th>
                <th>节点收口</th>
                <th style={{ textAlign: 'right', paddingRight: 12 }}>总金额</th>
              </tr>
            </thead>
            <tbody>
              {currentTotals.items.map((it) => (
                <tr key={it.zone.id} style={{ borderBottom: '1px solid #EAEAE7' }}>
                  <td style={{ padding: '10px 12px', fontWeight: 600 }}>{it.zone.name}</td>
                  <td>{it.material.name} ({it.material.spec})</td>
                  <td className="mono">{it.netArea}m²</td>
                  <td className="mono">{it.packs} 箱</td>
                  <td className="mono">{it.zone.detailName} · {it.detailPacks}根</td>
                  <td className="mono" style={{ textAlign: 'right', paddingRight: 12, fontWeight: 600 }}>{formatMoney(it.totalCost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {realm === 'archive' && (
        <div style={{ flex: 1, padding: '20px 24px', background: '#F7F7F6', display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 16 }}>
          {ARCHIVE_VERSIONS.map((v) => {
            const vt = calcPlanTotals(INITIAL_ZONES, v.assignments);
            const on = versionId === v.id;
            return (
              <div key={v.id} style={{ background: '#FFFFFF', border: on ? '2px solid var(--sb-emerald)' : '1px solid var(--sb-line)', padding: 18, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                <div>
                  <div className="mono" style={{ fontSize: 10.5, color: 'var(--sb-muted)' }}>{v.revCode} · {v.date}</div>
                  <div style={{ fontSize: 16, fontWeight: 600, marginTop: 4 }}>{v.tag} {v.label}</div>
                  <div className="display-light" style={{ fontSize: 32, color: on ? 'var(--sb-emerald)' : 'var(--sb-ink)', margin: '10px 0' }}>{formatMoney(vt.knownTotal)}</div>
                  <p style={{ fontSize: 12, color: 'var(--sb-muted)' }}>{v.summary}</p>
                </div>
                <button
                  type="button"
                  onClick={() => { setVersionId(v.id); setAssignments({ ...v.assignments }); setRealm('studio'); setTab('plan'); }}
                  style={{ height: 32, background: on ? 'var(--sb-emerald)' : 'var(--sb-ink)', color: '#FFFFFF', fontSize: 12, fontWeight: 600 }}
                >
                  {on ? '● 当前工作版本' : '载入空间画布'}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Bottom Isometric Grid Deck (Minimalist Sandbox Prisms from Ref #06) */}
      <footer className="sb-bottom-deck">
        <div className="sb-sandbox-grid">
          {SAMPLE_MATERIALS.map((mat, i) => (
            <IsoSandboxPrism
              key={mat.id}
              mat={mat}
              index={i}
              selected={activeMetrics.material.id === mat.id}
              onClick={() => assignMaterial(activeZone.id, mat.id)}
            />
          ))}
        </div>

        <div
          style={{
            background: 'rgba(255, 255, 255, 0.92)',
            border: '1px solid var(--sb-line)',
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 14,
            '--la-draw-accent': '#1B7D50',
            '--la-draw-accent-deep': '#135938',
          } as React.CSSProperties}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <DetailDiagram svgKey={activeZone.svgKey} compact />
            <div>
              <div className="mono" style={{ fontSize: 10.5, color: 'var(--sb-muted)' }}>
                {activeZone.code} · {activeMetrics.packs} 箱 ({activeMetrics.purchasedArea}m²) · {activeZone.detailCode} {activeZone.perimeterM}m
              </div>
              <div style={{ fontSize: 13, fontWeight: 600, marginTop: 2 }}>
                单区合计：{formatMoney(activeMetrics.totalCost)}
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                {(['select', 'vertex', 'splice'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setActiveTool(k)}
                    style={{
                      padding: '2px 9px',
                      borderRadius: 999,
                      border: '1px solid',
                      borderColor: activeTool === k ? 'var(--sb-ink)' : 'var(--sb-line)',
                      background: activeTool === k ? 'var(--sb-ink)' : 'transparent',
                      color: activeTool === k ? '#FFFFFF' : 'var(--sb-muted)',
                      fontSize: 10.5,
                    }}
                  >
                    {k === 'select' ? '选择' : k === 'vertex' ? '顶点' : '双拼'}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <span className="mono" style={{ fontSize: 10.5, color: 'var(--sb-emerald)', fontWeight: 600 }}>
            ● {provenanceText(activeMetrics.material.provenance.slip)}
          </span>
        </div>
      </footer>
    </div>
  );
}
