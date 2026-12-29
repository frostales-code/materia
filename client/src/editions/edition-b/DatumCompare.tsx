import { FrozenReportPanel } from '../FrozenReportPanel';
import { formatDocCiteValue } from '../evidenceBoard';
import { hasSkuField } from '../compareSelection';
import type { ReactNode } from 'react';
import { fmtArea, fmtMoney, fmtMoneyRange, fmtPackUnit, fmtUnitPrice } from '../fmt';
import { LiveCompareView, provBadge } from '../EditionSharedViews';
import { formatPriceBadge, PriceSpectrumBar } from '../MaterialLibraryViews';
import { SPATIAL_STATUS, SURFACE_NAMES } from '@/spatialCost';
import {
  fallbackAnchorFor,
  resolveCalibratedAnchor,
  type AuroraEngine,
  type NovaCard,
} from '../useAuroraEngine';
import { SourceLabel, Specimen } from './Specimen';
import { transitionDatumView } from './datumMotion';

function Matrix({ engine, edit }: { engine: AuroraEngine; edit: (card: NovaCard) => void }) {
  if (!engine.zone) {
    return (
      <section className="dt-compare-empty">
        <h2>暂无可比选分区</h2>
        <p>在空间画布新增或选择分区后，即可按部位对比材料。</p>
        {!engine.presentation && (
          <button onClick={() => transitionDatumView(() => engine.setTab('plan'))}>返回空间画布 →</button>
        )}
      </section>
    );
  }
  const columns = engine.compareCandidates.map((card) => ({
    card,
    purchase: engine.comparePurchase(card),
    project: engine.compareProjectPurchase(card),
    current: engine.compareCurrent?.id === card.id,
  }));
  if (!columns.length) return <section className="dt-compare-empty">
    <h2>尚未选择比选材料</h2><p>请从材料库选择 1–3 款同部位候选。</p>
    {!engine.presentation && <button onClick={() => engine.setTab('discover')}>浏览材料库</button>}
  </section>;
  const currentCol = columns.find((c) => c.current);
  const base = currentCol?.purchase?.total;
  const currentWholeComplete = currentCol?.project?.total != null;
  const currentWholeTotal = currentWholeComplete ? Number(currentCol!.project!.total) : null;
  const lowest = Math.min(
    ...columns.flatMap((c) => (!c.current && c.purchase?.total != null ? [Number(c.purchase.total)] : [])),
  );
  const maxWhole = Math.max(
    1,
    ...columns.map((c) => Number(c.project?.total ?? c.project?.knownSubtotal ?? 0)),
    engine.budgetNum || 0,
  );
  const isPendingSpec = (v?: string | null) => !v || /^(待补充|待核|未知|—|-)$/.test(v.trim());
  const zone = engine.zone?.name.split(' · ')[0] || '当前分区';
  type Column = (typeof columns)[number];
  const row = (label: string, cell: (col: Column) => ReactNode) => (
    <tr>
      <th scope="row">{label}</th>
      {columns.map((c) => (
        <td key={c.card.id} className={c.current ? 'dt-current' : ''}>
          {cell(c)}
        </td>
      ))}
    </tr>
  );
  return (
    <div className="dt-matrix-scroll" role="region" aria-label="单区材料对比表" tabIndex={0}>
      <table className="dt-matrix" style={{ minWidth: 130 + 175 * columns.length }}>
        <thead>
          <tr>
            <th>
              <strong>{zone}</strong>
              <small>
                {SURFACE_NAMES[engine.rightTab === 'prov' ? 'floor' : engine.rightTab]} · 单区对决
              </small>
            </th>
            {columns.map(({ card, current, purchase }, index) => (
              <th key={card.id} scope="col" className={current ? 'dt-current' : ''}>
                <div className="dt-tags">
                  <span>{current ? '当前在用' : '候选 ' + (index + (columns[0]?.current ? 0 : 1))}</span>
                  {!current &&
                    purchase?.total != null &&
                    Number(purchase.total) === lowest &&
                    (base == null || lowest < Number(base)) && (
                      <span className="dt-good">{base == null ? '已报价候选最低' : '较当前节省'}</span>
                    )}
                </div>
                <Specimen
                  card={card}
                  inspectable={!engine.presentation}
                  stage="hero"
                  vtActive
                  label={card.spec}
                />
                <h3>{card.name}</h3>
                <small>{card.brand}</small>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {row('本区小计', ({ card, purchase }) => {
            const scen = purchase?.row?.scenarioEstimate ?? null;
            const rangeLow = purchase?.row?.rangeAmountLow;
            const rangeHigh = purchase?.row?.rangeAmountHigh;
            return (
              <div className="dt-subtotal-cell">
                <strong className={purchase?.total == null ? 'dt-warn' : ''}>
                  {purchase?.total == null
                    ? purchase?.row?.status === 'range_only' && rangeLow && rangeHigh
                      ? fmtMoneyRange(rangeLow, rangeHigh)
                      : purchase?.row
                        ? SPATIAL_STATUS[purchase.row.status] === '已计入'
                          ? '费用待核'
                          : SPATIAL_STATUS[purchase.row.status]
                        : '待核算'
                    : fmtMoney(purchase.total)}
                </strong>
                {scen && (
                  <span className="dt-anchor-pill" title={scen.source}>
                    情景推演 ≈ {fmtMoney(scen.amount)}
                  </span>
                )}
                {!engine.anchorFillEnabled && purchase?.total == null && !engine.presentation && (
                  <button
                    type="button"
                    className="dt-inline-anchor-btn no-print"
                    onClick={() => engine.setAnchorFillEnabled(true)}
                  >
                    开启锚点推演 →
                  </button>
                )}
              </div>
            );
          })}
          {row(
            '整包装实买',
            ({ purchase }) =>
              purchase?.rows.length ? purchase.rows.map((r, i) => (
                <div key={i}>
                  {r.packUnit === 'm²(净量)' && r.purchaseQuantity != null
                    ? `按净量预估 · ${fmtArea(r.purchaseQuantity)}`
                    : r.packCount == null
                      ? '包装待核'
                      : r.packCount + ' ' + fmtPackUnit(r.packUnit) + ' · ' + fmtArea(r.purchaseQuantity)}
                </div>
              )) : '待核',
          )}
          {row('单价与水位尺', ({ purchase, card }) => {
            const scen = purchase?.row?.scenarioEstimate ?? null;
            const cal = resolveCalibratedAnchor(
              card.priceAnchor ?? fallbackAnchorFor(card),
              engine.regionFactor,
              engine.costLens,
            );
            const badge = formatPriceBadge(card, engine.regionFactor, engine.costLens);
            return (
              <div className="dt-matrix-price-cell">
                {purchase?.row.unitPrice == null ? (
                  <>
                    <span className="dt-price-stamp is-anchor">{badge.main}</span>
                    <small>
                      {purchase?.row.status === 'range_only' ? '仅参考区间 · 不入总账' : `权威单价待补 · ${badge.sub || '基准参考'}`}
                    </small>
                    {scen && (
                      <small>情景锚点 ≈ {fmtUnitPrice(scen.unitPrice, 'm²')} · {cal?.basisLabel || '品类基准'}</small>
                    )}
                  </>
                ) : (
                  <>
                    <span>
                      {fmtUnitPrice(
                        purchase.row.unitPrice,
                        purchase.row.priceUnit === 'pack' ? purchase.row.packUnit || '包' : 'm²',
                      )}
                    </span>
                    <small>{card.priceBasis}</small>
                  </>
                )}
                <PriceSpectrumBar
                  card={card}
                  regionFactor={engine.regionFactor}
                  costLens={engine.costLens}
                  compact
                />
              </div>
            );
          })}
          {row('相对当前差额', ({ current, purchase }) => {
            if (current) return '当前基准';
            if (base == null) return <span className="dt-warn">基准缺价 · 待定</span>;
            if (purchase?.total == null) return <span className="dt-warn">候选待核 · 待定</span>;
            const diff = Number(purchase.total) - Number(base);
            if (Math.abs(diff) < 0.005) return '同价';
            const pct = Number(base) > 0 ? (diff / Number(base)) * 100 : null;
            return diff < 0 ? (
              <span className="dt-good">
                省 {fmtMoney(-diff)}
                {pct != null ? ` (${pct.toFixed(1)}%)` : ''}
              </span>
            ) : (
              <span className="dt-warn">
                增 {fmtMoney(diff)}
                {pct != null ? ` (+${pct.toFixed(1)}%)` : ''}
              </span>
            );
          })}
          {row('换材后全屋', ({ project, current }) => {
            if (!project) return '待核算';
            const complete = project.total != null;
            const val = Number(project.total ?? project.knownSubtotal ?? 0);
            const ratio = Math.min(100, Math.max(6, (val / maxWhole) * 100));
            const strictlyCheaper = !current && complete && currentWholeTotal != null && val < currentWholeTotal;
            return (
              <div className="dt-whole-cell">
                <div>
                  {!complete && '待核 · 已知 '}
                  {fmtMoney(val)}
                </div>
                <div className="dt-whole-bar" aria-hidden="true">
                  <i
                    className={current ? 'is-base' : strictlyCheaper ? 'is-good' : ''}
                    style={{ width: `${ratio.toFixed(1)}%` }}
                  />
                </div>
              </div>
            );
          })}
          {row('物理规格', ({ card }) => {
            const validSpecs = [hasSkuField(card, 'thickness') ? card.thickness : null,
              hasSkuField(card, 'fireRating') ? card.fireRating : null,
              hasSkuField(card, 'slipGrade') ? card.slipRating : null].filter((v) => !isPendingSpec(v));
            return validSpecs.length ? validSpecs.join(' · ') : <span className="dt-warn">物理参数待补充</span>;
          })}
          {row('环境声明 EPD', ({ card }) =>
            card.epdGwpA1A3 != null ? (
              <span className="dt-good">
                A1–A3 {Number(card.epdGwpA1A3).toFixed(2)} kgCO₂e/{card.epdUnit || 'm²'}
                {card.epdNode && <small>{card.epdNode}</small>}
              </span>
            ) : (
              <small>暂无公开 EPD</small>
            ),
          )}
          {columns.some(c => c.card.pdfEvidence) && row('手册 / 检测依据', ({ card }) => formatDocCiteValue(card) || '待核')}
          {row('来源溯源', ({ card }) => (
            <>
              <SourceLabel card={card} label={provBadge(card).label} />
              <small>{card.referenceBasis || card.priceBasis}</small>
              {card.brochureUrl && (
                <a className="dt-cite-link" href={card.brochureUrl + (card.pdfEvidence ? '#page=' + card.pdfEvidence.page : '')} target="_blank" rel="noreferrer">
                  {card.pdfEvidence ? '本地已存档样册原件 · P.' + card.pdfEvidence.page : '官方手册 PDF'} ↗
                </a>
              )}
            </>
          ))}
          {!engine.presentation &&
            row('操作', ({ card, current }) => (
              <div className="dt-actions">
                {card.unitPrice == null && (
                  <button
                    disabled={engine.editLocked || engine.hasDraft}
                    title={engine.hasDraft ? '先保存画布修改' : '编辑材料精确价格与包装'}
                    onClick={() => edit(card)}
                  >
                    {engine.anchorFillEnabled ? '补实价 →' : '补价 →'}
                  </button>
                )}
                {!current && (
                  <button
                    disabled={!engine.canApply(card)}
                    title={!card.applyToken ? '此候选仅供参考，无法直接采用' :
                      !engine.canApply(card) ? '请先完成输入并检查分区锁定状态' : undefined}
                    onClick={async () => {
                      if (await engine.applyCard(card, true)) engine.setNotice(`已应用至 ${zone}`);
                      else engine.setNotice('未能采用材料，请检查当前分区与方案版本。');
                    }}
                  >
                    采用至 {zone}
                  </button>
                )}
                {(!current || engine.pinned.includes(card.id)) && (
                  <button
                    aria-pressed={engine.pinned.includes(card.id)}
                    title="本次试算保留最近固定的 3 款材料，切换部位仅显示同部位候选"
                    onClick={() => engine.togglePin(card.id)}
                  >
                    {engine.pinned.includes(card.id) ? '取消固定' : '固定候选'}
                  </button>
                )}
              </div>
            ))}
        </tbody>
      </table>
    </div>
  );
}

export function DatumCompare(props: {
  resolvePrice: (zoneId: string) => void;
  engine: AuroraEngine;
  edit: (card: NovaCard) => void;
}) {
  return (
    <FrozenReportPanel key={props.engine.targetValue + '/' + props.engine.saved?.study.id}
      engine={props.engine}>
      <LiveCompareView
        engine={props.engine}
        variant="b"
        resolvePrice={props.resolvePrice}
        matrix={<Matrix {...props} />}
      />
    </FrozenReportPanel>
  );
}
