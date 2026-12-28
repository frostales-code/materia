import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { request } from '@/api';
import type { AuroraEngine, NovaCard } from './useAuroraEngine';
import { drawnBox, fieldLabel, validBbox, type Bbox, type PdfLlmTelemetry } from './pdfCatalog';
import './pdfCatalog.css';

const layouts = { multi_sku_page: '同页多款', cross_page_table: '跨页规格表', single_sku_page: '单款页',
  scanned_review: '扫描页', render_only: '空间效果图', llm_structured_pdf: 'AI 原文引证' };
const statuses = { ready: '可复核', needs_review: '待核对', scanned_review: '扫描页待核',
  render_crop_suggested: '效果图建议改框', crop_reviewed: '已人工框选' };
const whole: Bbox = [0, 0, 1, 1];

type CropProps = { engine: AuroraEngine; card: NovaCard; reviewId?: string; create?: boolean;
  onClose: () => void; onApply: (card: NovaCard) => void };

export function PdfCropDialog({ engine, card, reviewId, create, onClose, onApply }: CropProps) {
  const evidence = card.pdfEvidence!;
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = useRef<{ id: number; start: number[] } | null>(null);
  const [page, setPage] = useState(evidence.page);
  const [box, setBox] = useState<Bbox>(create || !evidence.bbox ? whole : evidence.bbox);
  const [zoom, setZoom] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const r = event.currentTarget.getBoundingClientRect();
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    return [clamp((event.clientX-r.left)/r.width), clamp((event.clientY-r.top)/r.height)];
  };
  async function apply() {
    if (busy || !loaded || !validBbox(box)) return;
    setBusy(true);
    setError('');
    try {
      const body = { review_id: reviewId, material_id: create ? undefined : card.id,
        doc_id: evidence.docId, page, bbox: box, surface: card.domain };
      const data = reviewId
        ? await request<{ card: NovaCard }>(engine.workspace, engine.materialPath + '/pdf/recrop', 'POST', body)
        : await engine.savePdfReview<{ card: NovaCard }>('recrop', body);
      onApply(data.card);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <dialog role="dialog" ref={dialog} className="pdf-crop" aria-label="原页裁切" onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <header><h3>{create ? '从原页新增一张卡' : '微调裁切框'}</h3>
      <button type="button" disabled={busy} onClick={onClose}>关闭</button></header>
    <fieldset disabled={busy}><legend>{card.name}</legend>
      <label>原页 <select aria-label="原页页码" value={page} onChange={e => {
        setPage(Number(e.target.value)); setBox(whole); setLoaded(false); setError(''); drag.current = null;
      }}>{Array.from({ length: evidence.pageCount }, (_, i) => <option key={i} value={i+1}>P.{i+1}</option>)}</select></label>
      <button type="button" className="pdf-zoom" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
        {zoom ? '适合窗口' : '放大原页'}
      </button>
      <p>在原页上拖出小样范围，或输入下方坐标。</p>
      <div className="pdf-page-scroll"><div className={zoom ? "pdf-page is-zoomed" : "pdf-page"} onPointerDown={e => {
        if (busy || !loaded || e.button !== 0) return;
        const start = point(e);
        drag.current = { id: e.pointerId, start }; e.currentTarget.setPointerCapture(e.pointerId);
        setBox(drawnBox(start, start));
      }} onPointerMove={e => {
        if (drag.current?.id === e.pointerId) setBox(drawnBox(drag.current.start, point(e)));
      }} onPointerUp={e => {
        if (drag.current?.id === e.pointerId) setBox(drawnBox(drag.current.start, point(e)));
        drag.current = null;
      }} onPointerCancel={() => { drag.current = null; }}>
        <img key={page} draggable={false} alt={'产品册原页 P.' + page}
          src={'/api/' + engine.materialPath + '/team-pdf/' + evidence.docId + '/page/' + page + '.png'}
          onLoad={() => setLoaded(true)} onError={() => setError('原页加载失败，请重新打开。')} />
        {loaded && validBbox(box) && <span className="pdf-box" style={{ left: box[0]*100+'%', top: box[1]*100+'%',
          width: (box[2]-box[0])*100+'%', height: (box[3]-box[1])*100+'%' }} />}
      </div></div>
      <div className="pdf-coordinates">{['左', '上', '右', '下'].map((label, i) => <label key={label}>{label}
        <input type="number" min="0" max="1" step="any" value={Number.isFinite(box[i]) ? Number(box[i].toFixed(5)) : ''}
          onChange={e => { const next: Bbox = [...box]; next[i] = e.target.valueAsNumber; setBox(next); }} /></label>)}</div>
      {error && <p role="alert">{error}</p>}
      <button type="button" disabled={!loaded || !validBbox(box)} onClick={() => void apply()}>{busy ? '正在裁切…' : '应用裁切'}</button>
    </fieldset>
  </dialog>;
}

export function PdfCatalogReview({ initial, reviewId, warnings, telemetry, engine, onDone }: {
  initial: NovaCard[]; reviewId: string; warnings: string[]; telemetry?: PdfLlmTelemetry | null; engine: AuroraEngine;
  onDone: (destination: 'team' | 'pool', count: number) => void;
}) {
  const [cards, setCards] = useState(initial);
  const [selected, setSelected] = useState(new Set(initial.map(c => c.id)));
  const [editing, setEditing] = useState<{ card: NovaCard; create?: boolean } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function confirm(destination: 'team' | 'pool') {
    setBusy(true); setError('');
    try {
      await engine.savePdfReview('confirm', { review_id: reviewId, destination, material_ids: [...selected] });
      onDone(destination, selected.size);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="pdf-review" aria-label="产品册拆解复核">
    <header><h3>产品册拆解复核</h3><span>已选 {selected.size} / {cards.length}</span></header>
    {telemetry && (
      <div className="code-mono" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 14px', fontSize: 11.5, padding: '8px 10px', border: '1px solid var(--ed-line)', background: 'var(--ed-well)' }}>
        <span>模型：{telemetry.provider ?? 'auto'} / {telemetry.model ?? '—'}</span>
        <span>页码：P.{telemetry.pagesProcessed?.join(', ') || '—'} / {telemetry.totalPdfPages ?? '—'}</span>
        <span>引文核验：{telemetry.citationsVerified ?? 0}/{telemetry.citationsChecked ?? 0}</span>
        <span>价格拦截：{telemetry.unverifiedPriceBlockedCount ?? 0}</span>
        <span>用量：{telemetry.usage?.totalTokens ?? 0} tokens{telemetry.estimatedCostCny != null ? `（约 ¥${telemetry.estimatedCostCny.toFixed(4)}）` : ''}</span>
        {telemetry.totalMs != null && <span>耗时：{(telemetry.totalMs / 1000).toFixed(1)}s</span>}
      </div>
    )}
    {warnings.map(w => <p key={w}>{w}</p>)}
    {cards.map(c => {
      const ev = c.pdfEvidence;
      const priceText = c.unitPrice != null
        ? `¥${c.unitPrice}/m²（${c.priceBasis || '公开参考'}）`
        : c.priceRangeLow != null && c.priceRangeHigh != null
          ? `¥${c.priceRangeLow}–${c.priceRangeHigh}/m²（仅参考区间）`
          : (c.priceBasis || '待询价');
      return <article key={c.id}>
        <input type="checkbox" aria-label={'选择 ' + c.name} checked={selected.has(c.id)} disabled={busy}
          onChange={e => { const next = new Set(selected); if (e.target.checked) next.add(c.id); else next.delete(c.id); setSelected(next); }} />
        {c.imageUrl ? <img alt={c.name + ' 小样'} src={c.imageUrl} /> : <span className="pdf-empty">{ev ? (ev.bbox ? '待框选' : 'AI 引证') : '报价表'}</span>}
        <div><strong>{c.name}</strong>
          {ev ? <>
            <p>P.{ev.page} · {layouts[ev.layoutKind]} · {statuses[ev.reviewStatus]} · {priceText}</p>
            <dl>{Object.entries(ev.fieldCitations).map(([field, cite]) => <div key={field}>
              <dt>{fieldLabel[field] || field} · P.{cite.page}{typeof cite.verified === 'boolean' ? (cite.verified ? ' · 已核验' : ' · 未核验') : ''}</dt><dd>{cite.snippet}</dd>
            </div>)}</dl>
            <div className="pdf-actions">
              {ev.bbox && <button disabled={busy} onClick={() => setEditing({ card: c })}>查看原页 / 微调裁切框</button>}
              {ev.bbox && <button disabled={busy} onClick={() => setEditing({ card: c, create: true })}>从原页新增一张卡</button>}
              {!ev.bbox && c.brochureUrl && <a href={c.brochureUrl} target="_blank" rel="noreferrer">查看原 PDF</a>}
            </div>
          </> : <p>{[c.spec, c.brand, priceText].join(' · ')}</p>}
        </div>
      </article>;
    })}
    {error && <p role="alert">{error}</p>}
    <footer className="pdf-actions">{(['team', 'pool'] as const).map(dest => <button key={dest}
      disabled={busy || !selected.size || engine.hasDraft || engine.editLocked}
      onClick={() => void confirm(dest)}>{dest === 'team' ? '选中项入团队库' : '选中项入研究池'}</button>)}</footer>
    {editing && <PdfCropDialog {...editing} engine={engine} reviewId={reviewId} onClose={() => setEditing(null)}
      onApply={updated => {
        if (editing.create) {
          setCards(prev => [...prev, updated]); setSelected(prev => new Set([...prev, updated.id]));
        } else setCards(prev => prev.map(c => c.id === updated.id ? updated : c));
        setEditing(null);
      }} />}
  </section>;
}
