import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from '@/api';
import type { Workspace } from '@/types';
import { jobLabel, latestJob, pollJob, remainingSeconds, type JobIntent, type DiscoveryJob } from './discoveryJobs';

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

export function useDiscoveryJob(enabled: boolean, workspace: Workspace, materialPath: string,
  onData: (job: DiscoveryJob, initial: boolean) => void) {
  const [job, setJob] = useState<DiscoveryJob | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const ctrl = useRef<AbortController | null>(null);
  const listener = useRef(onData);
  listener.current = onData;
  const path = materialPath + '/discover/jobs';
  const follow = useCallback(async (intent?: JobIntent, retry?: string) => {
    ctrl.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    ctrl.current = controller;
    setError('');
    setStarting(!!intent || !!retry);
    try {
      const initial = retry || intent
        ? await request<DiscoveryJob>(workspace, retry ? path + '/' + retry + '/retry' : path, 'POST', intent, { signal })
        : latestJob(await request<DiscoveryJob[]>(workspace, path, 'GET', undefined, { signal }));
      if (signal.aborted || !initial) return;
      setJob(initial); listener.current(initial, true); setStarting(false);
      await pollJob(initial, signal,
        () => request<DiscoveryJob>(workspace, path + '/' + initial.job_id, 'GET', undefined, { signal }),
        next => { setJob(next); listener.current(next, false); }, pause, setError);
    } catch (e) { if (!signal.aborted) setError(String(e)); }
    finally { if (!signal.aborted) setStarting(false); }
  }, [path, workspace]);
  useEffect(() => {
    setJob(null); setError('');
    if (enabled) void follow();
    return () => ctrl.current?.abort();
  }, [enabled, follow]);
  return { job, error, starting, follow };
}

export function DiscoveryJobBar({ job, error, busy, load, retry, add, reload, canAdd }: {
  job: DiscoveryJob | null; error: string; busy: boolean; load: () => void; retry: () => void;
  add: () => void; reload: () => void; canAdd: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (job?.status !== 'running') return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [job?.job_id, job?.status]);
  if (!job && !error && !busy) return null;
  return <section className="dt-job-bar" aria-label="搜材任务">
    {job && <>
      <strong>{job.intent.brief}</strong>
      <span role="status">{jobLabel(job)}</span>
      {job.status === 'running' && <span>剩余 {remainingSeconds(job, now)} 秒</span>}
      <span>本地 {job.localItems.length} · 联网 {job.liveItems.length} · 价格证据 {job.meta.priceHuntCount ?? 0}</span>
      <button onClick={load}>载入结果</button>
      <button disabled={busy || job.status === 'running'} onClick={retry}>重试</button>
      <button disabled={!canAdd || !job.items.length} onClick={add}>加入候选池</button>
    </>}
    {busy && <span role="status">正在筛选本地材料…</span>}
    {error && <><span role="alert">{error}</span><button onClick={reload}>重新读取任务</button></>}
  </section>;
}
