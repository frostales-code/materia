import { hasOpenOverlay } from '../overlayGuard';
import { searchEvidence, type RagResult } from '../ragClient';
import './rag.css';
import { openDatumComparison } from '../compareSelection';
import { useEffect, useState } from 'react';
import { ArrowDownWideNarrow, Coins } from 'lucide-react';
import { LiveDiscoverView } from '../EditionSharedViews';
import {
  enrichGaps,
  formatPriceBadge,
  PriceSpectrumBar,
  type LibraryViewActions,
} from '../MaterialLibraryViews';
import {
  fallbackAnchorFor,
  resolveCalibratedAnchor,
  type AuroraEngine,
  type CostLensId,
  type NovaCard,
} from '../useAuroraEngine';
import { resolveGbtHatch, SourceLabel, Specimen, SpecimenScaleBar } from './Specimen';
import { transitionDatumView } from './datumMotion';

const sizes = ['紧凑', '标准', '大图'] as const;
type Size = (typeof sizes)[number];
const storageKey = 'aurora_datum_specimen_size_v1';

function readSize(): Size {
  try {
    return sizes.find((s) => s === localStorage.getItem(storageKey)) ?? '标准';
  } catch {
    return '标准';
  }
}

function formatCardPrice(
  card: NovaCard,
  regionFactor = 1.0,
  costLens: CostLensId = 'material_only',
): {
  priced: boolean;
  tone: 'priced' | 'anchor' | 'baseline';
  text: string;
  stamp: string;
  sub?: string;
} {
  const badge = formatPriceBadge(card, regionFactor, costLens);
  const pa = card.priceAnchor ?? fallbackAnchorFor(card);
  if (card.unitPrice != null) {
    const isDemo = card.sourceKind === 'study_mock' || card.sourceKind === 'wall_library';
    return {
      priced: true,
      tone: 'priced',
      text: badge.main,
      stamp: isDemo ? '示例单价' : '已填实价',
      sub: badge.sub,
    };
  }
  const stampByTier: Record<string, { stamp: string; tone: 'priced' | 'anchor' | 'baseline' }> = {
    sku_verified: { stamp: '已填实价', tone: 'priced' },
    sku_converted: { stamp: '折算参考', tone: 'anchor' },
    market_quote: { stamp: '市场参考', tone: 'anchor' },
    gov_info: { stamp: '市政信息价', tone: 'anchor' },
    category_baseline: { stamp: '同类区间', tone: 'baseline' },
    surface_reserve: { stamp: '同类区间', tone: 'baseline' },
  };
  const tierMeta = stampByTier[pa.anchorTier] ?? { stamp: '同类区间', tone: 'baseline' };
  const extraFlags = [
    pa.scope === 'with_subframe' ? '含配套龙骨' : '',
    pa.taxMode === 'excluded' ? '市政除税' : '',
  ].filter(Boolean);
  return {
    priced: tierMeta.tone !== 'baseline',
    tone: tierMeta.tone,
    text: badge.main,
    stamp: tierMeta.stamp,
    sub: [badge.sub, ...extraFlags].filter(Boolean).join(' · '),
  };
}

function cleanFireLabel(raw?: string | null): string | null {
  if (!raw || /^(待补充|待核|未知|—|-)$/.test(raw.trim())) return null;
  return raw.replace(/（模拟基准）$/, '').trim();
}

function Wall({
  items,
  actions,
  appliedId,
  size,
  pool,
  onCompareCard,
}: {
  items: NovaCard[];
  actions: LibraryViewActions;
  appliedId?: string;
  size: Size;
  pool: NovaCard[];
  onCompareCard: (card: NovaCard) => void;
}) {
  const [selected, setSelected] = useState('');
  const [finishId, setFinishId] = useState('');
  const card = items.find((item) => item.id === selected) ?? items[0];
  if (!card) return null;
  const finish = card.finishes?.find((item) => item.id === finishId);
  const source = actions.provOf(card);
  const pooled = pool.find(item => item.id === card.id);
  const inPool = Boolean(pooled);
  const savedGaps = pooled?.matchGaps ?? [];
  const gapsChanged = card.matchGaps && (card.matchGaps.length !== savedGaps.length ||
    card.matchGaps.some((gap, index) => gap !== savedGaps[index]));
  const regionFactor = actions.regionFactor ?? 1.0;
  const costLens = actions.costLens ?? 'material_only';
  const cardPrice = formatCardPrice(card, regionFactor, costLens);
  const cardAnchor = resolveCalibratedAnchor(
    card.priceAnchor ?? fallbackAnchorFor(card),
    regionFactor,
    costLens,
  );
  const cardFire = cleanFireLabel(card.fireRating);
  const cardCitedUrl =
    card.fireEvidence === 'cited' ? card.fireCiteUrl || card.sourceUrl || null : null;

  const select = (id: string) => {
    setSelected(id);
    setFinishId('');
  };

  return (
    <div className="dt-library" data-size={size}>
      <section className="dt-contact" aria-label="材料标本库">
        <div className="dt-cards">
          {items.map((item, i) => {
            const p = formatCardPrice(item, regionFactor, costLens);
            const hasPhoto = Boolean(item.imageUrl && !item.imageUrl.startsWith('data:image/svg+xml'));
            const hatch = hasPhoto ? null : resolveGbtHatch(item);
            const fire = cleanFireLabel(item.fireRating);
            const isSel = item.id === card.id;
            const metaParts = [
              actions.provOf(item).label,
              p.stamp,
              fire ? `防火 ${fire}` : null,
              item.epdGwpA1A3 != null ? `EPD ${Number(item.epdGwpA1A3).toFixed(1)}` : null,
              item.packSizeM2 != null
                ? `${item.packSizeM2} m²/${item.packUnit || '箱'}`
                : item.thickness && !/待|未知/.test(item.thickness)
                  ? item.thickness
                  : null,
              item.brochureUrl ? 'PDF' : null,
            ].filter(Boolean);

            return (
              <article key={item.id} className="dt-card" data-selected={isSel}>
                <button
                  className="dt-pick"
                  aria-pressed={isSel}
                  onClick={() => select(item.id)}
                  onKeyDown={(event) => {
                    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                    if (!step) return;
                    event.preventDefault();
                    const next = Math.min(items.length - 1, Math.max(0, i + step));
                    select(items[next].id);
                    event.currentTarget
                      .closest('.dt-cards')
                      ?.querySelectorAll<HTMLButtonElement>('.dt-pick')
                      [next]?.focus();
                  }}
                >
                  <Specimen card={item} stage="card" vtActive={isSel} />

                  <div className="dt-card-body">
                    <div className="dt-card-title-row">
                      <strong title={item.name}>{item.name}</strong>
                      <span className={`dt-card-price is-${p.tone}`}>{p.text}</span>
                    </div>

                    <small className="dt-card-sub">
                      {hatch
                        ? `${hatch.caption} · ${item.brand || '公开目录'}`
                        : [item.brand, item.spec].filter(Boolean).join(' · ')}
                    </small>

                    <div className="dt-card-meta-line">{metaParts.join(' · ')}</div>
                  </div>
                </button>

                <div className="dt-card-bar">
                  {actions.onFindSubstitutes && (
                    <button
                      type="button"
                      className="dt-sub-trigger"
                      title="跨材种检索同质感、更低预算的替代材料（平替）"
                      aria-label={`为 ${item.name} 寻找同质感平替`}
                      onClick={() => actions.onFindSubstitutes?.(item)}
                    >
                      <ArrowDownWideNarrow size={12} />
                      <span>平替</span>
                    </button>
                  )}
                  <button
                    className="dt-pin"
                    data-pinned={actions.poolIds.has(item.id) || undefined}
                    disabled={actions.disabled || actions.poolIds.has(item.id)}
                    onClick={() => actions.onAdd(item)}
                  >
                    {actions.poolIds.has(item.id) ? '已入池' : '+ 入池'}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <aside className="dt-inspect" aria-label="材料光学检视台">
        <div className="dt-inspect-head">
          <h2>{card.name}</h2>
          <p>{[card.brand, card.sku || card.materialType].filter(Boolean).join(' · ')}</p>
        </div>

        <Specimen
          key={card.id}
          card={card}
          finish={finish}
          inspectable
          stage="inspector"
          vtActive
          label={card.spec || undefined}
        />

        <SpecimenScaleBar spec={card.spec} />

        {card.finishes && card.finishes.length > 0 && (
          <div className="dt-finish-section">
            <span className="dt-sec-title">饰面色板 · {card.finishes.length}</span>
            <div className="dt-finish-tiles">
              {card.finishes.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="dt-finish-tile"
                  aria-pressed={f.id === finishId}
                  title={f.feelNote ? `${f.label} · ${f.feelNote}` : f.label}
                  onClick={() => setFinishId((cur) => (cur === f.id ? '' : f.id))}
                >
                  <i style={{ backgroundColor: f.color }} />
                  <span>{f.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <dl className="dt-inspect-dl">
          <div>
            <dt>标准尺寸</dt>
            <dd className={!card.spec || /待|未知/.test(card.spec) ? 'dt-warn' : ''}>
              {card.spec || '待核'}
            </dd>
          </div>
          <div>
            <dt>构造厚度</dt>
            <dd className={!card.thickness || /待|未知/.test(card.thickness) ? 'dt-warn' : ''}>
              {card.thickness || '待核'}
            </dd>
          </div>
          <div>
            <dt>防火等级</dt>
            <dd className={!cardFire ? 'dt-warn' : ''}>
              {cardFire ? (
                cardCitedUrl ? (
                  <a href={cardCitedUrl} target="_blank" rel="noreferrer" className="dt-cite-link">
                    {cardFire} (已核出处 ↗)
                  </a>
                ) : (
                  `${cardFire} · 待核报告`
                )
              ) : (
                '待补充'
              )}
            </dd>
          </div>
          <div>
            <dt>{card.domain === 'ceiling' ? '吸声 NRC' : '防滑等级'}</dt>
            <dd
              className={
                card.domain === 'ceiling'
                  ? !card.nrc
                    ? 'dt-warn'
                    : ''
                  : !card.slipRating || /待|未知/.test(card.slipRating)
                    ? 'dt-warn'
                    : ''
              }
            >
              {card.domain === 'ceiling' ? card.nrc || '待核' : card.slipRating || '待核'}
            </dd>
          </div>
          <div>
            <dt>包装模数</dt>
            <dd className={card.packSizeM2 == null ? 'dt-warn' : ''}>
              {card.packSizeM2 != null ? `${card.packSizeM2} m² / ${card.packUnit || '箱'}` : '待核'}
            </dd>
          </div>
          <div>
            <dt>环境声明 EPD</dt>
            <dd className={card.epdGwpA1A3 == null ? 'dt-dim' : 'dt-epd-val'}>
              {card.epdGwpA1A3 != null
                ? `A1–A3 ${Number(card.epdGwpA1A3).toFixed(2)} kgCO₂e/${card.epdUnit || 'm²'}`
                : '暂无公开 EPD'}
            </dd>
          </div>
          <div>
            <dt>单价口径</dt>
            <dd className={card.unitPrice == null ? 'dt-anchor-val' : ''}>
              <span>{cardPrice.text}</span>
              {cardPrice.sub && <small className="dt-dl-sub">{cardPrice.sub}</small>}
              {card.unitPrice == null && cardAnchor && (
                <small className="dt-dl-sub">
                  权威实价待询 · 区间 ¥{Math.round(cardAnchor.lowM2)}–{Math.round(cardAnchor.highM2)}/m²
                </small>
              )}
            </dd>
          </div>
        </dl>

        <div className="dt-inspect-spectrum">
          <PriceSpectrumBar card={card} regionFactor={regionFactor} costLens={costLens} />
        </div>

        <section className="dt-source">
          <SourceLabel card={card} label={source.label} />
          <p>{card.referenceBasis || card.priceBasis}</p>
          <div className="dt-source-links">
            {card.brochureUrl && (
              <a href={card.brochureUrl} target="_blank" rel="noreferrer">
                {card.brochureTitle || '官方产品手册 PDF'} ↗
              </a>
            )}
            {card.priceAnchor?.sourceUrl &&
              /^https?:\/\//i.test(card.priceAnchor.sourceUrl) &&
              card.priceAnchor.sourceUrl !== card.brochureUrl &&
              card.priceAnchor.sourceUrl !== card.sourceUrl && (
                <a href={card.priceAnchor.sourceUrl} target="_blank" rel="noreferrer">
                  价格证据出处 ↗
                </a>
              )}
            {card.sourceUrl && /^https?:\/\//i.test(card.sourceUrl) && card.sourceUrl !== card.brochureUrl && (
              <a href={card.sourceUrl} target="_blank" rel="noreferrer">
                查看原始出处 ↗
              </a>
            )}
          </div>
        </section>

        <div className="dt-inspect-actions">
          <div className="dt-inspect-cta-stack">
            <button
              className="dt-primary"
              disabled={actions.disabled || !actions.canApplyZone}
              title={actions.canApplyZone ? actions.zoneName : '请先在画布新增分区'}
              onClick={() => actions.onApply(card)}
            >
              {actions.canApplyZone ? (appliedId === card.id ? '已应用至 ' : '应用至 ') + actions.zoneName : '请先在画布新增分区'}
            </button>
            <button
              className="dt-secondary"
              disabled={actions.disabled || !actions.canApplyZone}
              title={actions.canApplyZone ? undefined : '添加分区后可按用量比选，当前可先入池'}
              onClick={() => openDatumComparison(card, !inPool || Boolean(gapsChanged), actions.onAdd, onCompareCard)}
            >
              {inPool ? '去比选对决 →' : '入池并比选 →'}
            </button>
          </div>
          <div className="dt-inspect-utils">
            <button disabled={actions.disabled || actions.editBlocked} onClick={() => actions.onEdit(card)}>
              编辑/补价
            </button>
            {actions.onFindSubstitutes && (
              <button onClick={() => actions.onFindSubstitutes?.(card)}>
                <ArrowDownWideNarrow size={12} />
                找平替
              </button>
            )}
            {actions.onHuntPrices &&
              card.sourceKind !== 'study_mock' &&
              card.sourceKind !== 'wall_library' && (
                <button
                  disabled={Boolean(actions.huntingPriceId)}
                  onClick={() => actions.onHuntPrices?.(card)}
                >
                  <Coins size={12} />
                  {actions.huntingPriceId === card.id ? '寻价中…' : '全网寻价'}
                </button>
              )}
            {actions.onEnrich &&
              card.sourceKind !== 'study_mock' &&
              card.sourceKind !== 'wall_library' &&
              enrichGaps(card).length > 0 && (
                <button disabled={!!actions.enrichingId} onClick={() => actions.onEnrich?.(card)}>
                  {actions.enrichingId === card.id ? '补全中…' : '联网补全'}
                </button>
              )}
            {actions.teamIds?.has(card.id) && actions.onDeleteTeam && (
              <button className="is-danger" disabled={actions.disabled} onClick={() => actions.onDeleteTeam?.(card)}>
                删除
              </button>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}

export function DatumLibrary({ engine }: { engine: AuroraEngine }) {
  const [size, setSize] = useState<Size>(readSize);
  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (
        event.key !== '/' ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        (event.target as HTMLElement)?.closest('input,select,textarea,[contenteditable="true"]') ||
        hasOpenOverlay()
      )
        return;
      event.preventDefault();
      document.querySelector<HTMLInputElement>('[data-edition="b"] .rn-lib-search input')?.focus();
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);

  const control = (
    <div className="dt-seg" role="group" aria-label="标本卡片尺寸">
      {sizes.map((s) => (
        <button
          key={s}
          aria-pressed={s === size}
          onClick={() => {
            setSize(s);
            try {
              localStorage.setItem(storageKey, s);
            } catch {
              /* Keep the in-session setting. */
            }
          }}
        >
          {s}
        </button>
      ))}
    </div>
  );

  return (
    <LiveDiscoverView
      key={engine.targetValue}
      engine={engine}
      variant="b"
      sizeControl={control}
      evidencePanel={<EvidencePanel engine={engine} />}
      renderWall={(items, actions) => (
        <Wall
          items={items}
          appliedId={!engine.hasDraft && engine.scheme === 'replacement' ? engine.compareCurrent?.id : undefined}
          actions={engine.capabilities.serverMaterialIntake ? actions : { ...actions, onDeleteTeam: undefined }}
          size={size}
          pool={engine.pool}
          onCompareCard={(picked) => {
            transitionDatumView(() => {
              if (!engine.pinned.includes(picked.id)) engine.togglePin(picked.id);
              engine.setRightTab(picked.domain);
              engine.setCompareScope('micro');
              engine.setTab('compare');
            }, picked.id);
          }}
        />
      )}
    />
  );
}

const samples = [
  ['同义词', '威洋无机磨石'],
  ['复合条件', '吸音吊顶 GB 8624 A级 NRC ≥ 0.8'],
  ['PDF 箱规', 'R284 每箱面积，查 PDF 手册'],
  ['缺价核验', 'WY-TRZ-800L 的正式单价'],
];

const tierLabel: Record<string, string> = {
  formal: '项目基础价', public_reference: '公开参考', gov_info: '政府信息价',
  range_only: '参考区间', unpriced: '待询价',
};

const gapLabel: Record<string, string> = {
  PRICE_UNVERIFIED_ABSTAIN: '缺少正式报价或计价条件',
  STANDARD_NON_EQUIVALENT: '检测标准不等效',
  FIRE_RATING_MISMATCH: '燃烧等级不符',
  FIRE_UNVERIFIED: '缺少燃烧等级证明',
  NRC_UNVERIFIED_OR_LOW: '吸声系数不足或待核',
  SLIP_UNVERIFIED_OR_LOW: '防滑等级不足或待核',
  UNIT_MISMATCH_BLOCKED: '计价单位不一致',
  SURFACE_MISMATCH: '适用部位不符',
  THICKNESS_MISMATCH: '厚度不符',
  DIMENSION_MISMATCH: '规格不符',
  BUDGET_EXCEEDED: '超出预算',
};

function EvidencePanel({ engine }: { engine: AuroraEngine }) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<RagResult>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const run = async (text: string) => {
    if (!text.trim() || pending) return;
    setQuery(text);
    setPending(true);
    setError('');
    setResult(undefined);
    try {
      setResult(await searchEvidence(engine.workspace, text.trim(),
        engine.target.kind === 'confirmed' ? engine.target.studyId : undefined));
    } catch (err) {
      setError(err instanceof Error ? err.message : '检索失败，请重试');
    } finally {
      setPending(false);
    }
  };
  const trace = result?.trace;
  return (
    <details className="dt-rag">
      <summary>证据检索 · RAG</summary>
      <form onSubmit={event => { event.preventDefault(); void run(query); }}>
        <input id="dt-rag-query" name="rag_query" type="search" maxLength={600} aria-label="证据查询" placeholder="输入材料、型号或技术条件"
          value={query} disabled={pending} onChange={event => {
            setQuery(event.target.value); setResult(undefined); setError('');
          }} />
        <button disabled={pending || !query.trim()}>{pending ? '检索中…' : '检索'}</button>
      </form>
      <div className="dt-rag-samples">
        {samples.map(([label, text]) => (
          <button key={label} type="button" disabled={pending} title={text} onClick={() => void run(text)}>{label}</button>
        ))}
      </div>
      <div aria-live="polite">
        {pending && '正在核对本地资料，首次建立索引需稍候…'}
        {error && <p role="alert">{error}</p>}
        {result && trace && (
          <>
            {result.abstained && <strong role="alert">拒答 · {gapLabel[result.abstentionReason ?? ''] ?? '证据不足'}</strong>}
            <p className="dt-rag-answer">{result.answer}</p>
            <small>{result.priceSafetyNotice}</small>
            <div className="dt-rag-grid">
              <section aria-label="候选材料">
                {result.candidates.map(c => (
                  <div key={c.id}>
                    <b>{c.name}</b>
                    <small>{[c.sku, c.spec, tierLabel[c.priceTier]].filter(Boolean).join(' · ')}</small>
                    {c.ruleViolations.length > 0 && <small>未满足 · {c.ruleViolations.map(key => gapLabel[key] ?? key).join(' / ')}</small>}
                  </div>
                ))}
              </section>
              <section aria-label="引文核验">
                {result.citations.map(c => (
                  <details key={c.sourceId} open={c.sourceType === 'pdf'}>
                    <summary>{c.sourceType === 'pdf' ? c.sourceFile : c.title}
                      {c.page ? ' · p.' + c.page : ''} · {c.verified ? '已核验' : '待核验'}</summary>
                    <blockquote>{c.quote}</blockquote>
                  </details>
                ))}
              </section>
            </div>
            <details className="dt-rag-trace">
              <summary>检索轨迹 / Inspectability · {trace.latencyMs} ms</summary>
              {result.abstentionReason && <p>{result.abstentionReason}</p>}
              <p>{trace.intent} · 同义词 {trace.synonyms.join(' / ') || '无'}</p>
              <p>{Object.entries(trace.constraints).filter(([, v]) => v != null && v !== false)
                .map(([k, v]) => k + ' = ' + v).join(' · ') || '无附加条件'}</p>
              {trace.ranking.map(r => (
                <div key={r.id}>{r.id} · BM25 #{r.bm25Rank ?? '—'} · Vector #{r.vectorRank ?? '—'} · RRF {r.rrf} · 综合 {r.score}</div>
              ))}
            </details>
          </>
        )}
      </div>
    </details>
  );
}
