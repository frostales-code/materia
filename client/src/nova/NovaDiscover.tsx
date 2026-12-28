import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, ExternalLink, Pin, Plus, Search, Sparkles, Upload } from 'lucide-react';
import { request } from '@/api';
import MaterialSwatch3D from '@/MaterialSwatch3D';
import type { CatalogRow } from '@/PocCatalog';
import { cn } from '@/lib/utils';
import { BRIEF_PRESETS, catalogToCard, extractDominantAndCrop, type NovaCard } from './novaShared';

interface Props {
  zoneName: string;
  baselineName: string;
  baselinePrice: number | null;
  poolIds: Set<string>;
  onAdd: (card: NovaCard, pinAndCompare: boolean) => void;
  onAddBatch: (cards: NovaCard[]) => void;
}

interface IntakeDraft {
  name: string; brand: string; spec: string; thickness: string; packSizeM2: string; unitPrice: string;
  fireClass: 'A' | 'B1' | 'unknown'; slipGrade: 'R10' | 'R11' | 'R9' | 'unknown';
  color: string; croppedDataUrl: string; fileName: string;
}

export default function NovaDiscover({ zoneName, baselineName, baselinePrice, poolIds, onAdd, onAddBatch }: Props) {
  const [brief, setBrief] = useState('');
  const [rows, setRows] = useState<CatalogRow[]>([]);
  const [version, setVersion] = useState('OFFICIAL-20261011-v1');
  const [searching, setSearching] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [intakeLoading, setIntakeLoading] = useState(false);
  const [draft, setDraft] = useState<IntakeDraft | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    request<{ catalogVersion: string; items: CatalogRow[] }>('demo', 'poc/catalog?use=floor&pageSize=30', 'GET')
      .then(res => { if (active) { setVersion(res.catalogVersion); setRows(res.items); setSearching(false); } })
      .catch(() => { if (active) setSearching(false); });
    return () => { active = false; };
  }, []);

  const results = useMemo(() => {
    const all = rows.map(r => catalogToCard(r, version));
    const q = brief.trim().toLowerCase();
    if (!q) return all.slice(0, 9);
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
    return (matched.length ? matched : all).slice(0, 9);
  }, [rows, version, brief]);

  const handleFile = async (file: File) => {
    if (!file.type.startsWith('image/')) return;
    setIntakeLoading(true);
    try {
      const { dataUrl, hex } = await extractDominantAndCrop(file);
      setDraft({
        name: file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || '实物小样',
        brand: '小样采集（品牌待核）', spec: '600 × 600 mm', thickness: '9.5 mm', packSizeM2: '1.44', unitPrice: '',
        fireClass: 'A', slipGrade: 'R10', color: hex, croppedDataUrl: dataUrl, fileName: file.name,
      });
    } finally { setIntakeLoading(false); }
  };

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      for (const item of e.clipboardData?.items ?? []) {
        if (item.type.startsWith('image/')) { const f = item.getAsFile(); if (f) { void handleFile(f); break; } }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const commitDraft = () => {
    if (!draft) return;
    const price = draft.unitPrice.trim() !== '' && Number.isFinite(Number(draft.unitPrice)) ? Number(draft.unitPrice) : null;
    const pack = Number(draft.packSizeM2) > 0 ? Number(draft.packSizeM2) : 1.44;
    onAdd({
      id: `intake::${Date.now()}`,
      domain: 'floor',
      sourceKind: 'official_catalog',
      brand: draft.brand || '小样导入',
      name: draft.name || '未命名小样',
      sku: `INT-${String(Date.now()).slice(-4)}`,
      materialType: '小样采集',
      spec: draft.spec, thickness: draft.thickness,
      packSizeM2: pack, packUnit: `${pack} m²/箱`,
      unitPrice: price,
      priceBasis: price != null ? '手动录入参考价' : '报价待补 · 不以 ¥0 替代',
      color: draft.color, imageUrl: draft.croppedDataUrl,
      fireClass: draft.fireClass, fireEvidence: 'category_baseline',
      slipGrade: draft.slipGrade, slipEvidence: 'category_baseline',
      slipRating: `${draft.slipGrade}（品类参考，待核）`, fireRating: `${draft.fireClass} 级（品类参考，待核）`,
      wearAndJoint: `由小样「${draft.fileName}」裁切入库，主色 ${draft.color}；规格按品类基准补全，需核验。`,
      recommendedDetailId: 'dt-fl-02', notes: '小样入库卡片',
      sources: [{ title: `小样裁切 · ${draft.fileName}`, kind: '图中识别' }, { title: '瓷砖品类规格基准 GB/T 4100', url: 'https://openstd.samr.gov.cn/', kind: '联网补全' }],
    }, true);
    setDraft(null);
  };

  return (
    <section className="n-discover" aria-label="AI 搜材">
      <div className="n-discover-main">
        <div className="n-discover-head">
          <div>
            <h2 className="n-discover-title">为 {zoneName} 检索平替材料</h2>
            <p className="n-compare-sub">当前基准：{baselineName}{baselinePrice != null ? ` · ¥${baselinePrice}/m²` : ''} · 自动检索公开目录并附官方出处</p>
          </div>
          <button
            type="button"
            className="n-buckle-btn is-armed"
            disabled={!results.length}
            onClick={() => onAddBatch(results.slice(0, 3))}
            title="自动过滤去重并将前 3 项候选加入比选池并打开横向对比"
          >
            <span className="n-buckle-cap" aria-hidden="true"><Sparkles size={12} /></span>
            <span className="n-buckle-body">自动入池前 3 项并对比</span>
          </button>
        </div>

        <label className="n-search-xl">
          <Search size={18} aria-hidden="true" />
          <input aria-label="按空间意图、质感或预算搜索材料" value={brief} onChange={e => setBrief(e.target.value)} placeholder="输入空间意图、质感或预算约束（如：80 元以内、R11 防滑、哑光浅灰…）" />
          {brief && <span className="n-search-count" aria-live="polite">{results.length} 项</span>}
        </label>
        <div className="n-presets">
          {BRIEF_PRESETS.map(p => (
            <button key={p} type="button" className={cn('n-chip', brief === p && 'is-on')} aria-pressed={brief === p} onClick={() => setBrief(p)}>{p}</button>
          ))}
        </div>

        <div className="n-results">
          {searching ? <p className="n-empty-line">正在读取公开目录…</p> : results.map(card => {
            const added = poolIds.has(card.id);
            return (
              <article key={card.id} className={cn('n-result', added && 'is-added')}>
                <div className="n-result-swatch" style={{ background: card.color }} />
                <div className="n-result-body">
                  <div className="n-result-row">
                    <h3>{card.name}</h3>
                    <span className="n-result-price">{card.unitPrice != null ? `¥${card.unitPrice}` : card.priceRangeNote ?? '询价'}</span>
                  </div>
                  <p>{card.brand} · {card.spec} · {card.thickness}</p>
                  <div className="n-result-tags">
                    <span className="n-prov is-blue"><i aria-hidden="true" />联网目录</span>
                    <span className="n-tag">{card.fireClass} 级</span>
                    {card.slipGrade !== 'unknown' && <span className="n-tag">{card.slipGrade}</span>}
                  </div>
                </div>
                <div className="n-result-foot">
                  {card.sources[0]?.url ? (
                    <a href={card.sources[0].url} target="_blank" rel="noreferrer" title={card.sources[0].title}>
                      <ExternalLink size={11} aria-hidden="true" /><span className="n-ellipsis">{card.sources[0].title}</span>
                    </a>
                  ) : <span />}
                  <div className="n-result-actions">
                    <button type="button" className="n-icon-btn is-xs" aria-label={added ? `${card.name} 已在材料坞` : `将 ${card.name} 加入材料坞`} title={added ? '已在材料坞' : '加入材料坞'} disabled={added} onClick={() => onAdd(card, false)}>
                      {added ? <Check size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}
                    </button>
                    <button type="button" className="n-btn-ghost is-sm" onClick={() => onAdd(card, true)}><Pin size={12} aria-hidden="true" />对比</button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </div>

      <aside className="n-discover-side">
        <h3 className="n-side-title">多模态小样入库</h3>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={e => { const f = e.target.files?.[0]; if (f) void handleFile(f); }} />
        <button
          type="button"
          className={cn('n-drop', dragOver && 'is-over')}
          onDragOver={e => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={e => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files?.[0]; if (f) void handleFile(f); }}
          onClick={() => fileRef.current?.click()}
        >
          <span className="n-drop-ring"><Upload size={20} strokeWidth={1.5} aria-hidden="true" /></span>
          <strong>{intakeLoading ? '正在裁切小样…' : '拖入小样照片 / 截图 / 标签'}</strong>
          <span>自动裁切并同步 3D 样板 · 支持 Ctrl+V</span>
        </button>
        <div className="n-legend">
          <span className="n-prov is-green"><i aria-hidden="true" />图中识别</span>
          <span className="n-prov is-blue"><i aria-hidden="true" />联网补全</span>
          <span className="n-prov is-amber"><i aria-hidden="true" />待补充</span>
        </div>

        {draft && (
          <div className="n-intake">
            <div className="n-intake-head">
              <img src={draft.croppedDataUrl} alt="裁切小样" />
              <div>
                <span className="n-prov is-green"><i aria-hidden="true" />图中主色 {draft.color}</span>
                <input className="n-input" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
              </div>
            </div>
            <div className="n-intake-3d">
              <MaterialSwatch3D imageUrl={draft.croppedDataUrl} name={draft.name} color={draft.color} />
            </div>
            <div className="n-intake-grid">
              <label><span><i className="dot is-blue" aria-hidden="true" />规格</span><input className="n-input" value={draft.spec} onChange={e => setDraft({ ...draft, spec: e.target.value })} /></label>
              <label><span><i className="dot is-blue" aria-hidden="true" />箱规 m²</span><input className="n-input" value={draft.packSizeM2} onChange={e => setDraft({ ...draft, packSizeM2: e.target.value })} /></label>
              <label className="is-wide"><span><i className="dot is-amber" aria-hidden="true" />参考单价 ¥/m²</span><input className="n-input" placeholder="留空 = 待补价（不置 0）" value={draft.unitPrice} onChange={e => setDraft({ ...draft, unitPrice: e.target.value })} /></label>
            </div>
            <div className="n-intake-foot">
              <button type="button" className="n-btn-ghost is-sm" onClick={() => setDraft(null)}>取消</button>
              <button type="button" className="n-btn-aurora is-sm" onClick={commitDraft}>一键入池并对比<ArrowRight size={13} aria-hidden="true" /></button>
            </div>
          </div>
        )}
      </aside>
    </section>
  );
}
