import { useRef, useState, type ReactNode } from 'react';
import { request, url } from '@/api';
import { buildFrozenEvidenceBoard } from './evidenceBoard';
import { getInspectabilitySnapshot } from './inspectabilityStore';
import { trackFunnelEvent } from './telemetry';
import type { FrozenReport, ReportSummary } from './frozenReports';
import type { AuroraEngine } from './useAuroraEngine';
import './frozenReports.css';

export function FrozenReportPanel({ engine: e, children }: { engine: AuroraEngine; children: ReactNode }) {
  const [report, setReport] = useState<FrozenReport | null>(null);
  const [history, setHistory] = useState<ReportSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [privateLinks, setPrivate] = useState(false);
  const [internal, setInternal] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const path = e.reportPath;
  const html = report ? buildFrozenEvidenceBoard(report, window.location.origin) : '';
  const dirty = e.hasDraft || e.areaDirty || e.budgetDirty;
  const extraCandidates = e.compareCandidates.filter(c => c.id !== e.compareCurrent?.id);
  async function run(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); } catch (ex) { setError(ex instanceof Error ? ex.message : '读取汇报失败'); }
    finally { setBusy(false); }
  }
  function freeze() {
    if (busy || !e.zone || !e.canFreezeReport || !extraCandidates.length || extraCandidates.length > 3) return;
    void run(async () => {
      const result = await request<FrozenReport>(e.workspace, path, 'POST', {
        expected_revision: e.saved!.study.revision, canvas: e.canvasEnabled, zone_id: e.selectedId,
        surface: e.rightTab === 'prov' ? 'floor' : e.rightTab,
        candidate_ids: extraCandidates.map(c => c.applyToken ?? c.id), region_key: e.regionId,
        cost_lens: e.costLens, anchor_fill_enabled: e.anchorFillEnabled, include_private_links: privateLinks,
        include_internal_review: internal,
      });
      setReport(result); setHistory(null);
      const snap = getInspectabilitySnapshot();
      trackFunnelEvent('report_exported', {
        mode: snap.mode === 'guest' ? 'guest_static' : 'local_api',
        format: 'frozen_snapshot',
        isStale: result.freshnessStatus === 'STALE_FROZEN',
        candidateCount: extraCandidates.length,
      });
    });
  }
  function download() {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([html], {type: 'text/html;charset=utf-8'}));
    link.download = report!.reportId + '.html';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    const snap = getInspectabilitySnapshot();
    trackFunnelEvent('report_exported', {
      mode: snap.mode === 'guest' ? 'guest_static' : 'local_api',
      format: 'frozen_html',
      isStale: report?.freshnessStatus === 'STALE_FROZEN',
      candidateCount: report?.candidates?.length ?? report?.candidateCount ?? 0,
    });
  }
  function downloadCsv() {
    if (!report) return;
    const current = report;
    void run(async () => {
      const res = await fetch(url(path + '/' + current.reportId + '/export.csv', e.workspace));
      if (!res.ok || res.status === 204) throw new Error(`导出 CSV 失败（HTTP ${res.status}）`);
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('text/csv')) {
        throw new Error(`导出 CSV 响应格式异常（${contentType || 'unknown'}）`);
      }
      const blob = await res.blob();
      if (blob.size === 0) throw new Error('导出 CSV 内容为空');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = current.reportId + '.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      trackFunnelEvent('report_exported', {
        mode: 'local_api',
        format: 'frozen_csv',
        isStale: current.freshnessStatus === 'STALE_FROZEN',
        candidateCount: current.candidates?.length ?? current.candidateCount ?? 0,
      });
    });
  }
  if (e.presentation && !report) {
    return <>{children}</>;
  }
  return <>
    <section className="dt-frozen" aria-label="甲方汇报快照">
      {report ? <>
        <strong>已冻结汇报 · {report.reportId} · v{report.studyRevision} · {report.regionLabel} / {report.costLens === 'material_only' ? '纯主材' : '含辅工参考'} / 锚点{report.anchorFillEnabled ? '开' : '关'}</strong>
        <div className="dt-frozen-actions">
          <button onClick={download}>下载冻结 HTML</button>
          <button onClick={() => frame.current?.contentWindow?.print()}>打印此快照</button>
          {e.capabilities.serverFileExports && (
            <button disabled={busy} onClick={downloadCsv}>下载同口径 CSV</button>
          )}
          <button onClick={() => { setReport(null); setError(''); }}>返回实时比选</button>
        </div>
      </> : <>
        <div className="dt-frozen-actions">
          <button disabled={dirty || busy || !e.canFreezeReport || !e.zone || extraCandidates.length < 1 || extraCandidates.length > 3}
            title={!e.zone ? '请先在画布选择分区' : dirty ? '请先保存当前修改' :
              !extraCandidates.length || extraCandidates.length > 3 ? '请选择 1–3 款同部位候选' : undefined}
            onClick={freeze}>冻结汇报快照</button>
          <button aria-expanded={history !== null} disabled={busy} onClick={() => {
            if (history) setHistory(null);
            else void run(async () => setHistory((await request<{reports: ReportSummary[]}>(e.workspace, path, 'GET')).reports));
          }}>历史汇报</button>
          <label htmlFor="dt-frozen-private-links"><input id="dt-frozen-private-links" name="private_links" type="checkbox" checked={privateLinks} onChange={ev => setPrivate(ev.target.checked)} /> 附私有样册链接</label>
          <label htmlFor="dt-frozen-internal-review"><input id="dt-frozen-internal-review" name="internal_review" type="checkbox" checked={internal} onChange={ev => setInternal(ev.target.checked)} /> 附内部复核说明</label>
        </div>
        {dirty && <p>请先保存草稿，再冻结汇报。</p>}
        {!dirty && extraCandidates.length < 1 && <p>请先在材料库明确选择 1–3 款对比候选，再冻结汇报快照。</p>}
        {history && <ul>{history.length ? history.map(h => <li key={h.reportId}>
          <button disabled={busy} onClick={() => void run(async () => setReport(await request<FrozenReport>(e.workspace, path + '/' + h.reportId, 'GET')))}>
            {h.freshnessStatus === 'STALE_FROZEN' ? '[STALE_FROZEN · 已过期] ' : ''}
            {h.zoneName} · v{h.studyRevision} · {h.regionLabel} · {h.createdAt} · {h.reportId}
          </button></li>) : <li>本研究暂无冻结汇报。</li>}</ul>}
      </>}
      {error && <p role="alert">{error}</p>}
    </section>
    {report ? <iframe className="dt-frozen-board" title="冻结汇报只读预览" ref={frame} srcDoc={html} /> : children}
  </>;
}
