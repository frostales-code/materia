import { useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowRight, Check, ChevronDown, Download, FileText, LockKeyhole, Plus, RefreshCw, Save, Undo2, UnlockKeyhole, X, Map, Table2, SlidersHorizontal, ChartNoAxesColumn, ListChecks, Palette, PaintBucket, Hash, DownloadCloud } from 'lucide-react';
import type { Context, Material } from './types';
import { label, request, url } from './api';
import { issueText } from './Readable';
import type { MaterialFact, WorkbenchBoard as Board, WorkbenchCompliance as Compliance, WorkbenchComputed as Computed, WorkbenchFinish as Finish, WorkbenchPatch as Patch, WorkbenchRequirement as Requirement, WorkbenchResponse as Response, WorkbenchZone as Zone } from './workbenchTypes';
import './workbench.css';
import DrawingSurface from './DrawingSurface';
import WorkbenchMaterialPicker from './WorkbenchMaterialPicker';
import './studioWorkbench.css';

const statusNames: Record<string, string> = { meets: '满足要求', fails: '不满足', insufficient: '缺少证据', conflict: '证据冲突', not_configured: '未设要求', pass: '满足', fail: '不满足', known: '已登记', unknown: '待核实', complete: '完整', partial: '部分可计', blocked: '待补依据', unassigned: '未分配' };
const money = (value: string | null | undefined) => value == null ? '待补' : `¥${Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const number = (value: string | null | undefined) => value == null ? '待确认' : Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 3 });
const unit = (value: string) => label[value] ?? value;
const patchOf = (b: Board): Patch => ({ budget: b.budget, finishes: b.finishes, zones: b.zones, attributes: b.attributes, requirements: b.requirements });
const clone = <T,>(value: T): T => structuredClone(value);
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
function Status({ value }: { value: string }) { return <span className={`wb-status wb-status-${value}`}>{value === 'meets' || value === 'pass' ? '✓ ' : value === 'fails' || value === 'fail' ? '× ' : value === 'not_configured' ? '— ' : '? '}{statusNames[value] ?? value}</span>; }

export default function Workbench({ ctx }: { ctx: Context }) {
  const [boards, setBoards] = useState<Board[]>([]);
  const [currentId, setCurrentId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [retry, setRetry] = useState(0);
  const [saved, setSaved] = useState<Response | null>(null);
  const [draft, setDraft] = useState<Board | null>(null);
  const [preview, setPreview] = useState<Response | null>(null);
  const [history, setHistory] = useState<Board[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<'material' | 'cost' | 'checks'>('material');
  const [budgetInput, setBudgetInput] = useState('');
  const [activeView, setActiveView] = useState<'plan' | 'schedule' | 'comparison' | 'budget' | 'requirements'>('plan');
  const [creating, setCreating] = useState(false);
  const [showBasis, setShowBasis] = useState(false);
  const [newFinish, setNewFinish] = useState('');
  const sequence = useRef(0);
  const loadSequence = useRef(0);
  const saveSequence = useRef(0);
  const workspaceRef = useRef(ctx.workspace); workspaceRef.current = ctx.workspace;
  const boardIdRef = useRef(currentId); boardIdRef.current = currentId;
  const draftRef = useRef<Board | null>(draft); draftRef.current = draft;
  const dirty = !!draft && !!saved && JSON.stringify(patchOf(draft)) !== JSON.stringify(patchOf(saved.board));
  const computed = dirty ? preview?.computed ?? saved?.computed : saved?.computed;
  const fresh = !dirty || (!!preview && !pending && !error);
  const selectedZones = draft?.zones.filter(z => selected.includes(z.id)) ?? [];
  const selectedZone = selectedZones[0];
  const selectionLocked = selectedZones.some(z => z.locked || saved?.board.zones.find(old => old.id === z.id)?.locked);
  const finish = draft?.finishes.find(f => f.id === selectedZone?.finish_id);
  const finishLockedZones = draft?.zones.filter(z => z.finish_id === finish?.id && (z.locked || saved?.board.zones.find(old => old.id === z.id)?.locked)) ?? [];
  const materialLocked = finishLockedZones.length > 0;
  const displayFinishCode = finish?.code || preview?.board.finishes.find(f => f.id === finish?.id)?.code || '待编号';
  const displayBoard = draft ? { ...draft, finishes: draft.finishes.map(f => ({ ...f, code: f.code || preview?.board.finishes.find(p => p.id === f.id)?.code || '' })) } : null;

  useEffect(() => {
    const token = ++loadSequence.current;
    sequence.current++; saveSequence.current++;
    setBoards([]); setCurrentId(''); setSaved(null); setDraft(null); setPreview(null); setHistory([]); setSelected([]); setError(''); setNotice(''); setLoading(true); setPending(false); setSaving(false);
    request<Board[]>(ctx.workspace, 'workbenches').then(data => {
      if (token !== loadSequence.current) return;
      setBoards(data); const previous=localStorage.getItem(`caiyan.board.${ctx.workspace}`);setCurrentId(data.find(b=>b.id===previous)?.id??data[0]?.id??'');
    }).catch(e => { if (token === loadSequence.current) setError(errorText(e)); }).finally(() => { if (token === loadSequence.current) setLoading(false); });
    return () => { loadSequence.current++; sequence.current++; saveSequence.current++; };
  }, [ctx.workspace, retry]);

  useEffect(() => {
    if (!currentId) return;
    localStorage.setItem(`caiyan.board.${ctx.workspace}`,currentId);
    const token = ++loadSequence.current;
    sequence.current++; saveSequence.current++;
    setLoading(true); setSaving(false); setSaved(null); setDraft(null); setPreview(null); setHistory([]); setError(''); setNotice(''); setPending(false);
    request<Response>(ctx.workspace, `workbenches/${currentId}`).then(data => {
      if (token !== loadSequence.current) return;
      setSaved(data); setDraft(clone(data.board)); setBudgetInput(data.board.budget ?? ''); setSelected(data.board.zones[0] ? [data.board.zones[0].id] : []);
    }).catch(e => { if (token === loadSequence.current) setError(errorText(e)); }).finally(() => { if (token === loadSequence.current) setLoading(false); });
    return () => { loadSequence.current++; sequence.current++; saveSequence.current++; };
  }, [currentId, ctx.workspace]);

  useEffect(() => {
    if (!dirty || !draft || !saved) { setPending(false); return; }
    const token = ++sequence.current;
    setPending(true); setError(''); setPreview(null);
    const timer = window.setTimeout(() => {
      request<Response>(ctx.workspace, `workbenches/${draft.id}/preview`, 'POST', { expected_revision: saved.board.revision, patch: patchOf(draft) }).then(data => {
        if (token === sequence.current) { setPreview(data); setPending(false); }
      }).catch(e => { if (token === sequence.current) { setPreview(null); setPending(false); setError(errorText(e)); } });
    }, 450);
    return () => { clearTimeout(timer); sequence.current++; };
  }, [draft, saved, dirty, ctx.workspace]);

  function change(update: (board: Board) => Board) {
    const current = draftRef.current;
    if (!current || saving) return;
    // Native color inputs can emit several changes within a React batch. Apply
    // every edit to the latest local draft, rather than the previous render.
    const next = update(clone(current));
    draftRef.current = next;
    sequence.current++; setPreview(null); setPending(true); setError(''); setNotice('');
    setHistory(h => [...h.slice(-29), clone(current)]); setDraft(next);
  }
  function undo() {
    const previous = history.at(-1); if (!previous || saving) return;
    draftRef.current = previous;
    sequence.current++; setPreview(null); setDraft(previous); setBudgetInput(previous.budget ?? ''); setHistory(history.slice(0, -1)); setError(''); setNotice('已撤销上一次草稿修改。');
  }
  async function createBoard(demo = false) {
    const workspace = ctx.workspace;
    const token = ++loadSequence.current;
    setLoading(true); setError('');
    try {
      const data = await request<Response>(workspace, 'workbenches', 'POST', demo ? { demo: true } : { project_id: projectId || ctx.state.projects[0]?.id });
      if (token !== loadSequence.current || workspaceRef.current !== workspace) return;
      setBoards(v => [...v, data.board]); setCurrentId(data.board.id); setCreating(false);
    } catch (e) { if (token === loadSequence.current) setError(errorText(e)); }
    finally { if (token === loadSequence.current) setLoading(false); }
  }
  async function save() {
    if (!draft || !saved || !dirty || pending || error || !preview) return;
    const token = ++saveSequence.current; const workspace = ctx.workspace; const boardId = draft.id;
    const loadToken = loadSequence.current;
    const isCurrent = () => token === saveSequence.current && loadToken === loadSequence.current && workspaceRef.current === workspace && boardIdRef.current === boardId;
    sequence.current++; setSaving(true); setNotice('');
    try {
      const data = await request<Response>(workspace, `workbenches/${draft.id}`, 'PATCH', { expected_revision: saved.board.revision, patch: patchOf(draft) });
      if (!isCurrent()) return;
      setSaved(data); setDraft(clone(data.board)); setPreview(null); setHistory([]); setBudgetInput(data.board.budget ?? ''); setBoards(v => v.map(b => b.id === data.board.id ? data.board : b)); setNotice(`已保存版本 v${data.board.revision}。导出使用此版本。`);
    } catch (e) { if (isCurrent()) setError(errorText(e)); }
    finally { if (isCurrent()) setSaving(false); }
  }
  function applyBudget() {
    if (!draft) return;
    const value = budgetInput.trim() || null;
    if (value !== null && (!/^\d+(\.\d+)?$/.test(value) || !Number.isFinite(Number(value)))) { setError('预算请输入非负数字，留空表示未设置。'); return; }
    if (error === '预算请输入非负数字，留空表示未设置。') setError('');
    if (draft.budget !== value) change(b => ({ ...b, budget: value }));
  }
  async function adoptMaterial(material: Material): Promise<boolean> {
    if (!saved || dirty || saving || selectionLocked || materialLocked) return false;
    const workspace = ctx.workspace, boardId = saved.board.id;
    const token = ++saveSequence.current, loadToken = loadSequence.current;
    const isCurrent = () => token === saveSequence.current && loadToken === loadSequence.current && workspaceRef.current === workspace && boardIdRef.current === boardId;
    sequence.current++;
    setSaving(true); setError('');
    try {
      const data = await request<Response>(workspace, `workbenches/${boardId}/catalog`, 'POST', { expected_revision: saved.board.revision, material_id: material.id, expected_material_revision: material.revision });
      if (!isCurrent()) return false;
      setSaved(data); setDraft(clone(data.board)); setPreview(null); setHistory([]); setBudgetInput(data.board.budget ?? '');
      setBoards(list => list.map(b => b.id === data.board.id ? data.board : b));
      return true;
    } catch (e) { if (isCurrent()) setError(errorText(e)); return false; }
    finally { if (isCurrent()) setSaving(false); }
  }
  async function adoptRegion(drawingId:string, drawingRevision:number, regionId:string) {
    if (!saved || dirty || saving) return;
    const workspace = ctx.workspace, boardId = saved.board.id;
    const token = ++saveSequence.current, loadToken = loadSequence.current;
    const isCurrent = () => token === saveSequence.current && loadToken === loadSequence.current && workspaceRef.current === workspace && boardIdRef.current === boardId;
    sequence.current++;
    setSaving(true); setError('');
    try {
      const data = await request<Response>(workspace, `workbenches/${boardId}/regions`, 'POST', { expected_revision: saved.board.revision, drawing_id: drawingId, expected_drawing_revision: drawingRevision, region_ids: [regionId] });
      if (!isCurrent()) return;
      setSaved(data); setDraft(clone(data.board)); setPreview(null); setHistory([]); setBudgetInput(data.board.budget ?? '');
      setBoards(list => list.map(b => b.id === data.board.id ? data.board : b));
      const added = data.board.zones.find(z => z.drawing_id === drawingId && z.region_id === regionId);
      if (added) setSelected([added.id]);
      setNotice('边界已加入，选择材料即可应用。');
    } catch (e) { if (isCurrent()) setError(errorText(e)); }
    finally { if (isCurrent()) setSaving(false); }
  }
  const createPanel = <div className="wb-create"><label>源项目<select value={projectId || ctx.state.projects[0]?.id || ''} onChange={e => setProjectId(e.target.value)}><option value="" disabled>选择本地项目</option>{ctx.state.projects.map(p => <option value={p.id} key={p.id}>{p.name} · v{p.revision}</option>)}</select></label><button className="wb-primary" disabled={loading || !ctx.state.projects.length || dirty} onClick={() => void createBoard()}><Plus size={16} />从项目建立</button>{ctx.workspace === 'demo' && <button disabled={loading || dirty} onClick={() => void createBoard(true)}>建立合成示例</button>}<small>建立独立快照，后续资料变化不会自动覆盖本工作台。</small></div>;

  const tabs = [{ id: 'plan', label: '图纸', icon: Map }, { id: 'schedule', label: '材料表', icon: Table2 }, { id: 'comparison', label: '属性', icon: SlidersHorizontal }, { id: 'budget', label: '预算', icon: ChartNoAxesColumn }, { id: 'requirements', label: '要求', icon: ListChecks }] as const;
  return <div className="decision-workbench">
    <header className="wb-header">
      <div className="wb-heading"><h1>选材与预算</h1>{(draft?.synthetic || ctx.workspace === 'demo') && <span className="wb-synthetic">示例工作区 · 非真实报价</span>}</div>
      <div className="wb-toolbar">
        {draft && <><label className="wb-board-select"><span className="wb-sr-only">工作台</span><select aria-label="工作台" value={currentId} disabled={dirty || saving} onChange={e => setCurrentId(e.target.value)}>{boards.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label><span className={`wb-version ${dirty ? 'wb-unsaved' : ''}`}>v{saved?.board.revision} · {dirty ? '未保存' : '已保存'}</span></>}
        <div className="wb-actions"><button className="wb-quiet" disabled={dirty || saving || loading} onClick={() => setCreating(!creating)} aria-expanded={creating}><Plus size={16} />新建工作台</button>{draft && <><button className="wb-quiet" disabled={!history.length || saving} onClick={undo}><Undo2 size={16} />撤销</button><button className="wb-primary" disabled={!dirty || pending || !!error || saving || !preview} onClick={() => void save()}><Save size={16} />{saving ? '保存中…' : '保存版本'}</button></>}</div>
      </div>
    </header>
    {error && <div className="wb-alert wb-error" role="alert"><AlertCircle size={17} /><span>{error}</span>{!draft && <button onClick={() => setRetry(v => v + 1)}>重试</button>}</div>}
    {notice && <p className="wb-feedback" role="status"><Check size={14} />{notice}</p>}
    {creating && createPanel}
    {!draft ? <section className="wb-empty"><div className="wb-empty-mark"><FileText size={32} /></div><h2>{loading ? '正在读取工作台…' : '从一个项目开始选材'}</h2><p>采用项目已确认的区域、数量和报价，建立独立工作台。</p>{!loading && !creating && createPanel}<div className="wb-actions"><button onClick={() => ctx.navigate('projects')}>查看项目<ArrowRight size={15} /></button><button onClick={() => ctx.navigate('materials')}>维护材料资料<ArrowRight size={15} /></button></div></section> : <>
      <div className="wb-view-nav"><div className="wb-tabs" role="tablist" aria-label="工作台功能">{tabs.map((tab, index) => <button key={tab.id} id={`wb-tab-${tab.id}`} role="tab" aria-selected={activeView === tab.id} aria-controls={`wb-panel-${tab.id}`} tabIndex={activeView === tab.id ? 0 : -1} className={activeView === tab.id ? 'active' : ''} onClick={() => setActiveView(tab.id)} onKeyDown={e => { const next = e.key === 'ArrowRight' ? (index + 1) % tabs.length : e.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1; if (next >= 0) { e.preventDefault(); setActiveView(tabs[next].id); (e.currentTarget.parentElement?.children[next] as HTMLButtonElement)?.focus(); } }}><tab.icon size={16}/>{tab.label}</button>)}</div><button className="wb-cost-peek wb-quiet" onClick={() => setActiveView('budget')}>{!draft.zones.length ? '尚未登记材料区域' : pending ? '正在重算…' : !fresh ? '计算未更新' : <>{computed?.estimate.total == null ? '已计' : '概算'} {money(computed?.estimate.known_subtotal)}{computed?.estimate.total == null && <span> · {computed?.estimate.missing.length ?? 0} 项待补</span>}</>}</button></div>
      {!fresh && <div className="wb-alert wb-warning">当前修改尚未完成计算，图表暂显示上次结果。</div>}
      <section className="wb-view" hidden={activeView !== 'plan'} id="wb-panel-plan" role="tabpanel" aria-labelledby="wb-tab-plan" tabIndex={0}>
      <div className={`wb-main ${saving ? 'wb-saving' : ''} ${draft.zones.length ? '' : 'wb-drawing-only'}`}>
        <section className="wb-map-panel"><div className="wb-section-title"><h2>图纸</h2><div className="wb-segment" aria-label="数据表达">{([['material', '饰面'], ['cost', '费用'], ['checks', '要求']] as const).map(([value, title]) => <button key={value} className={mode === value ? 'active' : ''} aria-pressed={mode === value} onClick={() => setMode(value)}>{title}</button>)}</div></div><DrawingSurface key={draft.id} ctx={ctx} board={displayBoard!} computed={computed} mode={mode} selected={selected} onSelect={id => setSelected([id])} onAdoptRegion={adoptRegion} adoptionDisabled={dirty || saving} /><div className="wb-map-footer"><span>{mode === 'material' ? '材料叠加仅对应已确认的图纸区域。' : mode === 'cost' ? '显示分摊费用；合并采购不重复计费。' : '仅检查已配置要求，不代表完整法规审查。'}</span>{selectedZones.length > 0 && <strong>已选 {selectedZones.length} 区域</strong>}</div></section>
        {draft.zones.length > 0 && <aside className="wb-inspector" aria-label="选区材料">
          <div className="wb-section-title"><div><h2>{selectedZones.length > 1 ? `${displayFinishCode} · ${selectedZones.length} 个区域` : selectedZone?.name || '选择区域'}</h2>{selectedZone && <p>{unit(selectedZone.surface_type)} · {selectedZones.length > 1 ? selectedZones.map(z => z.name).join('、') : `${number(selectedZone.quantity)} ${unit(selectedZone.unit)}`}</p>}</div>{selectedZone && <button className="wb-quiet" disabled={saving} aria-label={selectedZones.every(z => z.locked) ? '解锁所选区域' : '锁定所选区域'} onClick={() => change(b => ({ ...b, zones: b.zones.map(z => selected.includes(z.id) ? { ...z, locked: !selectedZones.every(s => s.locked) } : z) }))}>{selectedZones.every(z => z.locked) ? <UnlockKeyhole size={15} /> : <LockKeyhole size={15} />}{selectedZones.every(z => z.locked) ? '解锁' : '锁定'}</button>}</div>
          {selectedZone && finish ? <>
            <div className="wb-inspector-block"><label><span className="wb-inline-title">项目饰面<Status value={computed?.compliance[selectedZone.id]?.status ?? 'not_configured'} /></span><select aria-label="项目饰面" disabled={selectionLocked || saving} value={finish.id} onChange={e => change(b => ({ ...b, zones: b.zones.map(z => selected.includes(z.id) ? { ...z, finish_id: e.target.value } : z) }))}>{displayBoard!.finishes.map(f => <option value={f.id} key={f.id}>{f.code || '待编号'} · {f.name}</option>)}</select></label>{selectionLocked && <small className="wb-lock-note">先解锁并保存版本，再调整饰面。</small>}</div>
            <div className="studio-hatch-control"><div><PaintBucket size={14}/><span>区域填充</span><label title="自定义填充颜色"><span className="wb-sr-only">填充颜色</span><input type="color" aria-label="填充颜色" disabled={selectionLocked||saving} value={selectedZone.hatch_color||'#6f8fa6'} onChange={e=>{const color=e.currentTarget.value;change(b=>({...b,zones:b.zones.map(z=>selected.includes(z.id)?{...z,hatch_color:color}:z)}))}}/></label></div>
              <div className="studio-hatch-options" aria-label="填充预设颜色">{[['蓝','#5678ff'],['紫','#9275dc'],['琥珀','#c08b33'],['玫红','#dd708b']].map(([name,color])=><button key={color} title={`填充颜色：${name}`} aria-label={`填充颜色：${name}`} aria-pressed={selectedZone.hatch_color?.toLowerCase()===color} disabled={selectionLocked||saving} onClick={()=>change(b=>({...b,zones:b.zones.map(z=>selected.includes(z.id)?{...z,hatch_color:color}:z)}))}><span style={{display:'block',width:15,height:15,borderRadius:'50%',background:color}}/></button>)}</div>
              <div className="studio-hatch-options">{(['solid','diagonal','cross','dots'] as const).map((pattern,i)=><button key={pattern} disabled={selectionLocked||saving} aria-label={['实心填充','斜线填充','交叉填充','点状填充'][i]} aria-pressed={(selectedZone.hatch_pattern||'solid')===pattern} className={(selectedZone.hatch_pattern||'solid')===pattern?'active':''} onClick={()=>change(b=>({...b,zones:b.zones.map(z=>selected.includes(z.id)?{...z,hatch_pattern:pattern}:z)}))}><span className={`hatch-sample ${pattern}`}/></button>)}</div>
            </div>
            {materialLocked&&!selectionLocked&&<small className="wb-lock-note"><LockKeyhole size={14}/>同饰面含锁定区域；解锁保存或使用独立饰面。</small>}
            <WorkbenchMaterialPicker key={`${finish.id}-${finish.material_id}-${finish.quote_id}`} ctx={ctx} board={draft} finish={finish} disabled={selectionLocked||materialLocked||saving} canImport={!dirty&&!selectionLocked&&!materialLocked} onImport={adoptMaterial} onChange={f=>{if(selectionLocked||materialLocked||saving)return;change(b=>({...b,finishes:b.finishes.map(old=>old.id===f.id?f:old)}))}}/>

            <details className="wb-check-detail"><summary>检查依据<ChevronDown size={14} /></summary>{selectedZone.drawing_id && <small>图纸 v{selectedZone.drawing_revision ?? '待确认'} · 第 {selectedZone.page ?? 1} 页</small>}{selectedZones.map(z => <div key={z.id}><h4>{z.name}</h4><CheckList compliance={computed?.compliance[z.id]} /></div>)}</details>
            <details className="wb-add-finish"><summary><Plus size={15} />新增独立饰面</summary><label>饰面名称<input value={newFinish} onChange={e => setNewFinish(e.target.value)} placeholder="例如：会议室地面" disabled={saving} /></label><button disabled={!newFinish.trim() || saving} onClick={() => { const f: Finish = { id: crypto.randomUUID(), code: '', name: newFinish.trim(), material_id: null, material_revision: null, quote_id: null, quote_revision: null }; change(b => ({ ...b, finishes: [...b.finishes, f] })); setNewFinish(''); }}><Plus size={15} />添加未分配饰面</button><small>自动编号，添加后在上方分配。</small></details>
          </> : <div className="wb-inline-empty">点选区域查看材料。{!draft.zones.length && '请在源项目添加区域后，建立新的工作台。'}</div>}
        </aside>}
      </div>
      </section>
      <section className="wb-view" hidden={activeView !== 'schedule'} id="wb-panel-schedule" role="tabpanel" aria-labelledby="wb-tab-schedule" tabIndex={0}><div className="wb-view-heading"><div><h2>材料表</h2><p>{draft.finishes.length} 项饰面 · 点选编号返回选材</p></div><div className="wb-actions"><span className="wb-export-state">{dirty ? '保存后导出' : `导出 v${saved?.board.revision}`}</span><a aria-label="导出 CSV" title="导出已保存材料表" className={`wb-button ${dirty || saving ? 'disabled' : ''}`} aria-disabled={dirty || saving} href={dirty || saving ? undefined : url(`workbenches/${draft.id}/export?format=csv`, ctx.workspace)}><Download size={15} />CSV</a><a className={`wb-button ${dirty || saving ? 'disabled' : ''}`} aria-disabled={dirty || saving} target="_blank" rel="noreferrer" href={dirty || saving ? undefined : url(`workbenches/${draft.id}/export?format=html`, ctx.workspace)}><FileText size={15} />打印版</a></div></div><Schedule board={displayBoard!} computed={computed} selected={selected} select={ids => { setSelected(ids); setActiveView('plan'); }} /></section>
      <section className="wb-view" hidden={activeView !== 'comparison'} id="wb-panel-comparison" role="tabpanel" aria-labelledby="wb-tab-comparison" tabIndex={0}><div className="wb-view-heading"><div><h2>属性与证据</h2><p>比较性能，追溯每一项判定依据。</p></div></div><Comparison key={draft.id} board={draft} computed={computed} surface={selectedZone?.surface_type} disabled={saving} change={change} /></section>
      <section className="wb-view" hidden={activeView !== 'budget'} id="wb-panel-budget" role="tabpanel" aria-labelledby="wb-tab-budget" tabIndex={0}>
      <div className="wb-budget-strip">
        <label>项目预算<span className="wb-money-input"><span>¥</span><input aria-label="项目预算" inputMode="decimal" placeholder="未设置" value={budgetInput} disabled={saving} onChange={e => setBudgetInput(e.target.value)} onBlur={applyBudget} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></span></label>
        <div><span>{computed?.estimate.total == null ? '已计金额' : '概算总额'}</span><strong>{money(computed?.estimate.known_subtotal)}</strong>{computed?.estimate.total == null && <small className="wb-incomplete">总额不完整 · {computed?.estimate.missing.length ?? 0} 项待补</small>}</div>
        <div><span>{Number(computed?.budget_gap) < 0 ? '超出预算' : '预算余量'}</span><strong className={Number(computed?.budget_gap) < 0 ? 'wb-negative' : ''}>{draft.budget == null ? '未设预算' : computed?.budget_gap == null ? '待完整概算' : money(String(Math.abs(Number(computed.budget_gap))))}</strong></div>
        <div className="wb-calculation"><span role="status">{pending ? '正在重算…' : !fresh ? '计算未更新' : dirty ? '草稿已重算' : '已保存概算'}</span><small>{unit(draft.estimate_mode)} · {unit(draft.cost_boundary)}</small><small>{draft.region || '地区未设置'} · {draft.as_of}</small><button className="wb-quiet" aria-expanded={showBasis} onClick={() => setShowBasis(!showBasis)}>计价依据{computed?.warnings.length ? ` · ${computed.warnings.length} 条提示` : ''}<ChevronDown size={14} /></button></div>
      </div>
      {showBasis && <section className="wb-basis" aria-label="计价依据"><p>{draft.region || '地区未设置'} · {draft.as_of} · {unit(draft.estimate_mode)} · {unit(draft.cost_boundary)}</p><p>使用工作台内的产品与报价快照；新资料不会自动覆盖当前版本。</p>{computed?.warnings.map((w, i) => <p key={i}><AlertCircle size={13} />{w}</p>)}</section>}
      <BudgetDistribution board={displayBoard!} computed={computed} />
      {!!computed?.estimate.missing.length && <details className="wb-missing"><summary><AlertCircle size={15} />费用待补 · {computed.estimate.missing.length} 项<ChevronDown size={14} /></summary><ul>{computed.estimate.missing.map((item, i) => <li key={i}>{issueText(item, draft.zones.map(z => { const f = draft.finishes.find(finish => finish.id === z.finish_id); return { ...z, room: z.name, name: z.name, material_id: f?.material_id ?? null, quote_id: f?.quote_id ?? null, quote_revision: f?.quote_revision ?? null, merge_group: '', batch: z.batch ?? '', delivery_batch: z.delivery_batch ?? '', purchase_override: z.purchase_override ?? null, drawing_id: z.drawing_id ?? null, region_id: z.region_id ?? null, notes: '' }; }))}</li>)}</ul></details>}      <Procurement board={displayBoard!} computed={computed} />
      </section>
      <section className="wb-view" hidden={activeView !== 'requirements'} id="wb-panel-requirements" role="tabpanel" aria-labelledby="wb-tab-requirements" tabIndex={0}><div className="wb-view-heading"><div><h2>项目要求</h2><p>配置需要核对的材料性能与适用部位。</p></div></div><Requirements key={draft.id} board={draft} disabled={saving} change={change} /></section>

    </>}
  </div>;
}

function FinishEditor({ board, finish, displayCode, savedLockedIds, disabled, onChange }: { board: Board; finish: Finish; displayCode: string; savedLockedIds: string[]; disabled: boolean; onChange: (f: Finish) => void }) {
  const [materialId, setMaterialId] = useState(finish.material_id ?? '');
  const [quoteId, setQuoteId] = useState(finish.quote_id ?? '');
  const scope = board.zones.filter(z => z.finish_id === finish.id);
  const locked = scope.filter(z => z.locked || savedLockedIds.includes(z.id));
  const material = board.materials.find(m => m.id === materialId);
  const quotes = board.quotes.filter(q => q.material_id === materialId && q.material_revision === material?.revision);
  const quote = quotes.find(q => q.id === quoteId);
  const currentQuote = board.quotes.find(q => q.id === finish.quote_id);
  const changed = materialId !== (finish.material_id ?? '') || quoteId !== (finish.quote_id ?? '');
  return <div className="wb-inspector-block wb-product">
    <div className="wb-product-summary"><span>当前产品</span><strong>{board.materials.find(m => m.id === finish.material_id)?.name || '产品待定'}</strong><small>{board.materials.find(m => m.id === finish.material_id)?.spec || '规格待补'}</small><div className="wb-quote-summary">{finish.quote_id ? <><strong>¥{currentQuote?.unit_price ?? '待补'}</strong><span>/{unit(currentQuote?.price_unit ?? '')}</span><small>{unit(currentQuote?.status ?? '')}</small></> : <span className="wb-incomplete">报价待定</span>}</div>{currentQuote && <small>{unit(currentQuote.tax_mode)} · {unit(currentQuote.scope)}</small>}</div>
    <details className="wb-change-product"><summary><span>更换产品与报价</span><span className="wb-scope-count">{scope.length} 个区域</span><ChevronDown size={14} /></summary><div className="wb-product-fields"><p className="wb-scope">影响 {displayCode} 的全部 {scope.length} 个区域。</p><label>产品<select value={materialId} disabled={disabled || !!locked.length} onChange={e => { setMaterialId(e.target.value); setQuoteId(''); }}><option value="">产品待定</option>{board.materials.map(m => <option value={m.id} key={m.id}>{m.name} · {m.spec}</option>)}</select></label><label>快照报价<select value={quoteId} disabled={disabled || !!locked.length || !materialId} onChange={e => setQuoteId(e.target.value)}><option value="">报价待定</option>{quotes.map(q => <option value={q.id} key={q.id}>{board.suppliers.find(s => s.id === q.supplier_id)?.name ?? '供应商待补'} · ¥{q.unit_price}/{unit(q.price_unit)} · {unit(q.status)} · v{q.revision}</option>)}</select></label>{quote && <small>{unit(quote.tax_mode)} · {unit(quote.scope)} · 有效期 {quote.valid_until ?? '待补'}{quote.review_note && <><br />{quote.review_note}</>}</small>}{!!locked.length && <p className="wb-lock-note"><LockKeyhole size={14} />{locked.map(z => z.name).join('、')}已锁定。先解锁并保存。</p>}<button disabled={!changed || disabled || !!locked.length} onClick={() => onChange({ ...finish, material_id: material?.id ?? null, material_revision: material?.revision ?? null, quote_id: quote?.id ?? null, quote_revision: quote?.revision ?? null })}>应用到全部 {scope.length} 个区域</button>{changed && <small>待应用；应用后仍需保存版本。</small>}</div></details>
  </div>;
}

function Schedule({ board, computed, selected, select }: { board: Board; computed?: Computed; selected: string[]; select: (ids: string[]) => void }) {
  const computedRows = computed?.schedule ?? [];
  const rows = [...computedRows, ...board.finishes.filter(f => !computedRows.some(r => r.finish_id === f.id)).map(f => ({ finish_id: f.id, code: f.code, name: f.name, material_name: board.materials.find(m => m.id === f.material_id)?.name ?? '产品待定', spec: board.materials.find(m => m.id === f.material_id)?.spec ?? '', zone_ids: [] as string[], net_quantity: null, unit: '', amount: null, known_amount: '0', status: 'unassigned', compliance_status: 'not_configured', purchase_quantity: null, purchase_unit: '' }))];
  return <div><div className="wb-table-scroll"><table className="wb-schedule"><thead><tr><th>饰面 / 应用区域</th><th>产品 / 规格</th><th>净量</th><th>分摊采购量</th><th>费用</th><th>项目检查</th></tr></thead><tbody>{rows.map(row => <tr key={`${row.finish_id}-${row.unit}`} className={row.zone_ids.some(id => selected.includes(id)) ? 'selected' : ''}><td><button className="wb-table-select" disabled={!row.zone_ids.length} onClick={() => select(row.zone_ids)} aria-label={`选择 ${row.code} 全部 ${row.zone_ids.length} 个区域`}><strong>{row.code || '待编号'}</strong> {row.name}</button><small>{row.zone_ids.map(id => board.zones.find(z => z.id === id)?.name).filter(Boolean).join('、') || '尚未分配区域'}</small></td><td>{row.material_name || '产品待定'}<small>{row.spec || '规格待补'}</small></td><td className="wb-numeric">{number(row.net_quantity)} {unit(row.unit)}</td><td className="wb-numeric">{number(row.purchase_quantity)} {unit(row.purchase_unit)}</td><td className="wb-numeric">{row.status === 'unassigned' ? '未分配' : row.amount == null ? row.status === 'blocked' ? <>待计价<small>缺少数量或价格依据</small></> : <>已计 {money(row.known_amount)}<small>总额待补</small></> : money(row.amount)}</td><td><Status value={row.compliance_status || 'not_configured'} />{row.status !== 'complete' && <small>{row.status === 'unassigned' ? '未分配区域' : statusNames[row.status] ?? row.status}</small>}</td></tr>)}</tbody></table>{!rows.length && <p className="wb-inline-empty">暂无可读取材料表。请检查后端计算与项目区域。</p>}</div></div>;
}

function Procurement({ board, computed }: { board: Board; computed?: Computed }) {
  return <details className="wb-procurement"><summary>采购明细 · 分摊量非下单量<ChevronDown size={14} /></summary><p className="wb-section-caption">以上饰面行按净量分摊采购量。下表列出后端兼容采购组的实际采购量，包装与起订按采购组核算。</p><div className="wb-table-scroll"><table><thead><tr><th>材料 / 所含区域</th><th>含损耗需求</th><th>实际采购量 / 包装数</th><th>费用 / 状态</th></tr></thead><tbody>{computed?.estimate.groups.map((g, i) => <tr key={i}><td>{board.materials.find(m => m.id === g.material_id)?.name ?? '产品待定'}<small>{Array.isArray(g.line_ids) ? g.line_ids.map(id => board.zones.find(z => z.id === id)?.name).filter(Boolean).join('、') : '区域待补'}</small></td><td className="wb-numeric">{g.required_quantity == null ? '待确认' : String(g.required_quantity)} {unit(String(g.unit ?? ''))}</td><td className="wb-numeric">{g.purchase_quantity == null ? '待确认' : String(g.purchase_quantity)} {unit(String(g.unit ?? ''))}<small>包装数 {g.pack_count == null ? '待确认' : String(g.pack_count)}</small></td><td className="wb-numeric">{g.amount == null ? '总额待补' : money(String(g.amount))}<small>{statusNames[String(g.status)] ?? String(g.status)}</small></td></tr>)}</tbody></table></div></details>;
}

function BudgetDistribution({ board, computed }: { board: Board; computed?: Computed }) {
  const rows = computed?.schedule ?? [];
  const knownTotal = rows.reduce((total, row) => total + Number(row.known_amount), 0);
  const share = (value: string) => knownTotal > 0 ? Number(value) / knownTotal * 100 : 0;
  return <section className="wb-budget-distribution"><h2>费用分配</h2><p>按饰面汇总的采购费用分摊，未知金额保留待补。</p><div className="wb-table-scroll"><table><thead><tr><th>饰面 / 区域</th><th>已计费用占比</th><th>金额</th><th>状态</th></tr></thead><tbody>{rows.map(row => <tr key={`${row.finish_id}-${row.unit}`}><td><strong>{row.code} · {row.name}</strong><small>{row.zone_ids.map(id => board.zones.find(z => z.id === id)?.name).join('、')}</small></td><td><div className="wb-cost-track" aria-hidden="true"><span style={{ width: `${share(row.known_amount)}%` }} /></div><small>{knownTotal > 0 && row.status !== 'blocked' && row.status !== 'unassigned' ? `${share(row.known_amount).toFixed(1)}%` : '待计价'}</small></td><td className="wb-numeric">{row.status === 'unassigned' ? '未分配' : row.status === 'blocked' ? '待计价' : money(row.known_amount)}<small className="wb-budget-status-inline">{statusNames[row.status] ?? row.status}</small></td><td>{statusNames[row.status] ?? row.status}</td></tr>)}</tbody></table></div>{!rows.length && <p className="wb-inline-empty">尚无已登记材料区域。请先在项目中确认数量。</p>}</section>;
}

function CheckList({ compliance }: { compliance?: Compliance }) {
  if (!compliance?.checks.length) return <p className="wb-section-caption">未配置适用要求，不表示已满足。</p>;
  return <div className="wb-check-list">{compliance.checks.map((check, i) => <div key={`${check.requirement_id}-${i}`}><div className="wb-inline-title"><strong>{check.label}</strong><Status value={check.status} /></div><p>实际：{check.actual ?? '待补'}　要求：{check.expected}</p><small>{check.reason}</small>{(check.source || check.locator) && <small>依据：{check.source || '来源未注明'} {check.locator}</small>}</div>)}</div>;
}

function Comparison({ board, computed, surface, disabled, change }: { board: Board; computed?: Computed; surface?: string; disabled: boolean; change: (fn: (b: Board) => Board) => void }) {
  const [materialId, setMaterialId] = useState(board.materials[0]?.id ?? '');
  const [editing, setEditing] = useState<MaterialFact | null>(null);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editorError, setEditorError] = useState('');
  const material = board.materials.find(m => m.id === materialId);
  const metrics = [...new Set([...board.requirements.map(r => r.metric), ...board.attributes.map(a => a.metric)])];
  const scopeCandidates = surface ? computed?.candidates_by_surface?.[surface] : undefined;
  function addFact() { if (!material) return; setEditingIndex(null); setEditorError(''); setEditing({ material_id: material.id, material_revision: material.revision, metric: '', label: '', value: null, unit: '', method: '', standard: '', state: 'unknown', source: '', locator: '', reviewed: false }); }
  return <div className="wb-comparison"><p className="wb-scope">候选检查范围：{scopeCandidates ? `所选${unit(surface!)}` : '全部已配置项目要求'}。候选状态只针对本快照记录的证据；报价是否可计由概算另行判断。</p><div className="wb-table-scroll"><table className="wb-matrix"><thead><tr><th>关注属性</th>{board.materials.map(m => <th key={m.id}><button className={materialId === m.id ? 'wb-table-select active' : 'wb-table-select'} onClick={() => { setMaterialId(m.id); setEditing(null); }}>{m.name}</button><small>{m.spec}</small><Status value={(scopeCandidates ?? computed?.candidates)?.[m.id]?.status ?? 'not_configured'} /></th>)}</tr></thead><tbody>{metrics.map(metric => <tr key={metric}><th>{board.requirements.find(r => r.metric === metric)?.label ?? board.attributes.find(a => a.metric === metric)?.label ?? metric}<small>{metric}</small></th>{board.materials.map(m => { const facts = board.attributes.filter(a => a.material_id === m.id && a.metric === metric); return <td key={m.id}>{facts.length ? facts.map((f, i) => <button key={i} className="wb-fact-cell" disabled={disabled} onClick={() => { setMaterialId(m.id); setEditingIndex(board.attributes.indexOf(f)); setEditorError(''); setEditing(clone(f)); }}><strong>{f.value ?? '待补'} {f.unit}</strong><small>{f.state === 'conflict' ? '证据冲突' : f.reviewed ? '已人工复核' : '未人工复核'}</small><small>{f.source || '来源未登记'}{f.locator ? ` · ${f.locator}` : ''}</small></button>) : <span className="wb-unknown">缺少属性证据</span>}</td>; })}</tr>)}</tbody></table>{!metrics.length && <p className="wb-inline-empty">先配置关注要求或登记材料属性证据，再比较候选。没有要求时不显示“满足”。</p>}</div><div className="wb-evidence-editor">{editorError && <p className="wb-alert wb-error wb-span-two" role="alert">{editorError}</p>}<div><div className="wb-inline-title"><h3>人工维护材料属性</h3><button disabled={!material || disabled} onClick={addFact}><Plus size={15} />登记属性</button></div><label>当前产品<select value={materialId} onChange={e => { setMaterialId(e.target.value); setEditing(null); }}>{board.materials.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</select></label>{material && <CheckList compliance={(scopeCandidates ?? computed?.candidates)?.[material.id]} />}</div>{editing && material && <FactForm key={`${editingIndex ?? 'new'}-${editing.material_id}-${editing.metric}-${editing.source}-${editing.locator}`} initial={editing} material={material} disabled={disabled} cancel={() => setEditing(null)} save={fact => { if (editingIndex !== null && JSON.stringify(board.attributes[editingIndex]) !== JSON.stringify(editing)) { setEditorError('这条证据已在当前草稿中变化，请重新选择后编辑，避免覆盖其他记录。'); return; } change(b => { const attributes = [...b.attributes]; if (editingIndex !== null) { if (JSON.stringify(attributes[editingIndex]) !== JSON.stringify(editing)) return b; attributes[editingIndex] = fact; } else attributes.push(fact); return { ...b, attributes }; }); setEditing(null); setEditingIndex(null); setEditorError(''); }} />}</div></div>;
}

function FactForm({ initial, material, disabled, cancel, save }: { initial: MaterialFact; material: Material; disabled: boolean; cancel: () => void; save: (fact: MaterialFact) => void }) {
  const [fact, setFact] = useState(initial);
  const set = (key: keyof MaterialFact, value: string | boolean | null) => setFact(f => ({ ...f, [key]: value, ...(key === 'reviewed' ? {} : { reviewed: false }), ...(key === 'state' && value === 'unknown' ? { value: null } : {}) }));
  return <form className="wb-edit-form" onSubmit={e => { e.preventDefault(); save({ ...fact, material_revision: material.revision }); }}><div className="wb-inline-title"><h3>{material.name} · v{material.revision} 属性证据</h3><button type="button" aria-label="关闭属性编辑" onClick={cancel}><X size={15} /></button></div><div className="wb-form-grid"><label>属性标识<input required value={fact.metric} placeholder="如 fire_class" onChange={e => set('metric', e.target.value)} /></label><label>显示名称<input required value={fact.label} placeholder="如燃烧性能" onChange={e => set('label', e.target.value)} /></label><label>实测 / 报告值<input value={fact.value ?? ''} onChange={e => { const v = e.target.value; setFact(f => ({ ...f, value: v || null, state: !v ? 'unknown' : f.state === 'unknown' ? 'known' : f.state, reviewed: false })); }} /></label><label>单位<input value={fact.unit} placeholder="无单位可留空" onChange={e => set('unit', e.target.value)} /></label><label>检测方法<input value={fact.method} onChange={e => set('method', e.target.value)} /></label><label>标准与版本<input value={fact.standard} onChange={e => set('standard', e.target.value)} /></label><label>证据状态<select value={fact.state} onChange={e => set('state', e.target.value)}><option value="known">已登记明确值</option><option value="unknown">待核实</option><option value="conflict">来源冲突</option></select></label><label>来源记录<input value={fact.source} placeholder="报告名或来源地址" onChange={e => set('source', e.target.value)} /></label><label className="wb-span-two">页码 / 条款 / 定位<input value={fact.locator} onChange={e => set('locator', e.target.value)} /></label></div><label className="wb-checkbox"><input type="checkbox" checked={fact.reviewed} onChange={e => set('reviewed', e.target.checked)} />我已人工核对该产品版本、报告值和来源适用范围</label><small>仅写入项目快照，未复核证据不能通过检查。方法、标准、单位须与要求一致。</small><button className="wb-primary" disabled={disabled} type="submit">更新属性草稿</button></form>;
}

function Requirements({ board, disabled, change }: { board: Board; disabled: boolean; change: (fn: (b: Board) => Board) => void }) {
  const [editing, setEditing] = useState<Requirement | null>(null);
  return <div className="wb-requirements"><div className="wb-inline-title"><p>登记项目关注的性能条件。此清单由人工配置，不自动识别适用法规。</p><button disabled={disabled} onClick={() => setEditing({ id: crypto.randomUUID(), label: '', metric: '', operator: 'in', value: '', unit: '', method: '', standard: '', surface_type: 'floor' })}><Plus size={15} />添加要求</button></div><div className="wb-table-scroll"><table><thead><tr><th>要求 / 适用部位</th><th>判定条件</th><th>方法 / 标准</th><th>操作</th></tr></thead><tbody>{board.requirements.map(r => <tr key={r.id}><td><strong>{r.label}</strong><small>{unit(r.surface_type)} · {r.metric}</small></td><td>{r.operator === 'in' ? '允许值' : r.operator === 'gte' ? '不低于' : '不高于'} {r.value} {r.unit}</td><td>{r.method || '未指定方法'}<small>{r.standard || '未指定标准'}</small></td><td><button disabled={disabled} onClick={() => setEditing(clone(r))}>编辑</button><button disabled={disabled} onClick={() => change(b => ({ ...b, requirements: b.requirements.filter(old => old.id !== r.id) }))}>移除草稿要求</button></td></tr>)}</tbody></table>{!board.requirements.length && <p className="wb-inline-empty">未配置要求；所有区域与候选显示“未设要求”。</p>}</div>{editing && <RequirementForm key={editing.id} initial={editing} disabled={disabled} cancel={() => setEditing(null)} save={requirement => { change(b => ({ ...b, requirements: b.requirements.some(r => r.id === requirement.id) ? b.requirements.map(r => r.id === requirement.id ? requirement : r) : [...b.requirements, requirement] })); setEditing(null); }} />}</div>;
}

function RequirementForm({ initial, disabled, cancel, save }: { initial: Requirement; disabled: boolean; cancel: () => void; save: (r: Requirement) => void }) {
  const [value, setValue] = useState(initial);
  const set = (key: keyof Requirement, v: string) => setValue(r => ({ ...r, [key]: v }));
  return <form className="wb-edit-form wb-requirement-form" onSubmit={e => { e.preventDefault(); save(value); }}><div className="wb-inline-title"><h3>项目要求</h3><button type="button" onClick={cancel} aria-label="关闭要求编辑"><X size={15} /></button></div><div className="wb-form-grid"><label>要求名称<input required value={value.label} onChange={e => set('label', e.target.value)} /></label><label>属性标识<input required value={value.metric} placeholder="与材料属性标识相同" onChange={e => set('metric', e.target.value)} /></label><label>适用表面<select value={value.surface_type} onChange={e => set('surface_type', e.target.value)}>{['floor', 'wall', 'ceiling', 'other', 'all'].map(s => <option key={s} value={s}>{s === 'all' ? '所有表面' : unit(s)}</option>)}</select></label><label>判定方式<select value={value.operator} onChange={e => set('operator', e.target.value)}><option value="in">属于明确允许值</option><option value="gte">不低于（数字）</option><option value="lte">不高于（数字）</option></select></label><label>要求值<input required value={value.value} placeholder={value.operator === 'in' ? '如 A1,A2（逗号分隔）' : '明确数值'} onChange={e => set('value', e.target.value)} /></label><label>单位<input value={value.unit} onChange={e => set('unit', e.target.value)} /></label><label>检测方法<input value={value.method} onChange={e => set('method', e.target.value)} /></label><label>标准与版本<input value={value.standard} onChange={e => set('standard', e.target.value)} /></label></div><small>不推定等级排序或跨标准等效；单位、检测方法和标准版本必须匹配。</small><button type="submit" className="wb-primary" disabled={disabled}>更新要求草稿</button></form>;
}
