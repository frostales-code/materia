import type {Workspace} from './types';
export function url(path:string,workspace:Workspace){return `/api/${path}${path.includes('?')?'&':'?'}workspace=${workspace}`}
export type RequestOptions = {signal?: AbortSignal; timeoutMs?: number};
export type GuestFallbackHandler = {
 isActive: () => boolean;
 activate: (reason: string) => void;
 handle: <T>(workspace: Workspace, path: string, method: string, body?: unknown) => Promise<T>;
};
export function isDesktopRuntime() {
 if (typeof window === 'undefined') return false;
 if (new URLSearchParams(window.location?.search).get('desktop') === '1') {
  try { window.sessionStorage.setItem('materia.desktop', '1'); } catch { /* storage disabled */ }
  return true;
 }
 try { return window.sessionStorage.getItem('materia.desktop') === '1'; } catch { return false; }
}

// Capture the launch flag before the edition router changes the URL.
isDesktopRuntime();

export const LOCAL_ENGINE_ERROR = '无法连接本地算量引擎，请检查服务后重试。';

type BackendMode = 'undecided' | 'live' | 'auto_guest';
let guestFallback: GuestFallbackHandler | null = null;
let backendMode: BackendMode = 'undecided';
let backendSessionEpoch = 0;
let undecidedInFlight = 0;
let undecidedBatchPromise: Promise<void> | null = null;
let resolveUndecidedBatch: (() => void) | null = null;

function resetBackendSessionState() {
 backendSessionEpoch += 1;
 backendMode = 'undecided';
 undecidedInFlight = 0;
 const done = resolveUndecidedBatch;
 undecidedBatchPromise = null;
 resolveUndecidedBatch = null;
 done?.();
}

export function registerGuestFallback(handler: GuestFallbackHandler | null) {
 guestFallback = handler;
 resetBackendSessionState();
}
export function resetLiveBackendPinForTests() { resetBackendSessionState(); }

function beginUndecidedProbe(): () => void {
 const epoch = backendSessionEpoch;
 undecidedInFlight += 1;
 if (!undecidedBatchPromise) {
  undecidedBatchPromise = new Promise<void>(resolve => { resolveUndecidedBatch = resolve; });
 }
 let settled = false;
 return () => {
  if (settled || epoch !== backendSessionEpoch) return;
  settled = true;
  undecidedInFlight = Math.max(0, undecidedInFlight - 1);
  if (undecidedInFlight === 0) {
   const done = resolveUndecidedBatch;
   undecidedBatchPromise = null;
   resolveUndecidedBatch = null;
   done?.();
  }
 };
}

async function waitForUndecidedPeers(signal?: AbortSignal): Promise<void> {
 const pending = undecidedBatchPromise;
 if (!pending) return;
 if (!signal) { await pending; return; }
 if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
 await new Promise<void>((resolve, reject) => {
  const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
  signal.addEventListener('abort', onAbort, { once: true });
  pending.then(() => { signal.removeEventListener('abort', onAbort); resolve(); });
 });
}
export class HttpError extends Error {
 constructor(message: string, readonly status: number, readonly detail?: string) {super(message);}
}
export class RequestInterruptedError extends Error {
 constructor(readonly reason: 'timeout' | 'cancelled', timeoutMs = 15_000) {super(reason === 'timeout' ? `等待超过 ${timeoutMs / 1000} 秒，已停止等待；草稿保留。` : '已取消等待；草稿保留。');}
}
// Opt-in: existing imports, CAD conversion and model tasks retain their own timing.
export async function withRequestDeadline<T>(operation: (signal?: AbortSignal) => Promise<T>, options?: RequestOptions): Promise<T> {
 if (!options) return operation();
 const controller = new AbortController();
 let timedOut = false;
 const cancel = () => controller.abort();
 options.signal?.addEventListener('abort', cancel, {once: true});
 if (options.signal?.aborted) cancel();
 const timer = options.timeoutMs ? setTimeout(() => {timedOut = true; controller.abort();}, options.timeoutMs) : undefined;
 try {return await operation(controller.signal);}
 catch (error) {if (controller.signal.aborted) throw new RequestInterruptedError(timedOut ? 'timeout' : 'cancelled', options.timeoutMs); throw error;}
 finally {clearTimeout(timer); options.signal?.removeEventListener('abort', cancel);}
}
// File responses must never enter JSON auto-fallback or trigger a download
// from the static site's HTML catch-all route.
export async function requestServerExport(
 workspace: Workspace, path: string, format: 'csv' | 'dxf', options?: RequestOptions,
): Promise<Blob & { dxfMode?: string | null }> {
 if (guestFallback?.isActive()) throw new Error('离线演示模式 · 导出 DXF/CSV 需连接本地 FastAPI 服务');
 const expected = format === 'csv' ? 'text/csv' : 'application/dxf';
 return withRequestDeadline(async signal => {
  const response = await fetch(url(path, workspace), { signal, headers: { Accept: expected } });
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const label = format.toUpperCase();
  if (!response.ok) {
   const data = type === 'application/json' ? await response.json().catch(() => null) : null;
   throw new HttpError(typeof data?.detail === 'string' ? data.detail : `${label} 导出失败 (HTTP ${response.status})`, response.status);
  }
  if (type !== expected) throw new Error(`${label} 导出响应格式异常，请检查本地 FastAPI 服务。`);
  const blob = await response.blob();
  if (!blob.size) throw new Error(`${label} 导出内容为空。`);
  return format === 'dxf' ? Object.assign(blob, { dxfMode: response.headers.get('X-Aurora-CAD-Mode') }) : blob;
 }, options);
}

export async function request<T>(workspace:Workspace,path:string,method='GET',body?:unknown,options?:RequestOptions):Promise<T>{
 if (guestFallback?.isActive()) {
  return guestFallback.handle<T>(workspace, path, method, body);
 }
 const isReadOnly = method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD';
 const epoch = backendSessionEpoch;
 const joinStartupBarrier = Boolean(guestFallback && backendMode === 'undecided');
 return withRequestDeadline(async signal => {
  const finishProbe = joinStartupBarrier ? beginUndecidedProbe() : null;
  const tryAutoGuest = async (reason: string): Promise<{ handled: true; value: T } | { handled: false }> => {
   finishProbe?.();
   if (isDesktopRuntime()) throw new Error(LOCAL_ENGINE_ERROR);
   if (!guestFallback || !isReadOnly || epoch !== backendSessionEpoch) return { handled: false };
   while (epoch === backendSessionEpoch && backendMode === 'undecided' && undecidedInFlight > 0) {
    await waitForUndecidedPeers(signal);
   }
   if (epoch !== backendSessionEpoch || backendMode === 'live') return { handled: false };
   if (!guestFallback.isActive()) {
    backendMode = 'auto_guest';
    guestFallback.activate(reason);
   }
   return { handled: true, value: await guestFallback.handle<T>(workspace, path, method, body) };
  };
  try {
   let res: Response;
   try {
    res=await fetch(url(path,workspace),{method,signal,headers:body instanceof FormData?{}:body===undefined?{}:{'Content-Type':'application/json'},body:body instanceof FormData?body:body===undefined?undefined:JSON.stringify(body)});
   } catch (err) {
    if (signal?.aborted) throw err;
    const guestRes = await tryAutoGuest('未检测到本机 FastAPI 服务，已自动切换零后端 Static Guest Demo');
    if (guestRes.handled) return guestRes.value;
    throw err;
   }
   const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
   if (ct.includes('application/json') && epoch === backendSessionEpoch) {
    backendMode = 'live';
   }
   if (res.ok && !ct.includes('application/json')) {
    const guestRes = await tryAutoGuest('静态站点托管环境无 FastAPI 后端，已自动切换 Static Guest Demo');
    if (guestRes.handled) return guestRes.value;
   }
   if(!res.ok){
    if (!ct.includes('application/json') && (res.status === 404 || res.status === 405 || res.status === 501 || res.status === 502 || res.status === 503 || res.status === 504)) {
     const guestRes = await tryAutoGuest(`静态服务无 FastAPI 接口 (HTTP ${res.status})，已自动切换 Static Guest Demo`);
     if (guestRes.handled) return guestRes.value;
    }
    finishProbe?.();
    let detail='';try{const data=await res.json();detail=typeof data.detail==='string'?data.detail:errorDetail(data.detail??data)}catch(error){if(signal?.aborted)throw error;detail=res.statusText}throw new HttpError(res.status===409?'资料已在其他操作中更新。请核对已保存版本，避免覆盖新版本。':detail||`请求失败 (${res.status})`,res.status,detail||undefined)}
   finishProbe?.();
   return res.json();
  } finally {
   finishProbe?.();
  }
 },options);
}
export function upload<T>(workspace:Workspace,path:string,file:File,fields:Record<string,string>={}){const form=new FormData();form.append('file',file);Object.entries(fields).forEach(([k,v])=>v&&form.append(k,v));return request<T>(workspace,path,'POST',form)}
export const today=()=>new Date().toLocaleDateString('en-CA');
export const label:Record<string,string>={wood:'木材',stone:'石材',metal:'金属',glass:'玻璃',textile:'织物',carpet:'地毯',laminate:'饰面板',vinyl:'弹性地材',concrete:'混凝土',resin:'树脂',wallpaper:'壁纸',tile:'瓷砖',paint:'涂料',board:'板材',other:'其他',m2:'m²',L:'L',piece:'件',pack:'包装',approved:'已审核',pending:'待审核',rejected:'已拒绝',reference:'参考价',project_quote:'项目报价',included:'含税',excluded:'未税',unknown:'待核实',material:'仅材料',landed:'含税运',installed:'含施工',complete:'完整',partial:'部分可计',blocked:'缺少依据',manufacturer:'制造商',manual:'人工录入',quote:'报价',link_only:'仅链接',private_copy:'私有副本',per_coat:'每遍',complete_system:'完整系统',parsed:'已读取文字',plain_text:'可读取文本',pdf_text:'PDF 文本已抽取',csv_text:'CSV 原文已保存',raw_web_text:'网页原文',no_text:'无可读取文本',unsupported:'未支持',floor:'地面',wall:'墙面',ceiling:'顶面'};
export const textOf=(value:unknown)=> typeof value==='string'?value:JSON.stringify(value);

const errorFields:Record<string,string>={body:'表单',name:'名称',quantity:'净量',unit_price:'单价',min_quantity:'档位起始数量',pack_size:'包装数量',coverage_rate:'涂布率',coat_count:'涂刷遍数',waste_rate:'损耗率',freight:'运费',tax_rate:'税率',moq:'最小采购量',quoted_on:'报价日期',valid_until:'有效截止',as_of:'概算基准日',url:'来源地址',check_interval_days:'复查间隔',material_id:'材料',supplier_id:'供应商',source_id:'来源',lines:'材料表',tiers:'价格档位',budget:'预算',purchase_override:'人工采购量'};
function errorDetail(value:unknown):string{if(Array.isArray(value))return value.map(errorDetail).join('；');if(value&&typeof value==='object'){const d=value as Record<string,unknown>;if(d.msg){const location=Array.isArray(d.loc)?d.loc.filter(v=>v!=='body').map(v=>typeof v==='number'?`第${v+1}项`:errorFields[String(v)]??String(v)).join(' · '):'';const message=String(d.msg).replace(/^Value error, /,'').replace('String should have at least 1 character','不能为空').replace('Extra inputs are not permitted','包含不支持的字段');return location?`${location}：${message}`:message}return typeof d.message==='string'?d.message:typeof d.reason==='string'?d.reason:'资料未通过检查，请核对必填项与数据格式。'}return String(value??'请求失败，请重试。')}
