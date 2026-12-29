import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Activity, ExternalLink, Search, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { PRICE_TIER_LABEL } from '@/detailLibrary';
import { SPATIAL_STATUS, SURFACE_NAMES, type SpatialRow } from '@/spatialCost';
import { fmtMoney } from '../fmt';
import type { AuroraEngine } from '../useAuroraEngine';
import { searchEvidence } from '../ragClient';
import { trackFunnelEvent } from '../telemetry';
import {
  getInspectabilitySnapshot,
  subscribeInspectability,
} from '../inspectabilityStore';
import './inspectability.css';

type TabId = 'gates' | 'formulas' | 'citations' | 'telemetry';

const BLOCK_REASON_EXPLANATIONS: Record<string, string> = {
  HAS_UNPRICED_ITEMS: '存在待询价项（unitPrice = null），禁止按 ¥0 替代，强制阻断正式总账。',
  HAS_RANGE_ONLY_ITEMS: '存在仅参考区间项（range_only），禁止取均值混充确定采购价，强制阻断正式总账。',
  HAS_PUBLIC_REFERENCE_PRICES: '包含公开批发/挂牌/信息价（public），非项目合同实价，不得计入正式采购总账。',
  HAS_TRIAL_PRICES: '包含手动录入试算价（trial），须核验正式报价单后才可解锁正式总账。',
  HAS_PACK_PENDING: '存在未确认箱规或净量估算项（pack_pending），禁止伪造整箱数量。',
  HAS_QUANTITY_PENDING: '存在未确认图纸面积的分区（quantity_pending），暂停总账汇总。',
  HAS_INCOMPLETE_BOUNDARY: '费用口径（含税/含运）未补齐（boundary_pending），暂停正式汇总。',
};

const QUICK_PROBES = [
  'Marazzi R284 正式报价',
  '东鹏 R10 防滑 600x1200',
  '威洋 爵士白 参考区间',
  '后厨 R12 防滑地砖',
];

function formatFormulaLine(row: SpatialRow): string {
  const net = row.netQuantity != null ? `${row.netQuantity}${row.quantityUnit}` : '待核净量';
  const req = row.requiredQuantity != null ? `${row.requiredQuantity}${row.quantityUnit}` : '—';
  const packPart = row.packCount != null && row.packSize != null
    ? `ceil(${req} / ${row.packSize}) = ${row.packCount}${row.packUnit || '箱'} (${row.purchaseQuantity ?? '—'}${row.quantityUnit})`
    : `采购量 ${row.purchaseQuantity ?? '待核包装'}`;
  let pricePart = '单价待询价 (null) → amount = null';
  if (row.status === 'range_only' && row.rangeAmountLow != null && row.rangeAmountHigh != null) {
    pricePart = `参考区间 → ¥${row.rangeAmountLow}–¥${row.rangeAmountHigh}（amount = null）`;
  } else if (row.unitPrice != null && row.amount != null) {
    pricePart = `× ¥${row.unitPrice}/${row.priceUnit} = ¥${row.amount}`;
  } else if (row.unitPrice != null) {
    pricePart = `× ¥${row.unitPrice}/${row.priceUnit} → ${SPATIAL_STATUS[row.status]} (amount = null)`;
  }
  return `净量 ${net} → 含损耗 ${req} → ${packPart} → ${pricePart}`;
}

export function InspectabilityDrawer({
  open,
  onClose,
  engine,
}: {
  open: boolean;
  onClose: () => void;
  engine: AuroraEngine;
}) {
  const snap = useSyncExternalStore(subscribeInspectability, getInspectabilitySnapshot);
  const [tab, setTab] = useState<TabId>('gates');
  const [probeQuery, setProbeQuery] = useState('');
  const [probing, setProbing] = useState(false);
  const probeInFlight = useRef(false);
  const [probeError, setProbeError] = useState('');

  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const panel = dialog.current;
    if (!open || !panel) return;
    panel.showModal();
    return () => panel.close();
  }, [open]);

  if (!open) return null;

  const spatial = engine.spatial;
  const blockedReasons = spatial.formalBlockedReasons ?? [];
  const poolCards = engine.pool ?? [];
  const citedCards = poolCards.filter(c => c.pdfEvidence?.fieldCitations || (c.sources && c.sources.length > 0));
  const currentRegion = engine.regionOptions.find(r => r.id === engine.regionId);

  async function runProbe(q: string) {
    const clean = q.trim();
    if (!clean || probeInFlight.current) return;
    probeInFlight.current = true;
    setProbeQuery(clean);
    setProbing(true);
    setProbeError('');
    try {
      const res = await searchEvidence(engine.workspace, clean, engine.saved?.study.id);
      trackFunnelEvent('comparison_completed', {
        mode: snap.mode === 'guest' ? 'guest_static' : 'local_api',
        surface: engine.rightTab === 'prov' ? 'floor' : engine.rightTab,
        pickCount: res.candidates?.length ?? 0,
        channel: 'rag_probe',
        abstained: Boolean(res.abstained),
        abstentionReason: res.abstentionReason ?? null,
      });
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : '证据检索失败');
    } finally {
      probeInFlight.current = false;
      setProbing(false);
    }
  }

  return (
      <dialog
        ref={dialog}
        onCancel={ev => { ev.preventDefault(); onClose(); }}
        onClick={ev => {
          if (ev.target === ev.currentTarget && ev.clientX < ev.currentTarget.getBoundingClientRect().left) onClose();
        }}
        className="dt-inspect-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Inspectability 系统可观测与证据追踪抽屉"
      >
        <header className="dt-ins-head">
          <div className="dt-ins-title">
            <strong>
              <Activity size={15} aria-hidden="true" />
              <span>INSPECTABILITY · 可观测追踪台</span>
              <span className={`dt-ins-mode-pill ${snap.mode === 'guest' ? 'is-guest' : 'is-live'}`}>
                {snap.mode === 'guest' ? 'STATIC GUEST' : 'FASTAPI LIVE'}
              </span>
            </strong>
            <small>
              {engine.studyName || 'MATERIA Study'} · v{engine.saved?.study.revision ?? '—'} ·{' '}
              {snap.mode === 'guest'
                ? `${snap.realSkuCount} 条 Phase 1 实材预载 · 浏览器 DecimalValue 内核`
                : '本机 FastAPI Python Decimal + TS 同构校验'}
            </small>
          </div>
          <button type="button" className="dt-ins-close" aria-label="关闭可观测抽屉" onClick={onClose}>
            <X size={15} />
          </button>
        </header>

        <nav className="dt-ins-tabs" role="tablist" aria-label="可观测维度">
          {(
            [
              ['gates', '规则与阈值'],
              ['formulas', `算式 (${spatial.rows.length})`],
              ['citations', '原文与 RAG'],
              ['telemetry', '耗时与成本'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`dt-ins-tab ${tab === id ? 'is-on' : ''}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="dt-ins-body">
          {tab === 'gates' && (
            <>
              <section className="dt-ins-card">
                <h4>运行态与口径阈值 (Runtime & Thresholds)</h4>
                {snap.mode === 'guest' && snap.guestReason && (
                  <div className="dt-ins-gate-item">
                    <code>GUEST_MODE</code>
                    {snap.guestReason}
                  </div>
                )}
                <dl className="dt-ins-kv">
                  <div>
                    <dt>算量内核</dt>
                    <dd>{snap.mode === 'guest' ? 'TS DecimalValue (静态零后端)' : 'Python Decimal ↔ TS DecimalValue'}</dd>
                  </div>
                  <div>
                    <dt>当前地区 / 口径</dt>
                    <dd>{currentRegion?.label ?? '全国基准'} ×{engine.regionFactor} · {engine.costLens === 'material_only' ? '纯主材' : '含辅工参考'}</dd>
                  </div>
                  <div>
                    <dt>已知采购小计</dt>
                    <dd>{fmtMoney(spatial.knownSubtotal)}</dd>
                  </div>
                  <div>
                    <dt>正式采购总账 (formalTotal)</dt>
                    <dd>{spatial.formalTotal != null ? fmtMoney(spatial.formalTotal) : '已阻断 (null)'}</dd>
                  </div>
                  <div>
                    <dt>锚点推演开关 (隔离正式账)</dt>
                    <dd>{engine.anchorFillEnabled ? '已开启（仅入 scenarioEstimate）' : '已关闭（严格实价）'}</dd>
                  </div>
                  <div>
                    <dt>未闭环条目统计</dt>
                    <dd>待询价 {spatial.unpricedCount} · 区间 {spatial.rangeOnlyCount} · 未完整 {spatial.incompleteCount}</dd>
                  </div>
                </dl>
              </section>

              <section className="dt-ins-card">
                <h4>42 条 Phase 1 真实 SKU 四层价格隔离分布</h4>
                <div className="dt-ins-tier-grid">
                  <div className="dt-ins-tier-cell">
                    <span>已核验 formal</span>
                    <strong>{snap.realSkuTierCounts.formal}</strong>
                  </div>
                  <div className="dt-ins-tier-cell">
                    <span>公开参考 public</span>
                    <strong>{snap.realSkuTierCounts.public}</strong>
                  </div>
                  <div className="dt-ins-tier-cell">
                    <span>仅区间 range</span>
                    <strong>{snap.realSkuTierCounts.range}</strong>
                  </div>
                  <div className="dt-ins-tier-cell">
                    <span>待询价 null</span>
                    <strong>{snap.realSkuTierCounts.inquiry}</strong>
                  </div>
                </div>
              </section>

              <section className="dt-ins-card">
                <h4>触发的阻断守门规则 (formalBlockedReasons · {blockedReasons.length})</h4>
                {!spatial.rows.length ? (
                  <p>暂无算量条目，添加分区并选材后再核对报价。</p>
                ) : blockedReasons.length === 0 && spatial.formalTotal == null ? (
                  <p>当前无法确认正式总账，请核对算量与报价。</p>
                ) : blockedReasons.length === 0 ? (
                  <div className="dt-ins-gate-item" style={{ borderLeftColor: '#147a4c' }}>
                    <ShieldCheck size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 5 }} />
                    所有参与算量条目均具备已核验正式报价与完整箱规，已解锁正式总账。
                  </div>
                ) : (
                  <ul className="dt-ins-gate-list">
                    {blockedReasons.map(reason => (
                      <li key={reason} className="dt-ins-gate-item">
                        <ShieldAlert size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 5 }} />
                        <code>{reason}</code>
                        <span>{BLOCK_REASON_EXPLANATIONS[reason] ?? '触发价格/包装隔离保护，禁止输出确定正式总账。'}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}

          {tab === 'formulas' && (
            <section className="dt-ins-card">
              <h4>全屋确定性算式逐行拆解 ({spatial.rows.length} 行)</h4>
              {spatial.rows.map(row => (
                <div key={`${row.layer}-${row.surface}-${row.id}`} className="dt-ins-formula-row">
                  <div className="dt-ins-formula-head">
                    <strong>
                      [{SURFACE_NAMES[row.surface]}] {row.name}
                    </strong>
                    <span className="dt-ins-mode-pill">
                      {row.priceTier ? PRICE_TIER_LABEL[row.priceTier] : '待询价'} · {SPATIAL_STATUS[row.status]}
                    </span>
                  </div>
                  <div className="dt-ins-formula-eq">{formatFormulaLine(row)}</div>
                  {row.scenarioEstimate && (
                    <div className="dt-ins-formula-eq" style={{ borderLeft: '2px solid var(--hud-signal-text, #c2591a)' }}>
                      情景推演（与正式账严格隔离）：¥{row.scenarioEstimate.unitPrice}/m² → 估算 ¥{row.scenarioEstimate.amount}（{row.scenarioEstimate.source}）
                    </div>
                  )}
                </div>
              ))}
            </section>
          )}

          {tab === 'citations' && (
            <>
              <section className="dt-ins-card">
                <h4>实时证据检索 & 拒答探针 (RAG Trace)</h4>
                <form
                  className="dt-ins-probe-form"
                  onSubmit={e => {
                    e.preventDefault();
                    void runProbe(probeQuery);
                  }}
                >
                  <input
                    type="text"
                    aria-label="输入材料规格或报价探针问题"
                    placeholder="试问：Marazzi R284 正式报价 / 东鹏 R10 防滑…"
                    value={probeQuery}
                    readOnly={probing}
                    onChange={e => setProbeQuery(e.target.value)}
                  />
                  <button type="submit" disabled={probing || !probeQuery.trim()}>
                    <Search size={12} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 4 }} />
                    {probing ? '检索中…' : '查证'}
                  </button>
                </form>
                <div className="dt-ins-probe-chips">
                  {QUICK_PROBES.map(q => (
                    <button
                      key={q}
                      type="button"
                      disabled={probing}
                      onClick={() => void runProbe(q)}
                    >
                      {q}
                    </button>
                  ))}
                </div>
                {probeError && <p role="alert" style={{ margin: 0, fontSize: 12, color: 'var(--ed-bad)' }}>{probeError}</p>}

                {snap.ragTraces.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>
                    尚未执行本次会话检索；点击上方快捷探针即可查看原文引文、同义词扩展与拒答护栏（例如查询无报价 SKU 的“正式报价”将触发 <code>PRICE_UNVERIFIED_ABSTAIN</code>）。
                  </p>
                ) : (
                  snap.ragTraces.slice(0, 3).map(tr => (
                    <div key={tr.id} className="dt-ins-cite-item">
                      <div className="dt-ins-formula-head">
                        <strong>Q: {tr.query}</strong>
                        <span className={`dt-ins-mode-pill ${tr.result.abstained ? 'is-guest' : 'is-live'}`}>
                          {tr.result.abstained ? `拒答 · ${tr.result.abstentionReason}` : `命中 ${tr.result.candidates.length}`} · {tr.result.trace.latencyMs}ms
                        </span>
                      </div>
                      <div style={{ whiteSpace: 'pre-wrap', fontSize: 12, lineHeight: 1.5 }}>{tr.result.answer}</div>
                      {(tr.result.trace.dlp?.blocked ||
                        tr.result.trace.standardComparison ||
                        (tr.result.trace.rerank && (tr.result.trace.rerank.prunedDriftCount > 0 || tr.result.trace.rerank.prunedViolationCount > 0))) && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                          {tr.result.trace.dlp?.blocked && (
                            <span className="dt-ins-mode-pill is-guest">
                              DLP 拦截 · 私有报价禁外发 ({tr.result.trace.dlp.privateDocCount})
                            </span>
                          )}
                          {tr.result.trace.standardComparison && (
                            <span className="dt-ins-mode-pill is-guest">
                              跨标准对照 · {tr.result.trace.standardComparison.sourceStandard} ≠ {tr.result.trace.standardComparison.targetStandard} · 需送检
                            </span>
                          )}
                          {tr.result.trace.rerank && tr.result.trace.rerank.prunedDriftCount > 0 && (
                            <span className="dt-ins-mode-pill">
                              系列聚簇去漂移 -{tr.result.trace.rerank.prunedDriftCount}
                            </span>
                          )}
                          {tr.result.trace.rerank && tr.result.trace.rerank.prunedViolationCount > 0 && (
                            <span className="dt-ins-mode-pill">
                              规则降权 -{tr.result.trace.rerank.prunedViolationCount}
                            </span>
                          )}
                        </div>
                      )}
                      {tr.result.trace.synonyms.length > 0 && (
                        <small style={{ fontFamily: 'var(--mono)', color: 'var(--muted)' }}>
                          同义词扩展：{tr.result.trace.synonyms.join(' · ')}
                        </small>
                      )}
                      {tr.result.citations.slice(0, 3).map((c, idx) => (
                        <div key={`${tr.id}-c-${idx}`} className="dt-ins-cite-quote">
                          [{c.sourceType === 'pdf' ? `PDF${c.page ? ` P.${c.page}` : ''}` : 'CARD'} · {c.verified ? '已核验' : '待核'}] {c.title}：{c.quote}
                        </div>
                      ))}
                    </div>
                  ))
                )}
              </section>

              <section className="dt-ins-card">
                <h4>当前研究池材料原文与 PDF 页码引文 ({citedCards.length})</h4>
                {citedCards.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>当前研究池暂无带原文引文的材料卡。</p>
                ) : (
                  citedCards.map(c => {
                    const cites = Object.entries(c.pdfEvidence?.fieldCitations || {});
                    const displayTitle = c.brand && c.name.startsWith(c.brand) ? c.name : `${c.brand} · ${c.name}`;
                    const tierLabel = c.priceTier ? PRICE_TIER_LABEL[c.priceTier] : '待询价';
                    return (
                      <div key={c.id} className="dt-ins-cite-item">
                        <div className="dt-ins-formula-head">
                          <strong>{displayTitle}</strong>
                          <span className="dt-ins-mode-pill">{tierLabel}</span>
                        </div>
                        {cites.length > 0 ? (
                          cites.slice(0, 4).map(([field, cite]) => (
                            <div key={field} className="dt-ins-cite-quote">
                              {field} · P.{cite.page} ({cite.verified === true ? '已核验' : '待核验'})：{cite.snippet}
                            </div>
                          ))
                        ) : (
                          c.sources?.slice(0, 2).map((s, idx) => (
                            <div key={idx} className="dt-ins-cite-quote">
                              {s.kind || '来源'}：{s.title}{' '}
                              {s.url && /^(?:https?:\/\/|\/api\/)\S+$/i.test(s.url) && (
                                <a aria-label={`打开来源 · ${s.title || s.url}`} href={s.url} target="_blank" rel="noreferrer" style={{ color: 'inherit' }}>
                                  <ExternalLink size={10} style={{ display: 'inline' }} />
                                </a>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    );
                  })
                )}
              </section>
            </>
          )}

          {tab === 'telemetry' && (
            <>
              <section className="dt-ins-card">
                <h4>本次会话引擎调用日志 ({snap.events.length})</h4>
                {snap.events.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--muted)' }}>
                    在空间画布修改面积、切换材料或执行 RAG 检索后，此处将实时记录耗时与结果摘要。
                  </p>
                ) : (
                  <div className="dt-ins-events">
                    {snap.events.map(ev => (
                      <div key={ev.id} className="dt-ins-event-row">
                        <strong>{ev.op}</strong>
                        <span>{ev.latencyMs.toFixed(1)} ms</span>
                        <span style={{ color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={ev.detail}>
                          {ev.detail}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="dt-ins-card">
                <h4>Phase 1 PDF LLM 抽取实测基准 (measured · {snap.benchmarks.phase1.recordedAt})</h4>
                <dl className="dt-ins-kv">
                  <div>
                    <dt>真实 SKU 总量</dt>
                    <dd>{snap.benchmarks.phase1.totalRealSkus} 条 ({snap.benchmarks.phase1.badCases} Bad Cases)</dd>
                  </div>
                  <div>
                    <dt>Citation 确定性逐字核验</dt>
                    <dd>{snap.benchmarks.phase1.citationVerified}</dd>
                  </div>
                  <div>
                    <dt>PDF 抽取延迟 (P50 / P95)</dt>
                    <dd>{snap.benchmarks.phase1.pdfLatencyP50Ms} ms / {snap.benchmarks.phase1.pdfLatencyP95Ms} ms</dd>
                  </div>
                  <div>
                    <dt>Token 用量与估算成本 (5 份 PDF)</dt>
                    <dd>{snap.benchmarks.phase1.totalTokens.toLocaleString()} tok · ¥{snap.benchmarks.phase1.totalCostCny.toFixed(4)} (均 ¥{snap.benchmarks.phase1.avgCostPerPdfCny.toFixed(4)}/份)</dd>
                  </div>
                </dl>
              </section>

              <section className="dt-ins-card">
                <h4>Hybrid RAG 40-Query 消融实测基准 (measured · {snap.benchmarks.rag.recordedAt})</h4>
                <dl className="dt-ins-kv">
                  <div>
                    <dt>检索模式</dt>
                    <dd>{snap.benchmarks.rag.mode}</dd>
                  </div>
                  <div>
                    <dt>Hit@5 / PDF@5 / Compliance@5</dt>
                    <dd>{snap.benchmarks.rag.hitAt5.toFixed(2)} / {snap.benchmarks.rag.pdfAt5.toFixed(2)} / {snap.benchmarks.rag.complianceAt5.toFixed(2)}</dd>
                  </div>
                  <div>
                    <dt>Grounding / FalsePrice</dt>
                    <dd>{snap.benchmarks.rag.grounding.toFixed(2)} / {snap.benchmarks.rag.falsePriceRate.toFixed(2)} ({snap.benchmarks.rag.verifiedCitations})</dd>
                  </div>
                  <div>
                    <dt>本地检索引擎延迟 (P50 / P95)</dt>
                    <dd>{snap.benchmarks.rag.latencyP50Ms} ms / {snap.benchmarks.rag.latencyP95Ms} ms</dd>
                  </div>
                </dl>
              </section>
            </>
          )}
        </div>
      </dialog>
  );
}
