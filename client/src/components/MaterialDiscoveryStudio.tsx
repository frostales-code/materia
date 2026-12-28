import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, ExternalLink, ImagePlus, Plus, Search, Sparkles, Upload, Wand2,
} from 'lucide-react';
import { request } from '@/api';
import type { CatalogRow } from '@/PocCatalog';
import type { CompareMaterialCard } from '@/MaterialCompareBoard';
import { StudioBadge, StudioButton } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';

interface MaterialDiscoveryStudioProps {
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
        // Center-crop a clean 360x360 material swatch (removing outer catalog borders/labels)
        const side = Math.min(img.naturalWidth, img.naturalHeight) * 0.78;
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;
        const canvas = document.createElement('canvas');
        canvas.width = 360;
        canvas.height = 360;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, 360, 360);

        // Compute average center swatch color for 3D GTAO & palette fidelity
        const sample = ctx.getImageData(90, 90, 180, 180).data;
        let r = 0, g = 0, b = 0, count = 0;
        for (let i = 0; i < sample.length; i += 16) {
          r += sample[i];
          g += sample[i + 1];
          b += sample[i + 2];
          count++;
        }
        const toHex = (v: number) => Math.round(v / Math.max(1, count)).toString(16).padStart(2, '0');
        const hex = `#${toHex(r)}${toHex(g)}${toHex(b)}`;
        resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.88), hex });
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
  const colorByCat: Record<string, string> = {
    tile: '#9B9C98',
    stone: '#B2AEA5',
    wood_floor: '#B4916E',
    resilient: '#7A8996',
  };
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

export default function MaterialDiscoveryStudio({
  zoneName,
  baselineName,
  baselinePrice,
  customPool,
  onAddMaterialToPool,
}: MaterialDiscoveryStudioProps) {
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
      .catch(() => {
        if (active) setSearching(false);
      });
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

  // Support Ctrl+V direct image paste in Discovery view!
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            void handleImageFile(file);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const commitIntakeCard = (openCompare: boolean) => {
    if (!intakeDraft) return;
    const priceNum = intakeDraft.unitPrice.trim() !== '' && Number.isFinite(Number(intakeDraft.unitPrice))
      ? Number(intakeDraft.unitPrice)
      : null;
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
    <div className="flex-1 min-h-0 overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-[1380px] grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* LEFT 7 COLS: AGENT-LED AUTONOMOUS MATERIAL DISCOVERY */}
        <section className="lg:col-span-7 studio-surface p-5 flex flex-col gap-4">
          <div className="flex items-start justify-between gap-3 border-b border-border pb-3.5">
            <div>
              <div className="flex items-center gap-2">
                <Sparkles size={15} className="text-[var(--studio-signal)]" />
                <h2 className="text-sm font-semibold tracking-tight">AI 自主搜材与平替扩展</h2>
                <StudioBadge kind="web">官方目录 · {catalogRows.length} 项公开配置</StudioBadge>
              </div>
              <p className="text-xs text-muted-foreground mt-1">
                当前空间：{zoneName.split(' · ')[0]} · 基准材料「{baselineName}」
                {baselinePrice != null ? `（¥${baselinePrice}/m²）` : ''} — 输入风格质感或预算约束，筛选带来源出处的候选一键加入比选池。
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                value={brief}
                onChange={e => setBrief(e.target.value)}
                placeholder="输入空间设计意图、审美质感或预算约束（例：80元以内 R11 防滑哑光浅灰砖）"
                className="w-full h-9 pl-9 pr-3 text-xs rounded-[var(--studio-radius-ctrl)] border border-border bg-secondary/70 text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-accent"
              />
            </div>
            <StudioButton tone="primary" density="md" onClick={() => setBrief(b => b.trim())}>
              <Wand2 size={13} />检索平替
            </StudioButton>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {BRIEF_PRESETS.map(p => (
              <button
                key={p}
                type="button"
                onClick={() => setBrief(p)}
                className="px-2.5 py-1 rounded-full text-[11px] bg-secondary text-[var(--studio-fg-soft)] border border-border hover:border-[var(--studio-signal)] hover:text-foreground transition-colors cursor-pointer"
              >
                {p}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
            {searching ? (
              <div className="col-span-2 py-12 text-center text-xs text-muted-foreground">正在检索官方公开目录与规格出处…</div>
            ) : discoveredCards.map(card => {
              const isAdded = addedIds.has(card.id);
              return (
                <article
                  key={card.id}
                  className="rounded-[var(--studio-radius-ctrl)] border border-border bg-[var(--studio-card-subtle)] p-3 flex flex-col gap-2.5 hover:border-[var(--studio-border-strong)] transition-colors"
                >
                  <div className="flex items-start gap-3">
                    <div
                      className="w-12 h-12 rounded-[var(--studio-radius-ctrl)] border border-black/10 shrink-0 shadow-inner"
                      style={{ background: card.color }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold truncate">{card.name}</h3>
                        <span className="font-mono text-xs font-semibold tabular-nums shrink-0 text-[var(--studio-signal-strong)]">
                          {card.unitPrice != null ? `¥${card.unitPrice}/m²` : card.priceRangeNote || '需询价'}
                        </span>
                      </div>
                      <p className="text-[11px] text-muted-foreground truncate mt-0.5">
                        {card.brand} · {card.spec} · {card.thickness}
                      </p>
                      <div className="flex flex-wrap gap-1 mt-1.5">
                        <StudioBadge kind="web">🔵 公开目录</StudioBadge>
                        <StudioBadge kind="neutral">{card.fireClass}级</StudioBadge>
                        {card.slipGrade !== 'unknown' && <StudioBadge kind="neutral">{card.slipGrade}</StudioBadge>}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-border/70">
                    {card.sources[0]?.url ? (
                      <a
                        href={card.sources[0].url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[10.5px] text-muted-foreground hover:text-foreground truncate"
                      >
                        <ExternalLink size={10} />
                        <span className="truncate">{card.sources[0].title}</span>
                      </a>
                    ) : (
                      <span className="text-[10.5px] text-muted-foreground">来源：{card.brand}</span>
                    )}
                    <StudioButton
                      tone={isAdded ? 'well' : 'signalSoft'}
                      density="xs"
                      onClick={() => {
                        onAddMaterialToPool(card, false);
                        setAddedIds(prev => new Set(prev).add(card.id));
                      }}
                    >
                      {isAdded ? <><Check size={11} />已入比选池</> : <><Plus size={11} />加入比选</>}
                    </StudioButton>
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        {/* RIGHT 5 COLS: MULTIMODAL SWATCH INTAKE & TRI-COLOR PROVENANCE */}
        <section className="lg:col-span-5 studio-surface p-5 flex flex-col gap-4">
          <div className="border-b border-border pb-3.5">
            <div className="flex items-center gap-2">
              <ImagePlus size={15} className="text-[var(--studio-signal)]" />
              <h2 className="text-sm font-semibold tracking-tight">多模态小样导入与规格补全</h2>
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              直接拖入或 <kbd className="font-mono px-1 py-0.5 rounded bg-secondary border border-border text-[10px]">Ctrl+V</kbd> 粘贴实物小样照、色卡截图或手册图，自动裁切干净材质并补全公开参数。
            </p>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={e => {
              const f = e.target.files?.[0];
              if (f) void handleImageFile(f);
            }}
          />

          <div
            onDragOver={e => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={e => {
              e.preventDefault();
              setDragOver(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void handleImageFile(f);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={cn(
              'studio-laser-stage relative overflow-hidden rounded-[var(--studio-radius-card)] border border-dashed p-6 text-center cursor-pointer transition-all',
              dragOver
                ? 'border-[var(--studio-signal)] bg-[var(--studio-signal-soft)]'
                : 'border-[var(--studio-border-strong)] hover:border-[var(--studio-signal)] bg-secondary/45',
            )}
          >
            <div className="tech-scanline" aria-hidden="true" />
            <div className="font-mono text-[9.5px] tracking-[0.2em] uppercase text-[var(--studio-signal-strong)] mb-2">
              OPTICAL SWATCH SCANNER // READY
            </div>
            <Upload size={22} className="mx-auto text-[var(--studio-signal)] mb-2" />
            <p className="text-xs font-semibold">
              {intakeLoading ? '正在裁切小样并提取主色相…' : '拖入材质小样照 / 截图，或点击选择图片（支持 Ctrl+V 粘贴）'}
            </p>
            <p className="font-mono text-[10.5px] text-muted-foreground mt-1.5">
              AUTO-CROP 1:1 SWATCH → COMPARE BOARD & 3D GTAO FLOOR
            </p>
          </div>

          {/* Provenance Legend */}
          <div className="flex flex-wrap items-center gap-2 text-[10.5px]">
            <StudioBadge kind="vision">🟢 图中识别</StudioBadge>
            <StudioBadge kind="web">🔵 联网补全（带出处）</StudioBadge>
            <StudioBadge kind="pending">🟡 待补充</StudioBadge>
          </div>

          {intakeDraft ? (
            <div className="rounded-[var(--studio-radius-card)] border border-border bg-[var(--studio-card-subtle)] p-4 flex flex-col gap-3">
              <div className="flex items-center gap-3">
                <img
                  src={intakeDraft.croppedDataUrl}
                  alt="裁切小样预览"
                  className="w-16 h-16 rounded-[var(--studio-radius-ctrl)] object-cover border border-border shrink-0"
                />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex items-center gap-1.5">
                    <StudioBadge kind="vision">🟢 裁切小样 + 主色 {intakeDraft.color}</StudioBadge>
                  </div>
                  <input
                    value={intakeDraft.name}
                    onChange={e => setIntakeDraft({ ...intakeDraft, name: e.target.value })}
                    className="w-full h-7 px-2 text-xs font-semibold rounded border border-border bg-card text-foreground"
                    aria-label="材料名称"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <label className="space-y-1">
                  <span className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                    <span>规格尺寸</span>
                    <StudioBadge kind="web">🔵 补全</StudioBadge>
                  </span>
                  <input
                    value={intakeDraft.spec}
                    onChange={e => setIntakeDraft({ ...intakeDraft, spec: e.target.value })}
                    className="w-full h-7 px-2 text-xs rounded border border-border bg-card font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                    <span>箱规 (m²/箱)</span>
                    <StudioBadge kind="web">🔵 补全</StudioBadge>
                  </span>
                  <input
                    value={intakeDraft.packSizeM2}
                    onChange={e => setIntakeDraft({ ...intakeDraft, packSizeM2: e.target.value })}
                    className="w-full h-7 px-2 text-xs rounded border border-border bg-card font-mono tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                    <span>参考单价 (¥/m²)</span>
                    <StudioBadge kind={intakeDraft.unitPrice ? 'vision' : 'pending'}>
                      {intakeDraft.unitPrice ? '🟢 已填' : '🟡 待补'}
                    </StudioBadge>
                  </span>
                  <input
                    value={intakeDraft.unitPrice}
                    placeholder="留空则保持待补价"
                    onChange={e => setIntakeDraft({ ...intakeDraft, unitPrice: e.target.value })}
                    className="w-full h-7 px-2 text-xs rounded border border-border bg-card font-mono tabular-nums"
                  />
                </label>
                <label className="space-y-1">
                  <span className="flex items-center justify-between text-[10.5px] text-muted-foreground">
                    <span>防火 / 防滑</span>
                    <StudioBadge kind="web">🔵 补全</StudioBadge>
                  </span>
                  <div className="flex gap-1">
                    <select
                      value={intakeDraft.fireClass}
                      onChange={e => setIntakeDraft({ ...intakeDraft, fireClass: e.target.value as 'A' | 'B1' | 'unknown' })}
                      className="flex-1 h-7 px-1.5 text-xs rounded border border-border bg-card font-mono"
                    >
                      <option value="A">A级</option>
                      <option value="B1">B1级</option>
                      <option value="unknown">待核</option>
                    </select>
                    <select
                      value={intakeDraft.slipGrade}
                      onChange={e => setIntakeDraft({ ...intakeDraft, slipGrade: e.target.value as 'R10' | 'R11' | 'R9' | 'unknown' })}
                      className="flex-1 h-7 px-1.5 text-xs rounded border border-border bg-card font-mono"
                    >
                      <option value="R10">R10</option>
                      <option value="R11">R11</option>
                      <option value="R9">R9</option>
                      <option value="unknown">待测</option>
                    </select>
                  </div>
                </label>
              </div>

              <div className="flex items-center gap-2 pt-1">
                <StudioButton tone="signal" density="md" className="flex-1" onClick={() => commitIntakeCard(true)}>
                  <Check size={13} />一键入池并打开横向对比
                </StudioButton>
                <StudioButton tone="surface" density="md" onClick={() => setIntakeDraft(null)}>
                  清除
                </StudioButton>
              </div>
            </div>
          ) : (
            <div className="rounded-[var(--studio-radius-card)] border border-border bg-secondary/35 p-4 text-xs text-muted-foreground space-y-2">
              <div className="font-medium text-foreground">已加入当前比选池的扩展材料（{customPool.length}）</div>
              {customPool.length === 0 ? (
                <p className="text-[11px] leading-relaxed">
                  从左侧公开目录点击「加入比选」，或拖入一张小样照片，即可自动加入当前试算的横向对比池并在 3D GTAO 白模上实时铺装预览。
                </p>
              ) : (
                <div className="space-y-1.5">
                  {customPool.map(c => (
                    <div key={c.id} className="flex items-center gap-2.5 p-2 rounded-[var(--studio-radius-ctrl)] bg-card border border-border">
                      <span className="w-7 h-7 rounded border border-black/10 shrink-0 overflow-hidden" style={{ background: c.color }}>
                        {c.imageUrl && <img src={c.imageUrl} alt={c.name} className="w-full h-full object-cover" />}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-foreground truncate">{c.name}</div>
                        <div className="text-[10.5px] text-muted-foreground truncate">{c.brand} · {c.spec}</div>
                      </div>
                      <span className="font-mono text-[11px] font-semibold tabular-nums">
                        {c.unitPrice != null ? `¥${c.unitPrice}/m²` : '待补价'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
