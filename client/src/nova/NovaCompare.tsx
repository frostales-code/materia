import { useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Box, Check, ExternalLink, FileDown, Maximize2, Minimize2, Printer, X } from 'lucide-react';
import MaterialSwatch3D from '@/MaterialSwatch3D';
import { cn } from '@/lib/utils';
import { ensureSwatchUrl, yuan, zoneEstimate, type NovaCard } from './novaShared';

interface Props {
  studyName: string;
  zoneName: string;
  areaM2: number | null;
  wasteRate: number;
  costBoundary: string;
  current: NovaCard | null;
  candidates: NovaCard[];
  autoFilled: boolean;
  presentation: boolean;
  onTogglePresentation: () => void;
  canAdopt: (card: NovaCard) => boolean;
  onAdopt: (card: NovaCard) => void;
  onUnpin: (id: string) => void;
  onOpenDiscover: () => void;
}

function provenance(card: NovaCard): { tone: 'green' | 'blue' | 'amber'; label: string } {
  if (card.id.startsWith('intake::')) return { tone: 'green', label: '图中识别' };
  if (card.sourceKind === 'official_catalog') return { tone: 'blue', label: '联网目录' };
  if (card.unitPrice == null) return { tone: 'amber', label: '待补充' };
  return { tone: 'blue', label: card.sourceKind === 'study_frozen' ? '冻结快照' : '模拟基准' };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export default function NovaCompare({
  studyName, zoneName, areaM2, wasteRate, costBoundary, current, candidates, autoFilled,
  presentation, onTogglePresentation, canAdopt, onAdopt, onUnpin, onOpenDiscover,
}: Props) {
  const [threeIds, setThreeIds] = useState<Set<string>>(() => new Set());
  const columns = [current, ...candidates.filter(c => c.id !== current?.id)].filter(Boolean).slice(0, 4) as NovaCard[];
  const baseEst = current ? zoneEstimate(current, areaM2, wasteRate) : null;
  const priced = columns
    .map(card => ({ card, est: zoneEstimate(card, areaM2, wasteRate) }))
    .filter(x => x.est.cost != null);
  const cheapest = priced.length ? priced.reduce((a, b) => (a.est.cost! <= b.est.cost! ? a : b)) : null;
  const saving = cheapest && baseEst?.cost != null && cheapest.card.id !== current?.id ? baseEst.cost - cheapest.est.cost! : null;

  const toggle3D = (id: string) => setThreeIds(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const exportEvidenceHtml = () => {
    const verdictText = cheapest && saving != null && saving > 0
      ? `推荐平替「${cheapest.card.name}」，本区整箱实买可节省 ${yuan(saving)}（A 级/规范指标以现场封样复核为准）。`
      : current ? `当前「${current.name}」已是本组已核价方案中的最优成本项。` : '待选定基准方案';
    const colsHtml = columns.map((card, i) => {
      const est = zoneEstimate(card, areaM2, wasteRate);
      const prov = provenance(card);
      return `<div style="border:1px solid #dfe3ea;border-radius:12px;padding:18px;background:#fff">
        <div style="font-size:11px;color:#687082;margin-bottom:10px">${i === 0 ? '当前方案' : `候选 0${i}`} · ${esc(prov.label)}</div>
        <div style="height:84px;border-radius:8px;background:${esc(card.color)};margin-bottom:12px"></div>
        <h3 style="margin:0 0 4px;font-size:16px">${esc(card.name)}</h3>
        <div style="font-size:12px;color:#687082;margin-bottom:12px">${esc(card.brand)} · ${esc(card.materialType)}</div>
        <div style="font-size:22px;font-weight:600;margin-bottom:4px">${card.unitPrice != null ? `¥${card.unitPrice}/m²` : '待补价'}</div>
        <div style="font-size:12px;color:#333;margin-bottom:12px">本区整箱实买：<b>${esc(yuan(est.cost))}</b>${est.boxes != null ? `（${est.boxes} 箱）` : ''}</div>
        <div style="font-size:12px;line-height:1.7;color:#444;border-top:1px solid #eef0f4;padding-top:10px">
          规格：${esc(card.spec)} · 厚度 ${esc(card.thickness)}<br/>
          箱规：${esc(card.packUnit)}<br/>
          防火 / 防滑：${esc(card.fireRating)} / ${esc(card.slipRating)}<br/>
          口径：${esc(card.priceBasis)}<br/>
          说明：${esc(card.wearAndJoint)}<br/>
          出处：${esc(card.sources[0]?.title ?? '无来源')}
        </div>
      </div>`;
    }).join('');
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>${esc(studyName)} · ${esc(zoneName)} 材料比选证据页</title></head>
      <body style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;max-width:1120px;margin:32px auto;padding:0 24px;color:#14171f;background:#f7f8fa">
        <div style="font-size:12px;color:#687082">Aurora 材研 · 证据汇报页</div>
        <h1 style="margin:6px 0 6px;font-weight:500;font-size:24px">${esc(studyName)} — ${esc(zoneName)} 横向材料对比</h1>
        <p style="margin:0 0 16px;font-size:13px;color:#555">净面积 ${areaM2 != null ? `${areaM2.toFixed(2)} m²` : '待确认'} · 损耗 ${Math.round(wasteRate * 100)}% · 整箱向上取整 · ${esc(costBoundary)}</p>
        <div style="padding:12px 16px;border-radius:10px;background:#eef6f3;color:#0f5132;font-size:13px;margin-bottom:20px">AI 审慎结论：${esc(verdictText)}</div>
        <div style="display:grid;grid-template-columns:repeat(${columns.length},minmax(0,1fr));gap:14px">${colsHtml}</div>
      </body></html>`;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Aurora-${zoneName}-材料比选汇报.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  return (
    <section className={cn('n-compare', presentation && 'is-presentation')} aria-label="横向材料对比">
      <header className="n-compare-head">
        <div>
          <h2 className="n-compare-title">
            {presentation
              ? (cheapest && saving != null && saving > 0
                ? <>{studyName} · {zoneName} 材料比选汇报（换用{cheapest.card.name}可省 <em className="is-mint">{yuan(saving)}</em>）</>
                : `${studyName} · ${zoneName} 材料比选汇报`)
              : (cheapest && saving != null && saving > 0
                ? <>{zoneName} 换用 {cheapest.card.name}，整箱实买可省 <em className="is-mint">{yuan(saving)}</em></>
                : current ? `${zoneName} 当前 ${current.name} 已是这组已核价方案中最省的一项` : '选择一个区域开始对比')}
          </h2>
          <p className="n-compare-sub">
            {areaM2 != null ? `${areaM2.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} m²` : '面积待确认'} · 损耗 {Math.round(wasteRate * 100)}% · 整箱向上取整 · {costBoundary}
            {autoFilled && !presentation && <span className="n-hint"> · 当前自动带出同库候选，可在材料坞点钉选自定义</span>}
          </p>
        </div>
        <div className="n-compare-actions no-print">
          <button type="button" className={cn('n-btn-ghost is-sm', presentation && 'is-primary')} aria-pressed={presentation} onClick={onTogglePresentation}>
            {presentation ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
            {presentation ? '退出汇报' : '证据汇报'}
          </button>
          {!presentation && <button type="button" className="n-btn-ghost is-sm" onClick={onOpenDiscover}>搜平替</button>}
          <button type="button" className="n-btn-ghost is-sm" onClick={exportEvidenceHtml}><FileDown size={13} aria-hidden="true" />HTML</button>
          <button type="button" className="n-btn-ghost is-sm" onClick={() => window.print()}><Printer size={13} aria-hidden="true" />打印</button>
        </div>
      </header>

      {presentation && (
        <div className="n-verdict-banner" role="note">
          <b>AI 审慎建议</b>
          <span>
            {cheapest && saving != null && saving > 0
              ? `优先复核「${cheapest.card.name}」（本区整箱实买可省 ${yuan(saving)}，${cheapest.card.fireRating} / ${cheapest.card.slipRating}）；所有模拟/目录价须在现场封样后锁定正式报价。`
              : current ? `当前方案「${current.name}」在已核价候选中成本最优，建议补充待补价项后再最终定标。` : '请先选定基准方案。'}
          </span>
        </div>
      )}

      <div className="n-monoliths" style={{ gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(0, 1fr))` }}>
        {columns.map(card => {
          const isCurrent = card.id === current?.id;
          const est = zoneEstimate(card, areaM2, wasteRate);
          const delta = !isCurrent && est.cost != null && baseEst?.cost != null ? est.cost - baseEst.cost : null;
          const pct = delta != null && baseEst?.cost ? (delta / baseEst.cost) * 100 : null;
          const prov = provenance(card);
          const isBest = cheapest?.card.id === card.id && priced.length > 1;
          const show3D = threeIds.has(card.id);
          return (
            <article key={card.id} className={cn('n-monolith', isCurrent && 'is-current', isBest && 'is-best')}>
              <div className="n-mono-top">
                <span className="n-mono-tab">{isCurrent ? 'CURR // 基准' : isBest ? 'OPT // 优选' : 'ALT // 备选'}</span>
                <span className="n-mono-sku">{card.sku || card.id.slice(-4).toUpperCase()}</span>
                {isBest && <span className="n-tag n-tag-mint">推荐降本</span>}
                <button
                  type="button"
                  className={cn('n-icon-btn is-xs no-print', show3D && 'is-active')}
                  aria-label={show3D ? `关闭 ${card.name} 3D 样板` : `3D 旋转检视 ${card.name}`}
                  aria-pressed={show3D}
                  title={show3D ? '切回平面色板' : '3D 旋转检视样板'}
                  onClick={() => toggle3D(card.id)}
                >
                  <Box size={13} aria-hidden="true" />
                </button>
                {!isCurrent && !autoFilled && !presentation && (
                  <button type="button" className="n-icon-btn is-xs no-print" aria-label={`取消固定 ${card.name}`} onClick={() => onUnpin(card.id)}><X size={13} aria-hidden="true" /></button>
                )}
              </div>

              {show3D ? (
                <div className="n-mono-3d">
                  <MaterialSwatch3D imageUrl={ensureSwatchUrl(card.imageUrl, card.color)} name={card.name} color={card.color} />
                </div>
              ) : (
                <div className="n-mono-swatch" style={{ background: card.color }}>
                  {card.imageUrl && <img src={card.imageUrl} alt={card.name} onError={e => { e.currentTarget.hidden = true; }} />}
                  <span className="n-mono-sheen" aria-hidden="true" />
                </div>
              )}

              <div className="n-mono-body">
                <h3>{card.name}</h3>
                <p className="n-mono-brand">{card.brand} · {card.materialType}</p>

                <div className="n-mono-price">
                  <span className="n-mono-unit">{card.unitPrice != null ? `¥${card.unitPrice}` : card.priceRangeNote ?? '待补价'}<small>/m²</small></span>
                  <span className="n-mono-zone">
                    本区 <b>{yuan(est.cost)}</b>{est.boxes != null && <> · {est.boxes} 箱</>}
                  </span>
                </div>

                <div className="n-mono-delta">
                  {isCurrent ? (
                    <span className="n-delta is-neutral">当前基准</span>
                  ) : delta == null ? (
                    <span className="n-delta is-neutral">差额待补价</span>
                  ) : (
                    <span className={cn('n-delta', delta <= 0 ? 'is-good' : 'is-bad')}>
                      {delta <= 0 ? <ArrowDownRight size={13} aria-hidden="true" /> : <ArrowUpRight size={13} aria-hidden="true" />}
                      {delta <= 0 ? '省 ' : '多 '}{yuan(Math.abs(delta))}
                      {pct != null && <small>{pct > 0 ? '+' : ''}{pct.toFixed(1)}%</small>}
                    </span>
                  )}
                </div>

                <dl className="n-spec">
                  <div><dt>规格</dt><dd>{card.spec}</dd></div>
                  <div><dt>厚度</dt><dd>{card.thickness}</dd></div>
                  <div><dt>箱规</dt><dd>{card.packUnit}</dd></div>
                  <div><dt>防火</dt><dd>{card.fireRating}</dd></div>
                  <div><dt>防滑</dt><dd>{card.slipRating}</dd></div>
                  <div><dt>口径</dt><dd>{card.priceBasis}</dd></div>
                </dl>

                <p className="n-mono-note">{card.wearAndJoint}</p>

                <div className="n-mono-source" title={card.sources[0]?.title ?? ''}>
                  <span className={cn('n-prov', `is-${prov.tone}`)}><i aria-hidden="true" />{prov.label}</span>
                  {card.sources[0]?.url ? (
                    <a href={card.sources[0].url} target="_blank" rel="noreferrer" className="n-src-link">
                      <ExternalLink size={11} aria-hidden="true" /><span className="n-ellipsis">{card.sources[0].title}</span>
                    </a>
                  ) : (
                    <span className="n-mono-src-text n-ellipsis">{card.sources[0]?.title ?? '无来源'}</span>
                  )}
                </div>
              </div>

              {!presentation && (
                <div className="n-mono-foot no-print">
                  {isCurrent ? (
                    <span className="n-mono-state"><Check size={13} aria-hidden="true" />当前方案正在使用</span>
                  ) : (
                    <button
                      type="button"
                      className="n-buckle-btn is-armed is-block"
                      disabled={!canAdopt(card)}
                      onClick={() => onAdopt(card)}
                      title={canAdopt(card) ? '' : card.applyToken ? '当前状态不可替换' : '小样卡片仅供对比，补全规格后可替换'}
                    >
                      <span className="n-buckle-cap" aria-hidden="true">■</span>
                      <span className="n-buckle-body">采用到 {zoneName}</span>
                    </button>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
