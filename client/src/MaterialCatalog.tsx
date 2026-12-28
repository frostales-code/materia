import { useEffect, useMemo, useState } from 'react';
import { Check, Grid2X2, ImageOff, Layers3, Paintbrush, Search, Shapes, SlidersHorizontal, Square, X, TreePine, Gem, Hexagon, Waves } from 'lucide-react';
import type { Material, Quote, Supplier, Workspace } from './types';
import { label, today } from './api';
import './materialCatalog.css';

export interface MaterialCatalogProps {
  materials: Material[];
  suppliers?: Supplier[];
  quotes?: Quote[];
  selectedId?: string | null;
  onSelect: (material: Material) => void;
  compact?: boolean;
  workspace?: Workspace;
}
type VisualMaterial = Material & { image_url?: string | null; tags?: string[] };
export const materialCategories = [
  { id: '', name: '全部', icon: Grid2X2 },
  { id: 'tile', name: '瓷砖', icon: Square },
  { id: 'paint', name: '涂料', icon: Paintbrush },
  { id: 'board', name: '板材', icon: Layers3 },
  { id: 'wood', name: '木材', icon: TreePine },
  { id: 'stone', name: '石材', icon: Gem },
  { id: 'metal', name: '金属', icon: Hexagon },
  { id: 'textile', name: '织物', icon: Waves },
  { id: 'other', name: '其他', icon: Shapes },
] as const;
const demoSwatches: Record<string, string> = {tile:'/assets/materials/tile.jpg',paint:'/assets/materials/paint.jpg',board:'/assets/materials/paint.jpg',wood:'/assets/materials/wood.jpg',stone:'/assets/materials/stone.jpg',concrete:'/assets/materials/dark-tile.jpg'};
export function materialTags(material: Material): string[] {
  const tags = (material as VisualMaterial).tags;
  return Array.isArray(tags) ? [...new Set(tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()))] : [];
}
export function materialImage(material: Material, workspace: Workspace = 'local', swatches: Record<string, string> = demoSwatches): { src: string; illustrative: boolean; unverified?: boolean } | null {
  const src = (material as VisualMaterial).image_url?.trim();
  if (src) return { src, illustrative: material.image_kind === 'illustrative' || workspace === 'demo', unverified: workspace !== 'demo' && material.image_kind !== 'product' && material.image_kind !== 'illustrative' };
  if (workspace === 'demo' && material.category === 'tile' && /深灰/.test(material.name)) return {src:'/assets/materials/dark-tile.jpg',illustrative:true};
  return workspace === 'demo' && swatches[material.category] ? { src: swatches[material.category], illustrative: true } : null;
}
export function currentReference(material: Material, quotes: Quote[], asOf = today()): Quote | undefined {
  return quotes.filter(q => q.material_id === material.id && q.status === 'approved' && q.price_kind === 'reference' && q.material_revision === material.revision && Boolean(q.quoted_on) && q.quoted_on <= asOf && Boolean(q.valid_until) && q.valid_until! >= asOf).sort((a, b) => b.quoted_on.localeCompare(a.quoted_on))[0];
}
export function referencePrice(quote: Quote): string {
  const price = Number(quote.unit_price);
  const value = Number.isFinite(price) ? price.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : quote.unit_price;
  const currency = quote.currency === 'CNY' ? '¥' : quote.currency === 'USD' ? '$' : `${quote.currency} `;
  return `${currency}${value} / ${label[quote.price_unit] ?? quote.price_unit}`;
}
export function MaterialImage({ material, workspace = 'local', className = '' }: { material: Material; workspace?: Workspace; className?: string }) {
  const image = materialImage(material, workspace);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [image?.src]);
  return <span className={`mc-image ${className}`}>
    {image && !failed ? <img src={image.src} alt={image.unverified ? `${material.name}的待核实图片` : image.illustrative ? `${label[material.category] ?? '材料'}示意样片` : `${material.name}的产品照片`} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : <span className="mc-no-photo"><ImageOff size={25} strokeWidth={1.4} /><span>待补产品照片</span></span>}
    {image && !failed && (image.illustrative || image.unverified) && <span className="mc-sample-label">{image.unverified ? '图片待核实' : '示意样片'}</span>}
  </span>;
}

export default function MaterialCatalog({ materials, suppliers = [], quotes = [], selectedId, onSelect, compact = false, workspace = 'local' }: MaterialCatalogProps) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [tag, setTag] = useState('');
  const [showTags, setShowTags] = useState(false);
  useEffect(() => { setSearch(''); setCategory(''); setTag(''); setShowTags(false); }, [workspace]);
  const manufacturerNames = useMemo(() => new Map(suppliers.map(s => [s.id, s.name])), [suppliers]);
  const tags = useMemo(() => [...new Set(materials.flatMap(materialTags))].sort((a, b) => a.localeCompare(b, 'zh-CN')), [materials]);
  const query = search.trim().toLocaleLowerCase();
  const rows = materials.filter(material => (!category || (category === 'other' ? !['tile', 'paint', 'board','wood','stone','metal','textile'].includes(material.category) : material.category === category)) && (!tag || materialTags(material).includes(tag)) && `${material.name} ${material.sku} ${material.spec} ${material.color} ${manufacturerNames.get(material.manufacturer_id ?? '') ?? ''} ${materialTags(material).join(' ')}`.toLocaleLowerCase().includes(query));
  const filtered = Boolean(search || category || tag);
  return <section className={`material-catalog ${compact ? 'mc-compact' : ''}`} aria-label="材料目录">
    <div className="mc-search-row">
      <div className="mc-search"><Search size={18} /><input type="search" aria-label="搜索材料、规格、颜色或厂商" placeholder="搜索材料、规格、颜色…" value={search} onChange={e => setSearch(e.target.value)} />{search && <button type="button" aria-label="清空搜索" onClick={() => setSearch('')}><X size={15} /></button>}</div>
      {tags.length > 0 && <button className={`mc-filter-toggle ${showTags || tag ? 'is-active' : ''}`} aria-label="按标签筛选" aria-expanded={showTags} onClick={() => setShowTags(!showTags)}><SlidersHorizontal size={18} />{!compact && <span>标签</span>}{tag && <span className="mc-filter-dot" />}</button>}
    </div>
    <div className="mc-categories" aria-label="材料分类">{materialCategories.map(({ id, name, icon: Icon }) => <button key={id} type="button" className={category === id ? 'is-active' : ''} aria-pressed={category === id} onClick={() => setCategory(id)}><Icon size={17} /><span>{name}</span></button>)}</div>
    {showTags && tags.length > 0 && <div className="mc-tag-filters" aria-label="已登记材料标签"><button className={!tag ? 'is-active' : ''} aria-pressed={!tag} onClick={() => setTag('')}>全部标签</button>{tags.map(t => <button key={t} className={tag === t ? 'is-active' : ''} aria-pressed={tag === t} onClick={() => setTag(tag === t ? '' : t)}>{t}</button>)}</div>}
    <div className="mc-result-line"><span>{rows.length} 种材料{workspace === 'demo' && <span className="mc-demo-note"> · 合成示例</span>}</span>{filtered && <button onClick={() => { setSearch(''); setCategory(''); setTag(''); }}>重置筛选<X size={12} /></button>}</div>
    {rows.length > 0 ? <div className="mc-grid">{rows.map(material => {
      const selected = material.id === selectedId;
      const quote = currentReference(material, quotes);
      const maker = manufacturerNames.get(material.manufacturer_id ?? '');
      const cardTags = materialTags(material);
      return <button key={material.id} type="button" className={`mc-card ${selected ? 'is-selected' : ''}`} aria-pressed={selected} aria-label={`选择${material.name}${quote ? `，已审参考价${referencePrice(quote)}` : '，参考价待核实'}`} onClick={() => onSelect(material)}>
        <MaterialImage material={material} workspace={workspace} />
        {selected && <span className="mc-selected-mark"><Check size={14} /></span>}
        <span className="mc-card-body"><span className="mc-card-category">{label[material.category] ?? material.category}{material.color && <span> · {material.color}</span>}</span><strong>{material.name}</strong><span className="mc-card-spec">{material.spec || material.sku || '规格待补'}</span>{!compact && maker && <span className="mc-card-maker">{maker}</span>}{cardTags.length > 0 && <span className="mc-card-tags" title="已登记标签；合规状态以项目检查为准">{cardTags.slice(0, compact ? 1 : 2).map(t => <span key={t}>{t}</span>)}{cardTags.length > (compact ? 1 : 2) && <span>+{cardTags.length - (compact ? 1 : 2)}</span>}</span>}<span className={`mc-price ${quote ? 'has-price' : ''}`}>{quote ? <><strong>{referencePrice(quote)}</strong><span>已审参考价{workspace === 'demo' ? ' · 示例' : ''}</span></> : <span>参考价待核实</span>}</span></span>
      </button>;
    })}</div> : <div className="mc-empty"><Search size={28} strokeWidth={1.4} /><strong>{materials.length ? '没有匹配材料' : '材料库为空'}</strong><p>{materials.length ? '试试其他关键词，或清空筛选。' : '新增材料或导入资料，建立自己的材料目录。'}</p>{filtered && <button onClick={() => { setSearch(''); setCategory(''); setTag(''); }}>清空筛选</button>}</div>}
  </section>;
}
