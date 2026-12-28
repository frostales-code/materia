import { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronDown, ExternalLink, FileText, ImageOff, Pencil, Plus, Upload } from 'lucide-react';
import type { Context } from './types';
import { label, url } from './api';
import { readable } from './Readable';
import MaterialCatalog, { currentReference, MaterialImage, materialTags, referencePrice } from './MaterialCatalog';

export default function Materials({ ctx }: { ctx: Context }) {
  const [selected, setSelected] = useState('');
  const { materials, quotes, suppliers, sources, documents } = ctx.state;
  const item = materials.find(m => m.id === selected) ?? materials[0];
  useEffect(() => setSelected(''), [ctx.workspace]);
  const prices = item ? quotes.filter(q => q.material_id === item.id) : [];
  const approved = item ? currentReference(item, prices) : undefined;
  const source = sources.find(s => s.id === approved?.source_id);
  const document = documents.find(d => d.id === approved?.document_id);
  const maker = suppliers.find(s => s.id === item?.manufacturer_id);
  return <div className="materials-page">
    <header className="mp-header"><div><h1>材料库</h1><span className="mp-header-count">{materials.length} 种材料</span></div><div className="mp-actions"><button onClick={ctx.importData}><Upload size={17} /><span>导入</span></button><button className="mp-primary" onClick={() => ctx.edit('materials')}><Plus size={18} /><span>新增材料</span></button></div></header>
    <div className="mp-layout">
      <MaterialCatalog materials={materials} suppliers={suppliers} quotes={quotes} selectedId={item?.id} onSelect={m => setSelected(m.id)} workspace={ctx.workspace} />
      <aside className="mp-inspector" aria-label="所选材料详情">
        {item ? <>
          <MaterialImage material={item} workspace={ctx.workspace} className="mp-detail-image" />
          <div className="mp-item-heading"><div><span className="mp-category">{label[item.category] ?? item.category}</span><h2>{item.name}</h2></div><button className="mp-icon-button" onClick={() => ctx.edit('materials', item)} aria-label={`编辑${item.name}`} title="编辑材料"><Pencil size={17} /></button></div>
          <p className="mp-item-spec">{item.spec || '规格待补'}{item.color ? ` · ${item.color}` : ''}</p>
          {materialTags(item).length > 0 && <div className="mp-tags">{materialTags(item).map(tag => <span key={tag}>{tag}</span>)}</div>}
          <div className="mp-price"><span>{approved ? '已审参考价' : '参考价'}</span><strong>{approved ? referencePrice(approved) : '待核实'}</strong>{ctx.workspace === 'demo' && <small>合成示例 · 非真实报价</small>}</div>
          <dl className="mp-summary">{[['厂商', maker?.name], ['型号', item.sku], ['材料版本', `v${item.revision}`]].map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value || '待补'}</dd></div>)}</dl>
          <button className="mp-detail-action" onClick={() => ctx.navigate('sources')}><span>价格与来源记录</span><ArrowUpRight size={17} /></button>
          <details className="mp-disclosure"><summary><span>材料参数</span><ChevronDown size={15} /></summary><dl>{[['计量单位', label[item.unit] ?? item.unit], ['包装数量', item.pack_size ? `${item.pack_size} ${label[item.unit] ?? item.unit} / ${item.pack_unit || '包装'}` : '待补'], ['涂布率', item.coverage_rate ? `${item.coverage_rate} m²/L` : '未提供'], ['涂刷依据', item.coverage_basis ? `${label[item.coverage_basis] ?? item.coverage_basis} · ${item.coat_count ?? '未知'} 遍` : '未提供'], ['备注', item.notes]].map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value || '—'}</dd></div>)}</dl></details>
          <details className="mp-disclosure"><summary><span>来源证据</span><ChevronDown size={15} /></summary><div className="mp-evidence">{item.image_source && <p>图片来源：{item.image_source}</p>}{ctx.workspace === 'demo' && <p>示意纹理来自 Poly Haven（CC0），不代表该型号的实物。</p>}{approved ? <><strong>{source?.name ?? '未关联来源'}</strong><p>{approved.locator || '定位待补'}</p>{document && <a href={url(`documents/${document.id}/file`, ctx.workspace)} target="_blank" rel="noreferrer"><FileText size={14} />{document.filename}<ExternalLink size={13} /></a>}{source?.url && <a href={source.url} target="_blank" rel="noreferrer">打开来源网页<ExternalLink size={13} /></a>}</> : <p>当前材料版本暂无有效的已审参考价。参数仍需结合原始资料核验。</p>}{Array.isArray(item.evidence) && item.evidence.length > 0 && <ul>{item.evidence.map((value, i) => <li key={i}>{readable(value)}</li>)}</ul>}</div></details>
          <details className="mp-disclosure"><summary><span>价格口径</span><ChevronDown size={15} /></summary><dl>{[['是否含税', approved ? label[approved.tax_mode] ?? approved.tax_mode : '待补'], ['税率', approved?.tax_rate != null ? `${Number(approved.tax_rate) * 100}%` : '待补'], ['运费', approved?.freight == null ? '待补' : `${approved.currency} ${approved.freight}`], ['价格范围', approved ? label[approved.scope] ?? approved.scope : '待补'], ['报价日期', approved?.quoted_on], ['有效截止', approved?.valid_until], ['地区', approved?.region]].map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value || '—'}</dd></div>)}</dl><button className="mp-add-quote" onClick={() => ctx.edit('quotes')}><Plus size={15} />新增报价</button></details>
        </> : <div className="mp-inspector-empty"><ImageOff size={30} strokeWidth={1.3} /><p>选择材料查看详情</p></div>}
      </aside>
    </div>
  </div>;
}
