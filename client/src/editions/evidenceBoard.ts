import { PRICE_TIER_LABEL } from '@/detailLibrary';
import { hasSkuField, isCategoryReference } from './compareSelection';
import { SURFACE_NAMES, type SpatialRow } from '@/spatialCost';
import { fmtMoney, fmtUnitPrice } from './fmt';
import {
  fallbackAnchorFor,
  resolveCalibratedAnchor,
  type AuroraEngine,
  type CostLensId,
  type MaterialSurface,
  type NovaCard,
} from './useAuroraEngine';

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const EPD_NODE_LABELS: Record<string, string> = {
  oekobaudat: 'ÖKOBAUDAT 德国联邦 EPD',
  environdec: 'Environdec 国际 EPD',
  ibu: 'IBU 德国建材 EPD',
  epdnorway: 'EPD Norway 北欧 EPD',
};

const BSDD_KEY_LABELS: Record<string, string> = {
  fireRating: 'IFC 4.3 FireRating',
  acousticRating: 'IFC 4.3 AcousticRating',
  combustible: 'IFC 4.3 Combustible',
  surfaceSpreadOfFlame: 'IFC 4.3 FlameSpread',
  thermalTransmittance: 'IFC 4.3 U-Value',
};

export function cents(value: string): bigint {
  const trimmed = value.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) throw new Error(`无效金额格式: ${value}`);
  const [, sign, whole, fracRaw = ''] = match;
  const fracTwo = fracRaw.padEnd(2, '0').slice(0, 2);
  const roundDigit = fracRaw.length > 2 ? Number(fracRaw[2]) : 0;
  let total = BigInt(whole) * 100n + BigInt(fracTwo);
  if (roundDigit >= 5) total += 1n;
  return sign === '-' ? -total : total;
}

export function formatCny(value: string | bigint): string {
  const amount = typeof value === 'string' ? cents(value) : value;
  const abs = amount < 0n ? -amount : amount;
  const whole = abs / 100n;
  const frac = String(abs % 100n).padStart(2, '0');
  if (whole <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return `${amount < 0n ? '−' : ''}${fmtMoney(Number(whole) + Number(frac) / 100, 2)}`;
  }
  return `${amount < 0n ? '−' : ''}¥` + `${whole.toLocaleString('zh-CN')}.${frac}`;
}

const formatSubtotal = (value: { total: string | null; knownSubtotal: string }) =>
  value.total == null ? `已知 ${formatCny(value.knownSubtotal)}` : formatCny(value.total);

function knownSpec(value: string | number | null | undefined): string | undefined {
  const text = value == null ? undefined : String(value).trim();
  return text && !/^(?:待核|待补|待补充|待确认|待复核|待定|unknown$|n\/?a$|[—–-]+$)/i.test(text) ? text : undefined;
}

function comparedModule(card: NovaCard, row?: SpatialRow) {
  const moduleSize = row?.moduleSize ?? card.moduleSize;
  return moduleSize === '按覆盖面积' ? undefined : knownSpec(moduleSize);
}

function formatEpdValue(card: NovaCard): string | undefined {
  if (card.epdGwpA1A3 == null) return undefined;
  const nodeLabel = card.epdNode ? EPD_NODE_LABELS[card.epdNode] || card.epdNode : undefined;
  const gram = knownSpec(card.grammage);
  return [
    `A1–A3 ${Number(card.epdGwpA1A3).toFixed(2)} kg CO₂e${card.epdUnit ? `/${card.epdUnit}` : '（声明单位待核）'}`,
    nodeLabel,
    gram ? `面密度 ${gram}` : undefined,
  ].filter(Boolean).join(' · ');
}

export function formatDocCiteValue(card: NovaCard): string | undefined {
  const e = card.pdfEvidence;
  if (e) {
    const citations = Array.from(new Set(Object.values(e.fieldCitations).map(c => 'P.' + c.page + ' ' + c.snippet)));
    return ['本地已存档样册原件 · P.' + e.page, ...citations].join(' · ');
  }
  const pdf = card.brochureUrl?.startsWith('/api/') ? '本地已存档样册原件' : card.brochureUrl ? (knownSpec(card.brochureTitle) || '官方技术手册 PDF') : undefined;
  const fireCite =
    card.fireEvidence === 'cited'
      ? knownSpec(card.fireCite) || (knownSpec(card.fireStandard) ? `${card.fireStandard} 已核出处` : '已核防火检测出处')
      : undefined;
  const slipCite = card.slipEvidence === 'cited' ? knownSpec(card.slipCite) : undefined;
  const merged = [pdf, fireCite, slipCite].filter(Boolean).join(' · ');
  return merged || undefined;
}

function formatBsddValue(card: NovaCard): string | undefined {
  const entries = Object.entries(card.bsddUris ?? {}).filter(([, uri]) => Boolean(uri));
  if (!entries.length) return undefined;
  return entries.map(([key]) => BSDD_KEY_LABELS[key] || `IFC 4.3 ${key}`).join(' · ');
}

export function compareSpecs(card: NovaCard, row?: SpatialRow) {
  const rawPackUnit = row?.packUnit ?? card.packUnit;
  const isNetVirtual = rawPackUnit === 'm²(净量)';
  const packSize = isNetVirtual ? card.packSizeM2 : (row?.packSize ?? card.packSizeM2);
  const packUnit = isNetVirtual ? knownSpec(card.packUnit) : knownSpec(rawPackUnit);
  const packaging = !hasSkuField(card, 'packSizeM2') ? undefined : packUnit && packSize != null && !packUnit.includes('m²')
    ? `${packSize} m²/${packUnit}` : packUnit;
  const join = (...values: (string | undefined)[]) => values.filter(Boolean).join(' · ') || '待核';
  const fire = hasSkuField(card, 'fireRating') ? knownSpec(card.fireRating)?.replace(/（模拟基准）$/, '') : undefined;
  const nrc = knownSpec(card.nrc);

  const packagingRow = {
    floor: { label: '箱规', value: join(packaging), field: 'packSizeM2' },
    wall: { label: '包装 / 涂布率', value: join(packaging, knownSpec(card.coverage)), field: packaging ? 'packSizeM2' : 'coverage' },
    ceiling: { label: '箱规 / 模数', value: join(packaging, comparedModule(card, row)), field: 'packSizeM2' },
  }[card.domain];
  const ratingRow = {
    floor: { label: '防滑 / 防火', value: join(hasSkuField(card, 'slipGrade') ? knownSpec(card.slipRating) : undefined, fire), field: 'fireRating' },
    wall: { label: '防火等级', value: join(fire), field: 'fireRating' },
    ceiling: { label: '吸声 NRC / 防火', value: join(nrc, fire), field: fire ? 'fireRating' : 'nrc' },
  }[card.domain];
  const rows = [packagingRow, { label: '厚度', value: join(hasSkuField(card, 'thickness') ? knownSpec(card.thickness) : undefined), field: 'thickness' }, ratingRow];
  const epdText = formatEpdValue(card);
  if (epdText) {
    rows.push({ label: '隐含碳 (A1-A3)', value: epdText, field: 'sourceUrl' });
  }
  const docText = isCategoryReference(card) ? undefined : formatDocCiteValue(card);
  if (docText) {
    rows.push({ label: '手册 / 检测依据', value: docText, field: 'brochureUrl' });
  }
  const bsddText = formatBsddValue(card);
  if (bsddText) {
    rows.push({ label: 'bSDD 标准属性', value: bsddText, field: 'bsddUris' });
  }
  return rows;
}

export function verdictSpecs(card: NovaCard, row?: SpatialRow): string {
  const fire = hasSkuField(card, 'fireRating') ? knownSpec(card.fireRating)?.replace(/（模拟基准）$/, '') : undefined;
  const epd = card.epdGwpA1A3 != null ? `A1–A3 ${Number(card.epdGwpA1A3).toFixed(1)} kgCO₂e` : undefined;
  if (card.domain === 'floor') return [hasSkuField(card, 'slipGrade') ? knownSpec(card.slipRating) : undefined, fire, epd].filter(Boolean).join(' · ');
  if (card.domain === 'wall') {
    const coverage = knownSpec(card.coverage);
    return [coverage && `涂布率 ${coverage}`, fire, epd].filter(Boolean).join(' · ');
  }
  const moduleSize = comparedModule(card, row);
  const nrc = knownSpec(card.nrc);
  return [moduleSize && `模数 ${moduleSize}`, nrc && `NRC ${nrc}`, fire, epd].filter(Boolean).join(' · ');
}

export async function inlineSwatch(card: NovaCard) {
  try {
    if (!card.imageUrl) throw new Error('无小样图片');
    const response = await fetch(card.imageUrl, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('小样读取失败');
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) throw new Error('小样格式无效');
    const uri = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reader.onabort = reject;
      reader.readAsDataURL(blob);
    });
    const image = new Image();
    image.src = uri;
    await image.decode();
    if (!image.naturalWidth) throw new Error('小样为空');
    return { uri, fallback: false };
  } catch {
    const color = /^#[\da-f]{6}$/i.test(card.color) ? card.color : '#9099AF';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="180" viewBox="0 0 360 180"><defs><pattern id="grain" width="29" height="23" patternUnits="userSpaceOnUse"><circle cx="4" cy="5" r="1" fill="#fff" opacity=".28"/><circle cx="22" cy="12" r=".7" opacity=".2"/><path d="M7 19l6-2" stroke="#fff" opacity=".18"/></pattern></defs><path fill="${color}" d="M0 0h360v180H0z"/><path fill="url(#grain)" d="M0 0h360v180H0z"/></svg>`;
    return { uri: `data:image/svg+xml;base64,${btoa(svg)}`, fallback: true };
  }
}

function provenancePills(card: NovaCard, isAnchorEstimated = false): string {
  const fields = Object.values(card.provenance ?? {});
  const pills: Array<[string, string]> = [];
  if (card.sourceKind === 'team_private') pills.push(['green', '团队私有库']);
  else if (fields.some(p => p.state === 'vision') || card.sourceKind === 'intake') pills.push(['green', '图中识别']);
  if (card.sourceKind === 'pdf_knowledge') pills.push(['blue', '官方手册库']);
  else if (card.sourceKind === 'open_epd') pills.push(['blue', 'EPD 开放库']);
  else if (fields.some(p => p.state === 'researched')) pills.push(['blue', '联网补全']);
  else if (card.sourceKind === 'official_catalog' || card.sourceKind === 'study_frozen') pills.push(['blue', '品牌目录']);
  else if (card.sourceKind === 'wall_library') pills.push(['blue', '通用构造项']);
  if (!isCategoryReference(card) && card.fireEvidence === 'cited') pills.push(['green', '防火出处已核']);
  if (isAnchorEstimated) pills.push(['amber', '锚点补齐预估']);
  else if (fields.some(p => p.state === 'pending')) pills.push(['amber', '待补充']);
  if (!pills.length) pills.push(['amber', card.unitPrice == null ? '待填单价' : '内置示例']);
  return pills.map(([tone, label]) => `<span class="pill ${tone}">● ${label}</span>`).join(' ');
}

function sourceLinks(card: NovaCard, row: SpatialRow | undefined): string {
  if (isCategoryReference(card)) return '同类参考，非本型号实测';
  const links = new Map<string, string>();
  const bsddLinks = Object.entries(card.bsddUris ?? {}).map(([key, url]) => ({
    url,
    title: `bSDD ${BSDD_KEY_LABELS[key] || `IFC 4.3 ${key}`}`,
  }));
  const extra: Array<{ url?: string | null; title: string }> = [
    ...(card.brochureUrl ? [{ url: card.brochureUrl, title: card.brochureTitle || '官方手册 PDF' }] : []),
    ...(card.fireEvidence === 'cited' && card.fireCiteUrl
      ? [{ url: card.fireCiteUrl, title: '防火检测依据' }]
      : []),
    ...(card.priceAnchor?.sourceUrl
      ? [{ url: card.priceAnchor.sourceUrl, title: '价格锚点来源' }]
      : []),
    ...(card.priceSourceUrl
      ? [{ url: card.priceSourceUrl, title: '市场报价来源' }]
      : []),
    ...(card.sourceKind === 'open_epd' && card.sourceUrl
      ? [{ url: card.sourceUrl, title: 'EN 15804 EPD 数据集' }]
      : []),
    ...card.sources,
    { url: card.sourceUrl, title: '材料来源' },
    { url: row?.source, title: '来源资料' },
    ...bsddLinks,
  ];
  for (const { url, title } of extra) {
    if (url?.startsWith('/api/') && (url === card.brochureUrl || url === card.sourceUrl)) {
      const archive = new URL(url, window.location.origin);
      if (archive.origin === window.location.origin && archive.pathname.startsWith('/api/')) {
        const pages = card.pdfEvidence && new Set([card.pdfEvidence.page, ...Object.values(card.pdfEvidence.fieldCitations).map(c => c.page)]);
        if (pages) {
          for (const page of pages) links.set(archive.href + '#page=' + page, '本地已存档样册原件 · P.' + page);
        } else links.set(archive.href, '本地已存档样册原件（需访问原 Materia 工作区）');
      }
    }
    if (url && /^https?:\/\//i.test(url) && !links.has(url)) links.set(url, title);
  }
  return [...links]
    .map(([url, title]) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(title)} ↗</a>`)
    .join(' ');
}

function renderSpectrumHtml(
  card: NovaCard,
  regionFactor: number,
  costLens: CostLensId,
  usedAnchorRow = false,
): { barHtml: string; summaryText: string; scopeFlags: string } {
  const pa = card.priceAnchor ?? fallbackAnchorFor(card);
  const cal = resolveCalibratedAnchor(pa, regionFactor, costLens);
  const includeAddonFlag =
    costLens === 'installed_ref' && cal && cal.addonM2 > 0 && (card.unitPrice == null || usedAnchorRow);
  const flags = [
    includeAddonFlag ? `含辅工参考 +¥${cal.addonM2}/m²` : '',
    pa.scope === 'with_subframe' ? '含配套龙骨系统' : '',
    pa.taxMode === 'excluded' ? '市政除税口径' : '',
  ].filter(Boolean);
  const scopeFlags = flags.join(' · ');
  if (card.unitPrice != null) {
    const isDemo = card.sourceKind === 'study_mock' || card.sourceKind === 'wall_library';
    return {
      barHtml: '',
      summaryText: isDemo ? '示例参考单价（已计入）' : '已按确认单价计入',
      scopeFlags,
    };
  }
  if (!cal) {
    return { barHtml: '', summaryText: '待核定', scopeFlags };
  }
  const span = Math.max(1, cal.highM2 - cal.lowM2);
  const rawPct = cal.highM2 > cal.lowM2 ? ((cal.anchorM2 - cal.lowM2) / span) * 100 : 50;
  const pct = Math.max(8, Math.min(92, rawPct));
  const tone =
    cal.anchorTier === 'sku_verified' || cal.anchorTier === 'sku_converted'
      ? 'verified'
      : cal.anchorTier === 'market_quote' || cal.anchorTier === 'gov_info'
        ? 'evidenced'
        : 'baseline';
  const rangeStr =
    Math.round(cal.lowM2) === Math.round(cal.highM2)
      ? `≈ ¥${Math.round(cal.anchorM2)}/m²`
      : `¥${Math.round(cal.lowM2)}–${Math.round(cal.highM2)}/m²`;
  const summaryParts = [
    `${rangeStr}（基准 ¥${cal.anchorM2}/m²）`,
    pa.formulaNote || '',
    scopeFlags,
  ].filter(Boolean);
  const barHtml = `<div class="spectrum ${tone}">
    <div class="sp-head"><span>${escapeHtml(cal.basisLabel)}</span><span>${escapeHtml(rangeStr)}</span></div>
    <div class="sp-track"><span class="sp-fill" style="width:${pct.toFixed(1)}%"></span><i class="sp-dot" style="left:${pct.toFixed(1)}%"></i></div>
    ${pa.formulaNote ? `<small class="sp-note">${escapeHtml(pa.formulaNote)}</small>` : ''}
  </div>`;
  return { barHtml, summaryText: summaryParts.join(' · '), scopeFlags };
}

const boardStyles = `
  :root{color:#17213b;background:#e7ebf3;font:14px/1.5 "Inter","Microsoft YaHei",sans-serif}
  *{box-sizing:border-box}
  body{margin:0}
  main{max-width:1260px;margin:auto;padding:28px}
  header{background:#0e2df2;color:white;padding:22px 26px}
  h1,h2,h3,p,dl,dd{margin:0}
  h1{font-size:clamp(24px,4vw,38px);line-height:1.2;margin:4px 0 10px;overflow-wrap:anywhere}
  h2{font-size:16px}
  header p{display:flex;flex-wrap:wrap;gap:6px 18px;font-size:13px}
  .summary,.verdict{margin-top:13px;padding:14px 16px;background:#fff}
  .summary dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px 14px;margin-top:6px}
  .summary dt,article dt,.spec{color:#525e72;font-size:12px}
  .summary dd,.purchase,.delta,.sp-head{font-variant-numeric:tabular-nums}
  .summary dd{font-weight:600}
  .summary small{display:block;color:#525e72;font-size:11px}
  .verdict{border-top:2px solid #0e2df2;display:grid;grid-template-columns:auto 1fr;gap:14px}
  .verdict strong,.purchase,.delta{color:#0e2df2}
  .cards{display:grid;grid-template-columns:repeat(var(--card-count),minmax(0,1fr));gap:12px;margin-top:13px}
  article{background:#fff;border:1px solid #b8c4df;padding:13px;overflow-wrap:anywhere;display:flex;flex-direction:column}
  article img{width:100%;height:102px;display:block;object-fit:cover;margin:7px 0 9px}
  h3{font-size:1.12em;line-height:1.3}
  .role{color:#0e2df2;font-weight:700;font-size:12px}
  .purchase{font-size:1.5em;font-weight:650;line-height:1.2;margin:9px 0 3px;display:flex;align-items:center;flex-wrap:wrap;gap:6px}
  .est-tag{font-size:11px;font-weight:600;padding:1px 6px;border-radius:4px;background:#fff4db;color:#854d0e;border:1px solid #f0d08a}
  .delta{font-size:12px;margin:5px 0}
  .spectrum{margin:6px 0 8px;padding:6px 8px;background:#f5f7fb;border:1px solid #d5deee;border-radius:5px}
  .sp-head{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:#33415c}
  .sp-track{position:relative;height:4px;border-radius:99px;background:#dce4f2;margin-top:4px}
  .sp-fill{display:block;height:100%;border-radius:99px;background:#7b8ba8}
  .spectrum.verified .sp-fill,.spectrum.evidenced .sp-fill{background:#0e2df2}
  .sp-dot{position:absolute;top:50%;width:7px;height:7px;border-radius:99px;transform:translate(-50%,-50%);background:#17213b;border:1.5px solid #fff}
  .spectrum.verified .sp-dot,.spectrum.evidenced .sp-dot{background:#0e2df2}
  .sp-note{display:block;margin-top:3px;font-size:10.5px;color:#525e72}
  article dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 9px;border-top:1px solid #d5deee;padding:8px 0;margin-top:auto}
  article dd{font-size:12.5px}
  .pill{display:inline-block;padding:1px 5px;font-size:11px;white-space:nowrap;margin-bottom:3px}
  .green{color:#106445;background:#e1f5ea}.blue{color:#0e2df2;background:#e7ecff}.amber{color:#854d0e;background:#fff1d3}
  .links{margin-top:4px;display:flex;flex-wrap:wrap;gap:3px 8px}
  a{color:#0e2df2;font-size:11px}
  @media screen and (max-width:780px){main{padding:14px}.cards{grid-template-columns:repeat(min(2,var(--card-count)),minmax(0,1fr))}}
  @media screen and (max-width:460px){.cards,.verdict{grid-template-columns:1fr}}
  @page { size: A4 landscape; margin: 12mm; }
  @media print {
    :root{background:#fff;font-size:11.5px;print-color-adjust:exact;-webkit-print-color-adjust:exact}
    main{max-width:none;padding:0}
    header{padding:11px 15px}
    h1{font-size:24px}
    .summary,.verdict,article{break-inside:avoid}
    .summary,.verdict{padding:7px 9px;margin-top:6px}
    .summary dl{grid-template-columns:repeat(auto-fit,minmax(80px,1fr))}
    .cards{gap:8px;margin-top:8px}
    article{padding:8px}
    article img{height:68px}
  }
`;

export async function buildEvidenceBoard(
  engine: AuroraEngine, zoneName: string, domain: MaterialSurface,
): Promise<string> {
  const { compareCandidates, compareCurrent, spatial, source } = engine;
  if (!engine.zone || !compareCandidates.length) throw new Error('请先选择有比选材料的分区。');
  const entries = compareCandidates.map(card => {
    const purchase = engine.comparePurchase(card);
    const pRows = purchase?.rows ?? [];
    const isAnchorEstimated = Boolean(
      engine.anchorFillEnabled &&
      ((card.unitPrice == null && purchase?.row?.unitPrice != null) ||
        pRows.some(r => r.source?.startsWith('锚点预估'))),
    );
    return {
      card,
      row: purchase?.row,
      rows: pRows,
      isAnchorEstimated,
      amount: purchase?.total == null ? null : cents(purchase.total),
    };
  });
  const anyAnchorUsed = entries.some(entry => entry.isAnchorEstimated);
  const anyBsdd = entries.some(entry => Object.keys(entry.card.bsddUris ?? {}).length > 0);
  const base = entries.find(entry => entry.card.id === compareCurrent?.id)?.amount ?? null;
  const priced = entries.filter(entry => entry.amount != null);
  const lowest = priced.reduce<typeof entries[number] | undefined>((best, entry) =>
    !best || entry.amount! < best.amount! ? entry : best, undefined);
  const recommended = lowest && lowest.card.id !== compareCurrent?.id &&
    (base == null || lowest.amount! < base) ? lowest : undefined;
  const hasPending = priced.length < entries.length;
  const verdictEntry = recommended ?? entries.find(entry => entry.card.id === compareCurrent?.id && entry.amount != null);
  const detail = verdictEntry ? verdictSpecs(verdictEntry.card, verdictEntry.row) : '';
  const anchorCaveat = anyAnchorUsed ? '含基准价格锚点补齐预估，正式采购前请以封样实价复核。' : '';
  const verdict = verdictEntry?.amount == null ? '材料或工程量待确认，暂无法比较本区采购成本。'
    : [
      `「${verdictEntry.card.name}」本区采购测算 ${formatCny(verdictEntry.amount)}。`,
      recommended && base != null ? `较当前方案可节省 ${formatCny(base - verdictEntry.amount)}。`
        : priced.length > 1 ? '该金额为已计价方案中的最低值。' : '目前仅此方案有可比较的金额。',
      detail, hasPending ? '待补项未参与排序。' : '', anchorCaveat,
    ].filter(Boolean).join(' ');
  const risk = verdictEntry?.card.matchGaps?.length
    ? '风险提示 · ' + verdictEntry.card.matchGaps.join('、') : '';

  const boardCosts = [
    ...(['floor', 'wall', 'ceiling', 'detail'] as const).map(key => ({
      label: key === 'detail' ? '构造节点' : SURFACE_NAMES[key], value: spatial.surfaces[key],
    })),
    ...(engine.spatialConfig.labor.enabled ? [{ label: '人工辅料', value: spatial.layers.labor }] : []),
    { label: '全屋总造价', value: spatial },
  ].map(({ label, value }) => {
    const note = value.incompleteCount
      ? (value.unpricedCount ? `含 ${value.unpricedCount} 项待补价` : '费用待确认')
      : (label === '全屋总造价' && engine.anchorFillEnabled && engine.anchorFilledCount > 0
        ? `含 ${engine.anchorFilledCount} 项锚点补齐预估`
        : '');
    return `<div><dt>${label}</dt><dd>${formatSubtotal(value)}</dd>${note ? `<small>${escapeHtml(note)}</small>` : ''}</div>`;
  }).join('');

  const cards = await Promise.all(entries.map(async (entry) => {
    const { card, row, amount, isAnchorEstimated } = entry;
    const current = card.id === compareCurrent?.id;
    const delta = base != null && amount != null ? amount - base : null;
    const role = current ? '当前方案' : entry === recommended ? '本区采购成本较低'
      : card.sourceKind === 'intake' && engine.pinned.includes(card.id) ? '新入库小样' : '备选方案';
    const pack = row?.packUnit ?? card.packUnit;
    const isNetVirtual = pack === 'm²(净量)';
    const price = row?.unitPrice == null
      ? '待补实价'
      : `${isAnchorEstimated ? '≈ ' : ''}${fmtUnitPrice(row.unitPrice, row.priceUnit === 'pack' ? pack : row.priceUnit === 'm2' ? 'm²' : 'm')}`;
    const packSummary = isNetVirtual && row?.purchaseQuantity != null
      ? `按净量预估 ${Number(row.purchaseQuantity).toFixed(2)} m²`
      : row?.packCount == null
        ? '包装待确认'
        : `${row.packCount} ${pack}`;
    const pa = card.priceAnchor ?? fallbackAnchorFor(card);
    const cal = resolveCalibratedAnchor(pa, engine.regionFactor, engine.costLens);
    const spectrum = renderSpectrumHtml(card, engine.regionFactor, engine.costLens, isAnchorEstimated);
    const priceBasisValue = isAnchorEstimated
      ? ['锚点补齐预估', cal?.basisLabel, spectrum.scopeFlags].filter(Boolean).join(' · ')
      : row?.unitPrice == null
        ? ['待补实价', cal ? `参考${cal.basisLabel}` : '', spectrum.scopeFlags].filter(Boolean).join(' · ')
        : [row?.priceTier ? PRICE_TIER_LABEL[row.priceTier] : card.priceBasis, spectrum.scopeFlags].filter(Boolean).join(' · ');

    const baseSpecs = compareSpecs(card, row);
    const hasEpdRow = baseSpecs.some(s => s.label === '隐含碳 (A1-A3)');
    const hasDocRow = baseSpecs.some(s => s.label === '手册 / 检测依据');
    const hasBsddRow = baseSpecs.some(s => s.label === 'bSDD 标准属性');
    const specs = [
      ...baseSpecs,
      ...(!hasEpdRow ? [{ label: '隐含碳 (A1-A3)', value: '暂无公开 EPD' }] : []),
      ...(!hasDocRow ? [{ label: '手册 / 检测依据', value: '待上传封样检测页' }] : []),
      ...(anyBsdd && !hasBsddRow ? [{ label: 'bSDD 标准属性', value: '未绑定 IFC 4.3 URI' }] : []),
      { label: '价格锚点区间', value: spectrum.summaryText },
      { label: '价格口径', value: priceBasisValue },
    ];
    const linksHtml = sourceLinks(card, row);
    const swatch = await inlineSwatch(card);
    return `<article>
      <span class="role">${role}</span>
      <img src="${escapeHtml(swatch.uri)}" alt="${escapeHtml(card.name)}">
      ${swatch.fallback ? '<small>色块预览回退（实物小样未嵌入）</small>' : ''}
      <h3>${escapeHtml(card.name)}</h3><p class="spec">${escapeHtml(`${card.brand} · ${hasSkuField(card, 'spec') ? card.spec : '待核'}`)}</p>
      <div class="purchase"><span>${amount == null ? row?.unitPrice == null ? '待补实价' : '费用待确认' : formatCny(amount)}</span>${
        isAnchorEstimated ? '<span class="est-tag">锚点预估</span>' : ''
      }</div>
      <p>${isNetVirtual ? '工程测算' : '整包装实买'} · ${escapeHtml(packSummary)} · ${escapeHtml(price)}</p>
      ${entry.rows.length > 1 ? `<p class="spec">含双拼副材 ${entry.rows.filter(part => part !== row)
        .map(part => escapeHtml(`${part.name} · ${part.packCount ?? '待确认'} ${part.packUnit ?? ''}`)).join(' / ')}</p>` : ''}
      <p class="delta">${current ? '差额基准' : delta == null ? '差额待确认' : delta === 0n ? '与当前方案同价'
        : `${delta < 0n ? '省' : '多'} ${formatCny(delta < 0n ? -delta : delta)}`}</p>
      ${spectrum.barHtml}
      <dl>${specs.map(({ label, value }) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value || '待确认')}</dd>`).join('')}</dl>
      <div>${provenancePills(card, isAnchorEstimated)}</div>
      ${linksHtml ? `<div class="links">${linksHtml}</div>` : ''}
    </article>`;
  }));

  const net = spatial.rooms[engine.selectedId]?.[domain];
  const waste = domain === 'floor' ? engine.wasteRate
    : engine.spatialCatalog[domain].find(spec => spec.id === compareCurrent?.id)?.wasteRate;
  const boundary = source?.cost_boundary === 'landed' ? '含税运'
    : source?.cost_boundary === 'installed' ? '含税运及施工' : '仅材料（按报价税率口径）';
  const regionMeta = engine.regionOptions.find(r => r.id === engine.regionId);
  const regionLabel = regionMeta ? `${regionMeta.label} (${regionMeta.factor.toFixed(2)}×)` : `系数 ${engine.regionFactor.toFixed(2)}×`;
  const lensLabel = engine.costLens === 'installed_ref' ? '含典型辅工参考' : '主材裸价口径';
  const anchorModeLabel = engine.anchorFillEnabled
    ? `锚点补齐已开启${engine.anchorFilledCount > 0 ? ` (+${engine.anchorFilledCount}项)` : ''}`
    : '仅计入已核实价';
  const title = `${engine.studyName} · ${engine.zone.name || zoneName}`;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
  <title>${escapeHtml(title)} · 甲方比选汇报板</title><style>${boardStyles}</style></head>
<body><main>
  <header><span>MATERIA · 材研 — 甲方比选汇报板</span><h1>${escapeHtml(title)}</h1>
    <p><span>${SURFACE_NAMES[domain]}</span><span>净面积 ${net == null ? '待确认' : `${Number(net).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} m²`}</span>
    <span>损耗率 ${waste == null ? '待确认' : `${(Number(waste) * 100).toLocaleString('zh-CN', { maximumFractionDigits: 4 })}%`}</span>
    <span>${boundary}</span><span>区域校准：${escapeHtml(regionLabel)} · ${lensLabel}</span><span>${escapeHtml(anchorModeLabel)}</span><span>导出 ${escapeHtml(new Date().toLocaleString('zh-CN'))}</span></p>
  </header>
  <section class="summary"><h2>全屋费用概览</h2><dl>${boardCosts}</dl></section>
  <section class="verdict"><strong>本区采购成本比较</strong><div><p>${escapeHtml(verdict)}</p>${risk ? `<p class="amber">${escapeHtml(risk)}</p>` : ''}</div></section>
  <section class="cards" aria-label="材料采购对比" style="--card-count:${cards.length}">${cards.join('')}</section>
</main></body></html>`;
}

import type { FrozenReport } from './frozenReports';

/** Pure delivery view: all prices, eligibility and marginal costs come from the frozen payload. */
export function buildFrozenEvidenceBoard(report: FrozenReport, origin = ''): string {
  const esc = (v: unknown) => escapeHtml(String(v ?? '待核'));
  const amount = (v: string | null) => v == null ? '待核' : '¥' + v;
  const delta = (v: string | null) => v == null ? '待核' : /^-?0(?:\.0+)?$/.test(v) ? '持平 ¥0.00' :
    v.startsWith('-') ? '节省 ¥' + v.slice(1) : '增加 ¥' + v;
  const status: Record<string, string> = { unpriced: '缺少有效报价', range_only: '仅参考区间（不入总账）', pack_pending: '包装待核',
    quantity_pending: '计量待确认', boundary_pending: '税运或安装费用待核' };
  const entries = report.candidates;
  type Entry = typeof entries[number];
  const levels = {public_cited: '公开引用', private_archive: '团队私有样册', internal_review_only: '仅供内部复核'};
  function evidence(entry: Entry) {
    return entry.card.evidence.filter(e => report.includeInternalReview || e.level !== 'internal_review_only').map(e => {
      let href = '';
      if (e.url && (e.level !== 'private_archive' || report.includePrivateLinks)) {
        try {
          const link = origin ? new URL(e.url, origin) : new URL(e.url);
          if (['https:', 'http:'].includes(link.protocol) && (e.level !== 'private_archive' || link.origin === origin))
            href = link.href;
        } catch { /* Keep the citation text when a link cannot be opened. */ }
      }
      const label = esc(e.label) + (e.page ? ' · P.' + esc(e.page) : '');
      return '<li data-level="' + e.level + '"><b>' + levels[e.level] + '</b> · ' +
        (href ? '<a rel="noopener noreferrer" target="_blank" href="' + esc(href) + '">' + label + '</a>' : label) +
        (e.snippet ? '<q>' + esc(e.snippet) + '</q>' : '') + '</li>';
    }).join('');
  }
  const specs = (c: Entry) => [c.card.sku, c.card.spec, c.card.thickness, c.card.fireRating, c.card.slipRating]
    .filter(Boolean).map(esc).join(' · ');
  const packs = (c: Entry) => c.zonePurchase.rows.map(r =>
    esc(r.name) + ' · ' + (r.packCount != null ? esc(r.packCount) + ' ' + esc(r.packUnit) + ' / ' : '') +
    esc(r.purchaseQuantity) + ' m²' + (r.packUnit === 'm²(净量)' ? '（净量）' : '')).join('<br>') || '无采购量';
  const total = (c: Entry) => c.projectOutcome.total == null
    ? '待核 · 已知小计 ' + esc(amount(c.projectOutcome.knownSubtotal)) + '（' + esc(c.projectOutcome.missingCount) + ' 项待补）'
    : esc(amount(c.projectOutcome.total));
  const zoneCostText = (c: Entry) => {
    const zp = c.zonePurchase;
    if (zp.amount != null) return esc(amount(zp.amount));
    const parts: string[] = [];
    if (zp.rangeAmountLow && zp.rangeAmountHigh) {
      parts.push(`参考区间 ¥${esc(zp.rangeAmountLow)}–¥${esc(zp.rangeAmountHigh)}`);
    } else {
      parts.push('待核');
    }
    if (zp.scenarioEstimate?.amount) {
      parts.push(`情景推演 ≈ ¥${esc(zp.scenarioEstimate.amount)}`);
    }
    return parts.join(' · ');
  };
  const rows: [string, (c: Entry) => string][] = [
    ['本区采购量', packs], ['本区采购测算', zoneCostText],
    ['本区相对当前差额', c => esc(delta(c.zonePurchase.deltaVsCurrent))], ['换材后全屋总计', total],
    ['全屋实际增减', c => esc(delta(c.projectOutcome.deltaVsCurrent))], ['跨区拼箱说明', c => esc(c.sharedSkuNote || '—')],
  ];
  const card = (c: Entry) => '<article><small>' + (c.isCurrent ? '当前在用' : '替换候选') + '</small><h2>' +
    esc(c.card.name) + '</h2><p>' + specs(c) + '</p><p>单价 ' + (c.card.unitPrice == null ? '待核' :
      '¥' + esc(c.card.unitPrice) + '/' + (c.card.quoteEligibility.priceUnit === 'pack' ? '包' : 'm²')) + '</p>' +
    (c.zonePurchase.includesAnchor ? '<p>锚点预估 · ' + esc(c.card.priceAnchor.basisLabel) + '</p>' : '') +
    (c.zonePurchase.missingReasons.length ? '<p>' + [...new Set(c.zonePurchase.missingReasons.map(s => status[s] ?? s))].map(esc).join(' · ') + '</p>' : '') +
    '<dl>' + rows.slice(0, 5).map(([title, val]) => '<dt>' + title + '</dt><dd>' + val(c) + '</dd>').join('') +
    '</dl>' + (c.sharedSkuNote ? '<aside>' + esc(c.sharedSkuNote) + '</aside>' : '') +
    '<ul>' + evidence(c) + '</ul></article>';
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + esc(report.title) + ' · ' + esc(report.reportId) + '</title><style>' +
    '*{box-sizing:border-box}body{margin:0;color:#17191c;background:white;font:15px/1.55 system-ui,sans-serif;font-variant-numeric:tabular-nums}' +
    'main{max-width:1280px;margin:auto;padding:clamp(14px,3vw,38px);overflow-wrap:anywhere}header{border-block:4px solid;padding:12px 0}h1,h2,p{margin:.3em 0}' +
    '.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:16px;margin:18px 0}article{border-top:2px solid;padding-top:10px}' +
    'dl{display:grid;grid-template-columns:auto 1fr;gap:4px 8px}dd{margin:0;text-align:right}aside{border-inline-start:3px solid;padding:5px 9px;font-weight:650}' +
    'ul{padding-inline-start:18px}a{color:#163e89}q{display:block}.matrix{overflow:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;border-top:1px solid;padding:6px}th{min-width:8em}' +
    '@page{size:A4 landscape;margin:12mm}@media print{main{padding:0}article,tr{break-inside:avoid}.matrix{overflow:visible}.cards{grid-template-columns:repeat(' +
    entries.length + ',minmax(0,1fr))}body{font-size:10pt}}</style><main><header><b>已冻结汇报 · ' + esc(report.reportId) +
    ' · v' + esc(report.studyRevision) + '</b><h1>' + esc(report.title) + '</h1><p>' + esc(report.zoneName) + ' / ' +
    esc(SURFACE_NAMES[report.surface]) + ' · ' + esc(report.regionLabel) + ' × ' + esc(report.regionFactor) + ' · ' +
    (report.costLens === 'material_only' ? '纯主材' : '含辅工参考') + ' · 锚点补齐' + (report.anchorFillEnabled ? '开启' : '关闭') +
    '</p><p>估算基准日 ' + esc(report.asOf) + ' · 冻结于 ' + esc(report.createdAt) + ' · SHA-256 ' +
    esc(report.contentSha256.slice(0, 16)) + '</p></header><section class="cards">' + entries.map(card).join('') +
    '</section><div class="matrix"><table><caption>采购比选矩阵</caption><thead><tr><th>口径</th>' +
    entries.map(c => '<th scope="col">' + esc(c.card.name) + '</th>').join('') + '</tr></thead><tbody>' +
    rows.map(([title, val]) => '<tr><th scope="row">' + title + '</th>' + entries.map(c => '<td>' + val(c) + '</td>').join('') +
    '</tr>').join('') + '</tbody></table></div></main></html>';
}
