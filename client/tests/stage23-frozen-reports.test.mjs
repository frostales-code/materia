import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/editions/evidenceBoard.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}});
const api = {};
Function('exports', 'require', outputText)(api, id => id === '@/spatialCost' ? {SURFACE_NAMES:{floor:'地面'}} : {});

test('the frozen HTML presents both marginal costs, receipt identity and scoped page citations', () => {
  const report = { reportId:'rpt-20261203-0123456789abcdef', studyRevision:7, createdAt:'2026-12-03T10:00:00Z',
    title:'<甲方>', asOf:'2026-12-01', zoneName:'书房', surface:'floor', regionLabel:'全国基准', regionFactor:1,
    costLens:'material_only', contentSha256:'a'.repeat(64), includePrivateLinks:true, includeInternalReview:true,
    candidates:[{card:{name:'石材',unitPrice:'80',quoteEligibility:{eligible:true,priceUnit:'m2'},evidence:[
      {level:'public_cited',label:'厂商',url:'https://example.org/sku'},
      {level:'private_archive',label:'箱规',url:'/api/original.pdf#page=3',page:3,snippet:'1.44 m²'},
      {level:'internal_review_only',label:'待核草案'}]},zonePurchase:{missingReasons:[],amount:'115.20',deltaVsCurrent:'-28.80',rows:[]},
      projectOutcome:{total:'403.20',deltaVsCurrent:'115.20'},sharedSkuNote:'与客厅共用同款拼箱凑整，全屋实际增减比本区差额多 ¥144.00'}] };
  const html = () => api.buildFrozenEvidenceBoard(report, 'https://materia.test');
  for (const text of [report.reportId,'v7',report.createdAt,'aaaaaaaaaaaaaaaa','本区采购测算','全屋实际增减','¥403.20','节省 ¥28.80','增加 ¥115.20',
    '与客厅共用同款拼箱凑整','¥144.00','public_cited','private_archive','internal_review_only','1.44 m²',
    'https://materia.test/api/original.pdf#page=3','&lt;甲方&gt;']) assert.ok(html().includes(text),text);
  report.includePrivateLinks = report.includeInternalReview = false;
  report.candidates[0].projectOutcome = {total:null,knownSubtotal:'32.11',missingCount:2,deltaVsCurrent:null};
  assert.doesNotMatch(html(), /original.pdf|待核草案|internal_review_only|<甲方>/);
  assert.match(html(), /已知小计 ¥32.11（2 项待补）/);
  assert.match(html(), /团队私有样册.*P.3/);
});
