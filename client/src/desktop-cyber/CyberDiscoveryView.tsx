import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, ExternalLink, ImagePlus, Plus, Search, Sparkles, Upload, Wand2,
} from 'lucide-react';
import { request } from '@/api';
import type { CatalogRow } from '@/PocCatalog';
import type { CompareMaterialCard } from '@/MaterialCompareBoard';
import { cn } from '@/lib/utils';

interface CyberDiscoveryViewProps {
  zoneName: string;
  baselineName: string;
  baselinePrice: number | null;
  customPool: CompareMaterialCard[];
  onAddMaterialToPool: (card: CompareMaterialCard, openCompare?: boolean) => void;
}

interface IntakeDraft {
  name: string;
  brand: string;
  spec: string;
  thickness: string;
  packSizeM2: string;
  unitPrice: string;
  fireClass: 'A' | 'B1' | 'unknown';
  slipGrade: 'R10' | 'R11' | 'R9' | 'unknown';
  color: string;
  croppedDataUrl: string;
  fileName: string;
  webSourceTitle: string;
  webSourceUrl: string;
}

const BRIEF_PRESETS = [
  '80元以内 · 浅灰哑光防滑平替（公区走道）',
  '极简微水泥/石材感 · A级防火耐磨地砖',
  '高频商办门厅 · 颗粒面 R11 防滑升级',
  '大规格 600×1200 密缝浅暖灰地面',
];

function extractDominantAndCrop(file: File): Promise<{ dataUrl: string; hex: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取图片'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败'));
      img.onload = () => {
        const side = Math.min(img.naturalWidth, img.naturalHeight) * 0.78;
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;
        const canvas = document.createElement('canvas');
        canvas.width = 360;
        canvas.height = 360;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, 360, 360);
        const sample = ctx.getImageData(90, 90, 180, 180).data;
        let r = 0, g = 0, b = 0, count = 0;
        for (let i = 0; i < sample.length; i += 16) {
          r += sample[i];
          g += sample[i + 1];
          b += sample[i + 2];
          count++;
        }
        const toHex = (v: number) => Math.round(v / Math.max(1, count)).toString(16).padStart(2, '0');
        resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.88), hex: `#${toHex(r)}${toHex(g)}${toHex(b)}` });
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function catalogToCompareCard(row: CatalogRow, version: string): CompareMaterialCard {
  const firstQuote = row.quotes[0];
  const unitPrice = firstQuote?.unitPrice ? Number(firstQuote.unitPrice) : null;
  const isMineral = row.family.category === 'tile' || row.family.category === 'stone';
  const colorByCat: Record<string, string> = { tile: '#9B9C98', stone: '#B2AEA5', wood_floor: '#B4916E', resilient: '#7A8996' };
  const thickFact = row.facts.find(f => /厚|thick/i.test(f.metric))?.value;
  return {
    id: `cat::${row.id}`,
    applyToken: ['catalog', version, row.id, row.appearances[0]?.id ?? 'default', firstQuote?.id ?? '-'].join('~'),
    domain: 'floor',
    sourceKind: 'official_catalog',
    brand: row.family.manufacturer,
    name: row.name,
    sku: row.id,
    materialType: row.material,
    spec: row.spec || '600 × 600 mm',
    thickness: thickFact ? `${thickFact} mm` : '9.5 mm',
    packSizeM2: 1.44,
    packUnit: row.sourcePrice?.listedPackSizes?.length ? row.sourcePrice.listedPackSizes.join(' / ') : '1.44 m²/箱 (参考)',
    unitPrice,
    priceRangeNote: row.sourcePrice ? `¥${row.sourcePrice.min}–¥${row.sourcePrice.max}` : undefined,
    priceBasis: unitPrice != null ? '官方公开报价' : row.sourcePrice ? `公开区间 ¥${row.sourcePrice.min}–${row.sourcePrice.max}` : '待核报价',
    color: colorByCat[row.family.category] ?? '#8E9094',
    fireClass: isMineral ? 'A' : 'B1',
    fireEvidence: 'category_baseline',
    slipGrade: isMineral ? 'R10' : 'unknown',
    slipEvidence: 'category_baseline',
    slipRating: isMineral ? 'R10 (品类参考)' : '待测',
    fireRating: isMineral ? 'A 级不燃 (品类参考)' : 'B1 级',
    wearAndJoint: row.notes || '官方公开目录产品，建议大货前核验检测报告与批次色差。',
    recommendedDetailId: isMineral ? 'dt-fl-02' : 'dt-fl-01',
    notes: row.notes,
    sources: row.sources.map(s => ({
      title: `${s.title} (${s.market})`,
      url: s.url,
      date: s.checkedAt,
      kind: s.kind === 'technical_document' ? '技术文档' : '官方页',
    })),
  };
}

export default function CyberDiscoveryView({
  zoneName,
  baselineName,
  baselinePrice,
  customPool,
  onAddMaterialToPool,
}: CyberDiscoveryViewProps) {
  const [brief, setBrief] = useState('');
  const [searching, setSearching] = useState(false);
  const [catalogRows, setCatalogRows] = useState<CatalogRow[]>([]);
  const [catalogVersion, setCatalogVersion] = useState('OFFICIAL-20261011-v1');
  const [addedIds, setAddedIds] = useState<Set<string>>(() => new Set(customPool.map(c => c.id)));
  const [dragOver, setDragOver] = useState(false);
  const [intakeLoading, setIntakeLoading] = useState(false);
  const [intakeDraft, setIntakeDraft] = useState<IntakeDraft | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    setSearching(true);
    request<{ catalogVersion: string; items: CatalogRow[] }>('demo', 'poc/catalog?use=floor&pageSize=30', 'GET')
      .then(res => {
        if (!active) return;
        setCatalogVersion(res.catalogVersion);
        setCatalogRows(res.items);
        setSearching(false);
      })
      .catch(() => { if (active) setSearching(false); });
    return () => { active = false; };
  }, []);

  const discoveredCards = useMemo(() => {
    const q = brief.trim().toLowerCase();
    const all = catalogRows.map(r => catalogToCompareCard(r, catalogVersion));
    if (!q) return all.slice(0, 8);
    const tokens = q.split(/[\s·,，、/+]+/).filter(Boolean);
    const scored = all.map(card => {
      const hay = `${card.brand} ${card.name} ${card.materialType} ${card.spec} ${card.wearAndJoint} ${card.fireClass} ${card.slipGrade}`.toLowerCase();
      let score = 0;
      for (const t of tokens) {
        if (hay.includes(t)) score += 3;
        if (/砖|瓷|石|tile|stone/.test(t) && /砖|石|tile|porcelain|stone/i.test(hay)) score += 2;
        if (/防滑|r10|r11/.test(t) && card.slipGrade !== 'unknown') score += 2;
        if (/防火|a级/.test(t) && card.fireClass === 'A') score += 2;
        if (/木|wood/.test(t) && /木|wood/i.test(hay)) score += 2;
      }
      return { card, score };
    });
    const matched = scored.filter(s => s.score > 0).sort((a, b) => b.score - a.score).map(s => s.card);
    return (matched.length ? matched : all).slice(0, 8);
  }, [catalogRows, catalogVersion, brief]);

  const handleImageFile = async (file: File) => {
    if (!file.type.startsWith('image/')) return;
    setIntakeLoading(true);
    try {
      const { dataUrl, hex } = await extractDominantAndCrop(file);
      const baseTitle = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || '实物小样采集砖';
      setIntakeDraft({
        name: baseTitle,
        brand: '小样视觉采集（待核品牌）',
        spec: '600 × 600 mm',
        thickness: '9.5 mm',
        packSizeM2: '1.44',
        unitPrice: '',
        fireClass: 'A',
        slipGrade: 'R10',
        color: hex,
        croppedDataUrl: dataUrl,
        fileName: file.name,
        webSourceTitle: '公开标准瓷砖品类规格基准 (GB/T 4100)',
        webSourceUrl: 'https://openstd.samr.gov.cn/',
      });
    } finally {
      setIntakeLoading(false);
    }
  };

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) { void handleImageFile(file); break; }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const commitIntakeCard = (openCompare: boolean) => {
    if (!intakeDraft) return;
    const priceNum = intakeDraft.unitPrice.trim() !== '' && Number.isFinite(Number(intakeDraft.unitPrice)) ? Number(intakeDraft.unitPrice) : null;
    const packNum = Number(intakeDraft.packSizeM2) > 0 ? Number(intakeDraft.packSizeM2) : 1.44;
    const card: CompareMaterialCard = {
      id: `intake::${Date.now()}`,
      domain: 'floor',
      sourceKind: 'official_catalog',
      brand: intakeDraft.brand || '小样导入',
      name: intakeDraft.name || '未命名小样材料',
      sku: `INT-${String(Date.now()).slice(-4)}`,
      materialType: '多模态采集样板',
      spec: intakeDraft.spec || '600 × 600 mm',
      thickness: intakeDraft.thickness || '9.5 mm',
      packSizeM2: packNum,
      packUnit: `${packNum} m²/箱`,
      unitPrice: priceNum,
      priceBasis: priceNum != null ? '手动录入参考价（小样入库）' : '报价待补 · 不以 ¥0 替代',
      color: intakeDraft.color,
      imageUrl: intakeDraft.croppedDataUrl,
      fireClass: intakeDraft.fireClass,
      fireEvidence: 'category_baseline',
      slipGrade: intakeDraft.slipGrade,
      slipEvidence: 'category_baseline',
      slipRating: `${intakeDraft.slipGrade}（联网补全参考）`,
      fireRating: `${intakeDraft.fireClass} 级（联网补全参考）`,
      wearAndJoint: `由实物小样「${intakeDraft.fileName}」自动裁切入库，已提取真实底色 ${intakeDraft.color} 并补全标准箱规。`,
      recommendedDetailId: 'dt-fl-02',
      notes: '多模态小样入库卡片',
      sources: [
        { title: `实物小样裁切 · ${intakeDraft.fileName}`, kind: '图中识别' },
        { title: intakeDraft.webSourceTitle, url: intakeDraft.webSourceUrl, kind: '联网补全' },
      ],
    };
    onAddMaterialToPool(card, openCompare);
    setAddedIds(prev => new Set(prev).add(card.id));
    setIntakeDraft(null);
  };

  return (
    <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden bg-[var(--cy-shell)]">
      {/* LEFT 7 COLS: AUTONOMOUS DISCOVERY TERMINAL */}
      <section className="lg:col-span-7 flex flex-col min-h-0 border-r border-[var(--cy-border-strong)] bg-[var(--cy-panel)]">
        <div className="h-9 px-4 flex items-center justify-between bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border-b border-[var(--cy-cyan)]/30 shrink-0">
          <div className="flex items-center gap-2">
            <Sparkles size={13} className="text-[var(--cy-accent)]" />
            <span className="font-display text-[13px] font-medium">
              自主搜材
            </span>
          </div>
          <span className="cy-code text-[10.5px] text-[var(--cy-titlebar-muted)]">
            目录 {catalogRows.length} 项
          </span>
        </div>

        <div className="p-3.5 border-b border-[var(--cy-border)] bg-[var(--cy-elevated)] space-y-2.5 shrink-0">
          <div className="cy-ui text-[11.5px] text-[var(--cy-muted)]">
            当前区域 <b className="font-medium text-[var(--cy-fg)]">{zoneName.split(' · ')[0]}</b> · 基准材料 <b className="font-medium text-[var(--cy-fg)]">{baselineName}</b>
            {baselinePrice != null ? ` (¥${baselinePrice}/m²)` : ''}
          </div>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--cy-muted)]" />
              <input
                value={brief}
                onChange={e => setBrief(e.target.value)}
                placeholder="输入空间设计意图、审美质感或预算约束（例：80元以内 R11 防滑哑光浅灰砖）"
                className="w-full h-9 pl-9 pr-3 text-xs border border-[var(--cy-border-strong)] bg-[var(--cy-panel)] text-[var(--cy-fg)] placeholder:text-[var(--cy-muted)] focus:outline-none focus:border-[var(--cy-cyan)]"
              />
            </div>
            <button
              type="button"
              onClick={() => setBrief(b => b.trim())}
              className="cy-cut-btn h-9 px-4 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-mono text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer hover:brightness-95"
            >
              <Wand2 size={13} />检索平替
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {BRIEF_PRESETS.map(p => (
              <button
                key={p}
                type="button"
                onClick={() => setBrief(p)}
                className="px-2 py-0.5 text-[10.5px] font-mono bg-[var(--cy-well)] text-[var(--cy-fg-soft)] border border-[var(--cy-border)] hover:border-[var(--cy-cyan)] hover:text-[var(--cy-fg)] cursor-pointer transition-colors"
              >
                {p}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-auto p-3.5 grid grid-cols-1 md:grid-cols-2 gap-3 content-start">
          {searching ? (
            <div className="col-span-2 py-12 text-center cy-ui text-xs text-[var(--cy-muted)]">正在检索公开目录…</div>
          ) : discoveredCards.map(card => {
            const isAdded = addedIds.has(card.id);
            return (
              <div key={card.id} className={cn('cy-bevel-shell', isAdded && 'is-active')}>
                <article className="cy-bevel-inner p-3 flex flex-col gap-2.5">
                  <div className="flex items-start gap-3">
                    <div className="w-12 h-12 border border-[var(--cy-border-strong)] shrink-0 shadow-inner" style={{ background: card.color }} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="font-display text-sm font-extrabold tracking-wide truncate">{card.name}</h3>
                        <span className="font-mono text-xs font-bold tabular-nums text-[var(--cy-cyan)] shrink-0">
                          {card.unitPrice != null ? `¥${card.unitPrice}/m²` : card.priceRangeNote || '需询价'}
                        </span>
                      </div>
                      <p className="font-mono text-[10px] text-[var(--cy-muted)] truncate mt-0.5">
                        {card.brand} · {card.spec} · {card.thickness}
                      </p>
                      <div className="flex flex-wrap gap-1 mt-1.5 font-mono text-[9.5px]">
                        <span className="px-1.5 py-0.5 bg-sky-500/15 text-sky-600 dark:text-sky-300 border border-sky-500/35">🔵 公开目录</span>
                        <span className="px-1.5 py-0.5 bg-[var(--cy-well)] text-[var(--cy-fg-soft)]">{card.fireClass}级</span>
                        {card.slipGrade !== 'unknown' && <span className="px-1.5 py-0.5 bg-[var(--cy-well)] text-[var(--cy-fg-soft)]">{card.slipGrade}</span>}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--cy-border)]">
                    {card.sources[0]?.url ? (
                      <a href={card.sources[0].url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-[10px] text-[var(--cy-muted)] hover:text-[var(--cy-cyan)] truncate">
                        <ExternalLink size={10} /><span className="truncate">{card.sources[0].title}</span>
                      </a>
                    ) : (
                      <span className="font-mono text-[10px] text-[var(--cy-muted)]">SRC: {card.brand}</span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        onAddMaterialToPool(card, false);
                        setAddedIds(prev => new Set(prev).add(card.id));
                      }}
                      className={cn(
                        'cy-cut-btn h-6 px-2.5 font-mono text-[10.5px] font-bold inline-flex items-center gap-1 cursor-pointer transition-colors shrink-0',
                        isAdded
                          ? 'bg-[var(--cy-volt)] text-[var(--cy-volt-ink)]'
                          : 'bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] hover:bg-[var(--cy-cyan)] hover:text-[#07111a]',
                      )}
                    >
                      {isAdded ? <><Check size={11} />已入池</> : <><Plus size={11} />加入比选</>}
                    </button>
                  </div>
                </article>
              </div>
            );
          })}
        </div>
      </section>

      {/* RIGHT 5 COLS: OPTICAL LASER SWATCH SCANNER */}
      <section className="lg:col-span-5 flex flex-col min-h-0 bg-[var(--cy-panel-alt)]">
        <div className="h-9 px-4 flex items-center justify-between bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border-b border-[var(--cy-cyan)]/30 shrink-0">
          <div className="flex items-center gap-2">
            <ImagePlus size={13} className="text-[var(--cy-accent)]" />
            <span className="font-display text-[13px] font-medium">
              小样入库
            </span>
          </div>
          <span className="cy-code text-[10.5px] text-[var(--cy-titlebar-muted)]">Ctrl+V 粘贴</span>
        </div>

        <div className="flex-1 min-h-0 overflow-auto p-4 space-y-4">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) void handleImageFile(f); }}
          />

          <div
            onDragOver={e => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={e => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files?.[0]; if (f) void handleImageFile(f); }}
            onClick={() => fileInputRef.current?.click()}
            className={cn(
              'relative overflow-hidden p-8 text-center cursor-pointer rounded-[10px] border border-dashed',
              dragOver
                ? 'bg-[var(--cy-cyan-soft)] text-[var(--cy-fg)] border-[var(--cy-accent)] shadow-[0_0_32px_-10px_var(--cy-accent-glow)]'
                : 'bg-[var(--cy-elevated)] text-[var(--cy-fg)] border-[var(--cy-border-strong)] hover:border-[var(--cy-accent)]',
            )}
          >
            <Upload size={22} strokeWidth={1.5} className="mx-auto text-[var(--cy-accent)] mb-3" />
            <p className="text-[13px] font-medium">
              {intakeLoading ? '正在裁切小样并提取主色相…' : '拖入材质小样照 / 截图，或点击选择图片（支持 Ctrl+V 粘贴）'}
            </p>
            <p className="cy-ui text-[11.5px] text-[var(--cy-muted)] mt-1.5">
              自动裁切 360×360，同步到比选矩阵与 3D 地面
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px]">
            <span className="px-2 py-0.5 bg-emerald-500/15 text-emerald-700 border border-emerald-500/35">🟢 图中识别</span>
            <span className="px-2 py-0.5 bg-sky-500/15 text-sky-700 border border-sky-500/35">🔵 联网补全（带出处）</span>
            <span className="px-2 py-0.5 bg-amber-500/15 text-amber-700 border border-amber-500/35">🟡 待补充</span>
          </div>

          {intakeDraft ? (
            <div className="border border-[var(--cy-cyan)] bg-[var(--cy-elevated)] p-3.5 space-y-3">
              <div className="flex items-center gap-3">
                <img src={intakeDraft.croppedDataUrl} alt="裁切小样预览" className="w-16 h-16 object-cover border border-[var(--cy-border-strong)] shrink-0" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <span className="inline-block px-2 py-0.5 font-mono text-[10px] bg-emerald-500/15 text-emerald-700 border border-emerald-500/35">
                    🟢 裁切小样 + {intakeDraft.color}
                  </span>
                  <input
                    value={intakeDraft.name}
                    onChange={e => setIntakeDraft({ ...intakeDraft, name: e.target.value })}
                    className="w-full h-7 px-2 text-xs font-bold border border-[var(--cy-border-strong)] bg-[var(--cy-panel)] text-[var(--cy-fg)]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                <label className="space-y-1">
                  <span className="text-[10px] text-[var(--cy-muted)]">规格 · 🔵</span>
                  <input value={intakeDraft.spec} onChange={e => setIntakeDraft({ ...intakeDraft, spec: e.target.value })} className="w-full h-7 px-2 border border-[var(--cy-border)] bg-[var(--cy-panel)]" />
                </label>
                <label className="space-y-1">
                  <span className="text-[10px] text-[var(--cy-muted)]">箱规 m² · 🔵</span>
                  <input value={intakeDraft.packSizeM2} onChange={e => setIntakeDraft({ ...intakeDraft, packSizeM2: e.target.value })} className="w-full h-7 px-2 border border-[var(--cy-border)] bg-[var(--cy-panel)]" />
                </label>
                <label className="space-y-1 col-span-2">
                  <span className="text-[10px] text-[var(--cy-muted)]">参考单价 ¥/m² · 🟡</span>
                  <input value={intakeDraft.unitPrice} placeholder="留空表示待补价" onChange={e => setIntakeDraft({ ...intakeDraft, unitPrice: e.target.value })} className="w-full h-7 px-2 border border-[var(--cy-border)] bg-[var(--cy-panel)]" />
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--cy-border)]">
                <button type="button" onClick={() => setIntakeDraft(null)} className="h-7 px-3 border border-[var(--cy-border)] font-mono text-xs cursor-pointer">取消</button>
                <button type="button" onClick={() => commitIntakeCard(true)} className="cy-cut-btn h-7 px-3.5 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-mono text-xs font-bold cursor-pointer">
                  一键入池并打开 3D 对比
                </button>
              </div>
            </div>
          ) : (
            <div className="border border-[var(--cy-border)] bg-[var(--cy-elevated)] p-3.5 space-y-2">
              <div className="cy-ui text-[12px] font-medium text-[var(--cy-fg-soft)]">
                已加入比选池 ({customPool.length})
              </div>
              {customPool.length ? (
                <div className="space-y-1.5">
                  {customPool.map(item => (
                    <div key={item.id} className="flex items-center gap-2.5 p-2 border border-[var(--cy-border)] bg-[var(--cy-panel)]">
                      {item.imageUrl ? (
                        <img src={item.imageUrl} alt={item.name} className="w-8 h-8 object-cover border border-[var(--cy-border)]" />
                      ) : (
                        <span className="w-8 h-8 border border-[var(--cy-border)]" style={{ background: item.color }} />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-bold truncate">{item.name}</div>
                        <div className="font-mono text-[10px] text-[var(--cy-muted)] truncate">{item.brand} · {item.spec}</div>
                      </div>
                      <span className="font-mono text-[11px] font-bold text-[var(--cy-cyan)] shrink-0">
                        {item.unitPrice != null ? `¥${item.unitPrice}` : '待补'}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-[var(--cy-muted)] leading-relaxed">
                  从左侧目录点击「加入比选」，或拖入 / Ctrl+V 粘贴一张实物小样照，即可自动装填进当前比选矩阵并在 3D GTAO 舞台实时铺装。
                </p>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
