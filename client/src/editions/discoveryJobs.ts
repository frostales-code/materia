import type { NovaCard } from './useAuroraEngine';

export interface JobIntent {
  brief: string; surface: 'floor' | 'wall' | 'ceiling'; live: boolean;
  hunt_prices?: boolean; auto_add?: boolean; limit?: number; refresh?: boolean; price_material_id?: string;
}
export interface DiscoveryJob {
  job_id: string; status: 'running' | 'completed' | 'partial' | 'failed'; stage: string;
  intent: JobIntent; deadlineAt: string; reason: string | null;
  localItems: NovaCard[]; liveItems: NovaCard[]; items: NovaCard[]; autoAddedIds: string[];
  meta: { priceHuntCount?: number };
}

const explanations: Record<string, string> = {
  no_provider_key: '未配置联网检索密钥，可继续使用本地结果。',
  rate_limited: '服务商已限流，请稍后重试。',
  brand_ok_price_timeout: '品牌候选已保留，公开价格检索超时。',
  deadline_exceeded: '已到总时限，已取得的结果可继续使用。',
  provider_error: '联网服务未能完成检索，请稍后重试。',
  interrupted: '服务重启中断了任务，已保存的结果可载入。',
};
export function jobLabel(job: DiscoveryJob) {
  if (job.reason) return explanations[job.reason] ?? '检索未完成，可重试。';
  if (job.status === 'running') return ({ brand: '正在核验品牌与出处', price: '正在核验公开价格', brand_price: '正在检索品牌与价格' })[job.stage] ?? '正在检索';
  return '搜材完成';
}
export function pollDelay(attempt: number) { return Math.min(3000, 350 * 1.5 ** Math.min(8, attempt)); }
export function latestJob(history: DiscoveryJob[]) { return history[0] ?? null; }
export function remainingSeconds(job: DiscoveryJob, now: number) {
  return Math.max(0, Math.ceil((Date.parse(job.deadlineAt) - now) / 1000));
}

export async function pollJob(initial: DiscoveryJob, signal: AbortSignal,
  get: () => Promise<DiscoveryJob>, update: (job: DiscoveryJob) => void,
  pause: (ms: number, signal: AbortSignal) => Promise<void>, onError: (message: string) => void) {
  let job = initial;
  for (let attempt = 0; !signal.aborted && job.status === 'running'; attempt++) {
    await pause(pollDelay(attempt), signal);
    if (signal.aborted) break;
    try {
      job = await get();
      if (!signal.aborted) { onError(''); update(job); }
    } catch (error) {
      if (!signal.aborted) onError('进度读取失败，正在重连。' + String(error));
    }
  }
}
