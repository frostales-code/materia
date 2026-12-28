import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import ts from 'typescript';
const source = await fs.readFile(new URL('../src/api.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const {request, withRequestDeadline, RequestInterruptedError, HttpError} = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
const originalFetch = globalThis.fetch;
after(() => {globalThis.fetch = originalFetch;});
const stalls = signal => new Promise((_, reject) => {
  if (signal?.aborted) reject(new DOMException('Aborted','AbortError'));
  else signal?.addEventListener('abort', () => reject(new DOMException('Aborted','AbortError')), {once:true});
});
test('POC opt-in times out a request without headers', async () => {
 globalThis.fetch = (_, {signal}) => stalls(signal);
 await assert.rejects(request('demo','poc','GET',undefined,{timeoutMs:20}), e => e instanceof RequestInterruptedError && e.reason === 'timeout');
});
test('deadline also covers a stalled JSON response body', async () => {
 globalThis.fetch = async (_, {signal}) => ({ok:true, json:() => stalls(signal)});
 await assert.rejects(request('demo','poc','GET',undefined,{timeoutMs:20}), e => e.reason === 'timeout');
});
test('cancellation propagates to the outstanding operation', async () => {
 const controller = new AbortController();
 globalThis.fetch = (_, {signal}) => stalls(signal);
 const pending=request('demo','poc','GET',undefined,{signal:controller.signal,timeoutMs:200});
 controller.abort();
 await assert.rejects(pending,e => e.reason === 'cancelled');
});
test('successful body clears deadline and caller abort listener', async () => {
 const controller = new AbortController(); let actualSignal;
 const result=await withRequestDeadline(async signal => {actualSignal=signal; return 7;},{signal:controller.signal,timeoutMs:20});
 controller.abort(); await new Promise(resolve => setTimeout(resolve,35));
 assert.equal(result,7); assert.equal(actualSignal.aborted,false);
});
test('legacy calls keep no imposed deadline or signal', async () => {
 let signal;
 globalThis.fetch = async (_, options) => {signal=options.signal; return {ok:true,json:async()=>({longTask:'ok'})};};
 assert.deepEqual(await request('demo','documents/convert','POST',{}),{longTask:'ok'}); assert.equal(signal,undefined);
});
test('definitive HTTP failures remain distinguishable from uncertain writes', async () => {
 globalThis.fetch = async () => ({ok:false,status:409,json:async()=>({detail:'stale'})});
 await assert.rejects(request('demo','poc','PATCH',{}, {timeoutMs:20}),e=>e instanceof HttpError && e.status===409);
});
const changesSource=await fs.readFile(new URL('../src/pocChanges.ts', import.meta.url),'utf8');
const changesCompiled=ts.transpileModule(changesSource,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const {sameChanges}=await import(`data:text/javascript;base64,${Buffer.from(changesCompiled).toString('base64')}`);
const sent={measurements:{hall:{quantity:'100',note:'现场复尺',confirmed:true}},assignments:{hall:'poc-tile-04'},budget:'12000',selected_zone:'hall'};
const persisted={measurements:{hall:{quantity:'100',confirmed:true,note:'现场复尺'}},assignments:{hall:'poc-tile-04'},budget:'12000',selected_zone:'hall'};
test('committed area edit matches the server measurement field order after a lost receipt',()=>{
 assert.equal(sameChanges(sent,persisted),true);
});
test('save reconciliation still detects a changed measurement note or material',()=>{
 assert.equal(sameChanges(sent,{...persisted,measurements:{hall:{...persisted.measurements.hall,note:'另一条依据'}}}),false);
 assert.equal(sameChanges(sent,{...persisted,assignments:{hall:'poc-tile-03'}}),false);
});
test('save reconciliation distinguishes confirmation, missing values and ordered arrays',()=>{
 assert.equal(sameChanges(sent,{...persisted,measurements:{hall:{...persisted.measurements.hall,confirmed:false}}}),false);
 assert.equal(sameChanges({budget:null},{}),false);
 assert.equal(sameChanges([1,2],[2,1]),false);
});
