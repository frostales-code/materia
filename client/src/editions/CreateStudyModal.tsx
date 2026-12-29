import { useEffect, useRef, useState } from 'react';
import { request } from '@/api';
import type { Workspace } from '@/types';
import type { WorkbenchBoard } from '@/workbenchTypes';
import type { StudyResult } from './useAuroraEngine';
import { eligibleZones, floorMaterials, fromWorkbench, quickProject } from './projectCreation';

export function CreateStudyModal({ onClose, onCreated }: {
  onClose: () => void; onCreated: (data: StudyResult, ws: Workspace) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [existing, setExisting] = useState(false);
  const [name, setName] = useState('');
  const [region, setRegion] = useState('');
  const [date, setDate] = useState('');
  const [ws, setWs] = useState<Workspace>('local');
  const [loading, setLoading] = useState(false);
  const [boards, setBoards] = useState<WorkbenchBoard[]>([]);
  const [boardId, setBoardId] = useState('');
  const [zones, setZones] = useState<string[]>([]);
  const [material, setMaterial] = useState('');
  const [quote, setQuote] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const board = boards.find(b => b.id === boardId);

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    setBoards([]); setBoardId(''); setError('');
    setLoading(existing);
    if (!existing) return;
    const ctrl = new AbortController();
    request<WorkbenchBoard[]>(ws, 'workbenches', 'GET', undefined, { signal: ctrl.signal })
      .then(list => { if (!ctrl.signal.aborted) { setBoards(list); setBoardId(list[0]?.id ?? ''); } })
      .catch(err => { if (!ctrl.signal.aborted) setError(String(err)); })
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    return () => ctrl.abort();
  }, [ws, existing]);

  useEffect(() => { setZones([]); setMaterial(''); setQuote(''); }, [board]);
  const reason = !existing ? undefined
    : loading ? '正在载入工作台…'
    : !board ? '请选择有已确认区域的工作台或改用空白项目'
    : !zones.length ? '请选择已确认的地面区域'
    : !material ? '请选择基准地面材料' : undefined;
  async function submit() {
    setError('');
    try {
      if (existing && !board) throw new Error('请选择已有工作台。');
      const payload = existing && board ? fromWorkbench(name, board, zones, material, quote) : quickProject(name, region, date);
      const workspace = existing ? ws : 'local';
      setSaving(true);
      const data = await request<StudyResult>(workspace, existing ? 'poc/studies' : 'poc/studies/quick', 'POST', payload);
      onCreated(data, workspace);
      onClose();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); setSaving(false); }
  }
  return <dialog ref={dialog} className="dt-create" role="dialog" aria-labelledby="create-study-title"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <form onSubmit={event => { event.preventDefault(); if (!saving) void submit(); }}>
      <h2 id="create-study-title">新建正式项目</h2>
      <div className="dt-create-inputs">
        <fieldset disabled={saving}>
          <label htmlFor="cs-source">项目来源<select id="cs-source" name="study_source" value={existing ? 'board' : 'blank'} onChange={e => setExisting(e.target.value === 'board')}>
            <option value="blank">空白项目</option><option value="board">已有工作台</option>
          </select></label>
          <label htmlFor="cs-name">项目名称<input id="cs-name" name="study_name" autoFocus required maxLength={200} value={name} onChange={e => setName(e.target.value)} /></label>
          {!existing ? <>
            <label htmlFor="cs-region">地区（选填）<input id="cs-region" name="study_region" maxLength={120} value={region} onChange={e => setRegion(e.target.value)} /></label>
            <label htmlFor="cs-date">基准日期（默认今天）<input id="cs-date" name="study_as_of" type="date" value={date} onChange={e => setDate(e.target.value)} /></label>
          </> : <>
            <label htmlFor="cs-ws">工作区<select id="cs-ws" name="study_workspace" value={ws} onChange={e => setWs(e.target.value as Workspace)}>
              <option value="local">本地工作区</option><option value="demo">示例工作区</option></select></label>
            <label htmlFor="cs-board">工作台<select id="cs-board" name="study_board" disabled={loading || !boards.length} value={boardId} onChange={e => setBoardId(e.target.value)}>
              {!boards.length && <option value="">{loading ? '正在载入工作台…' : '暂无可选工作台'}</option>}
              {boards.map(b => <option key={b.id} value={b.id}>{b.name} · v{b.revision}</option>)}</select></label>
            {board && <>
              <fieldset><legend>已确认地面区域（最多 4 个）</legend>
                {!eligibleZones(board).length && <p>此工作台尚无已确认面积的图纸区域。</p>}
                {eligibleZones(board).map(z => <label key={z.id}><input name="study_zones" type="checkbox" checked={zones.includes(z.id)}
                  disabled={!zones.includes(z.id) && zones.length >= 4}
                  onChange={e => setZones(e.target.checked ? [...zones, z.id] : zones.filter(id => id !== z.id))} />{z.name}</label>)}</fieldset>
              {!!eligibleZones(board).length && <>
                <label htmlFor="cs-material">所选区域的基准材料<select id="cs-material" name="study_material" required value={material} onChange={e => { setMaterial(e.target.value); setQuote(''); }}>
                  <option value="">{floorMaterials(board).length ? '请选择' : '此工作台暂无地面材料'}</option>{floorMaterials(board).map(m => <option key={m.id} value={m.id}>{m.name} · {m.sku}</option>)}</select></label>
                <label htmlFor="cs-quote">基准报价<select id="cs-quote" name="study_quote" value={quote} onChange={e => setQuote(e.target.value)}>
                  <option value="">未知报价</option>{board.quotes.filter(q => q.material_id === material &&
                    q.material_revision === board.materials.find(m => m.id === material)?.revision).map(q =>
                    <option key={q.id} value={q.id}>{q.unit_price} {q.currency} / {q.price_unit} · {q.quoted_on} · v{q.revision}</option>)}</select></label>
              </>}
            </>}
          </>}
        </fieldset>
      </div>
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" disabled={saving} onClick={onClose}>取消</button>
        <button type="submit" disabled={saving || !!reason} title={reason}>{saving ? '创建中…' : '创建并打开画布'}</button></footer>
    </form>
  </dialog>;
}
