/**
 * Fire-First Life-Safety & Slip Guardrail Engine.
 *
 * Grounded in Chinese mandatory & national interior design codes:
 * - GB 55037-2022《建筑防火通用规范》(mandatory)
 * - GB 50222-2017《建筑内部装修设计防火规范》
 * - GB 8624-2012 / 2025《建筑材料及制品燃烧性能分级》
 * - JGJ/T 331-2014《建筑地面工程防滑技术规程》& DIN 51130 (R9–R13)
 *
 * Strict Guardrail Principles:
 * 1. Fire safety ALWAYS takes precedence over slip rating and cost savings.
 * 2. A hard fire-code violation or mirror-glare violation in escape routes DISQUALIFIES
 *    a material from being recommended as a cost-saving alternative (一票否决).
 * 3. Only a verified test report matching current code edition can produce "verified_pass";
 *    category baselines and manufacturer claims MUST explicitly remain "待核检测报告".
 */

export type SpaceSafetyScenarioId =
  | 'corridor_above'
  | 'office_commercial'
  | 'underground_stair'
  | 'wet_zone'
  | 'windowless_room';

export type FireClass = 'A' | 'B1' | 'B2' | 'B3' | 'unknown';
export type SlipGrade = 'R9' | 'R10' | 'R11' | 'R12' | 'na' | 'unknown';
export type SafetyEvidenceLevel = 'verified_report' | 'manufacturer_claim' | 'category_baseline' | 'unknown';

export interface SpaceSafetyScenario {
  id: SpaceSafetyScenarioId;
  label: string;
  shortLabel: string;
  minFireFloor: 'A' | 'B1';
  minFireWall: 'A' | 'B1';
  forbidMirrorGlare: boolean;
  minSlipFloor: 'R9' | 'R10' | 'R11';
  fireCodeRef: string;
  slipCodeRef: string;
  summary: string;
}

export const SPACE_SAFETY_SCENARIOS: SpaceSafetyScenario[] = [
  {
    id: 'corridor_above',
    label: '地上疏散走道 / 公共门厅',
    shortLabel: '地上疏散走道',
    minFireFloor: 'B1',
    minFireWall: 'B1',
    forbidMirrorGlare: true,
    minSlipFloor: 'R10',
    fireCodeRef: 'GB 50222-2017 §4.0.4 · GB 55037-2022 §6.5.2',
    slipCodeRef: 'JGJ/T 331-2014 · DIN 51130 ≥ R10',
    summary: '墙/地燃烧性能不应低于 B1 级（顶棚强制 A 级），严禁使用影响疏散的镜面反光材料；公共通行区地面防滑建议 ≥ R10。',
  },
  {
    id: 'office_commercial',
    label: '常规商业 / 办公室内空间',
    shortLabel: '商业 / 办公室内',
    minFireFloor: 'B1',
    minFireWall: 'B1',
    forbidMirrorGlare: false,
    minSlipFloor: 'R9',
    fireCodeRef: 'GB 50222-2017 §5.2.1 · GB 8624-2012',
    slipCodeRef: 'JGJ/T 331-2014 · 干区 ≥ R9',
    summary: '常规高层及多层商业办公墙面/地面不低于 B1 级；室内干区防滑不低于 R9（入口过渡处建议提高至 R10）。',
  },
  {
    id: 'underground_stair',
    label: '地下空间 / 疏散楼梯间及前室',
    shortLabel: '地下 / 楼梯间 (强制A级)',
    minFireFloor: 'A',
    minFireWall: 'A',
    forbidMirrorGlare: true,
    minSlipFloor: 'R10',
    fireCodeRef: 'GB 55037-2022 §6.5 · GB 50222-2017 §4.0.4',
    slipCodeRef: 'JGJ/T 331-2014 · 踏步/地下 ≥ R10',
    summary: '强制红线：地下疏散走道、门厅及全部楼梯间/前室的顶、墙、地均必须采用 A 级不燃材料，且严禁镜面反光。',
  },
  {
    id: 'windowless_room',
    label: '无窗封闭房间（消防提级 +1 级）',
    shortLabel: '无窗房间 (提级A级)',
    minFireFloor: 'A',
    minFireWall: 'A',
    forbidMirrorGlare: false,
    minSlipFloor: 'R9',
    fireCodeRef: 'GB 50222-2017 §4.0.10 (无窗提级)',
    slipCodeRef: 'JGJ/T 331-2014 · 干区 ≥ R9',
    summary: '除 A 级外，无窗房间内部装修材料燃烧性能应在常规标准基础上提高一级（B1 提级至 A 级）。',
  },
  {
    id: 'wet_zone',
    label: '湿区 / 卫生间 / 茶水间',
    shortLabel: '湿区 / 卫生间 (防滑≥R11)',
    minFireFloor: 'B1',
    minFireWall: 'B1',
    forbidMirrorGlare: false,
    minSlipFloor: 'R11',
    fireCodeRef: 'GB 50222-2017 §5.2.1',
    slipCodeRef: 'JGJ/T 331-2014 · 湿区 ≥ R11 (PTV≥36)',
    summary: '防火须满足 ≥ B1 级（先决条件）；湿态地面防滑须达到 R11 或湿态摆锤值 PTV ≥ 36，禁用亮光抛釉面。',
  },
];

const FIRE_RANK: Record<FireClass, number> = {
  A: 4,
  B1: 3,
  B2: 2,
  B3: 1,
  unknown: 0,
};

const SLIP_RANK: Record<SlipGrade, number> = {
  R12: 4,
  R11: 3,
  R10: 2,
  R9: 1,
  na: 99,
  unknown: 0,
};

export type GateStatus = 'verified_pass' | 'needs_report' | 'unknown_block' | 'hard_fail';

export interface SafetyAuditResult {
  // Priority 1: Fire Safety (Hard Life-Safety Gate)
  requiredFire: 'A' | 'B1';
  fireClass: FireClass;
  fireEvidence: SafetyEvidenceLevel;
  fireStatus: GateStatus;
  fireBadge: string;
  fireReason: string;
  fireCodeRef: string;
  glareViolation: boolean;

  // Priority 2: Slip Safety (Functional Use Safety)
  requiredSlip: 'R9' | 'R10' | 'R11' | 'na';
  slipGrade: SlipGrade;
  slipEvidence: SafetyEvidenceLevel;
  slipStatus: GateStatus;
  slipBadge: string;
  slipReason: string;
  slipCodeRef: string;

  // Combined Decision Guardrail
  canRecommend: boolean;
  hardBlockReason: string | null;
  summaryLevel: 'verified' | 'caution_report' | 'blocked';
}

export function getSafetyScenario(id: SpaceSafetyScenarioId): SpaceSafetyScenario {
  return SPACE_SAFETY_SCENARIOS.find(s => s.id === id) ?? SPACE_SAFETY_SCENARIOS[0];
}

export function evaluateSafetyGuardrail(params: {
  scenarioId: SpaceSafetyScenarioId;
  domain: 'floor' | 'wall';
  fireClass: FireClass;
  fireEvidence: SafetyEvidenceLevel;
  fireNote?: string;
  slipGrade: SlipGrade;
  slipEvidence: SafetyEvidenceLevel;
  slipNote?: string;
  isMirrorGloss?: boolean;
}): SafetyAuditResult {
  const scenario = getSafetyScenario(params.scenarioId);
  const requiredFire = params.domain === 'floor' ? scenario.minFireFloor : scenario.minFireWall;
  const requiredSlip: SafetyAuditResult['requiredSlip'] = params.domain === 'floor' ? scenario.minSlipFloor : 'na';
  const glareViolation = Boolean(scenario.forbidMirrorGlare && params.isMirrorGloss);

  // 1. Evaluate Fire Gate FIRST (non-negotiable life safety)
  let fireStatus: GateStatus;
  let fireBadge: string;
  let fireReason: string;

  if (params.fireClass === 'unknown' || params.fireEvidence === 'unknown') {
    fireStatus = 'unknown_block';
    fireBadge = '缺防火报告 · 禁定板';
    fireReason = `场景要求 ≥ ${requiredFire} 级（${scenario.fireCodeRef}），当前缺少燃烧性能等级与 GB 8624 报告，不可直接定板。`;
  } else if (FIRE_RANK[params.fireClass] < FIRE_RANK[requiredFire]) {
    fireStatus = 'hard_fail';
    fireBadge = `防火红线否决 (${params.fireClass} < ${requiredFire})`;
    fireReason = `强制一票否决：${scenario.shortLabel} 要求 ≥ ${requiredFire} 级（${scenario.fireCodeRef}），本品为 ${params.fireClass} 级，严禁选用。`;
  } else if (glareViolation) {
    fireStatus = 'hard_fail';
    fireBadge = '疏散反光禁用';
    fireReason = `违反 GB 55037-2022 §6.5.2：疏散走道/前室严禁使用镜面反光材料，请切换哑光面层或更换材料。`;
  } else if (params.fireEvidence === 'verified_report') {
    fireStatus = 'verified_pass';
    fireBadge = `已核 ${params.fireClass} 级报告`;
    fireReason = `已核匹配现行标准的检测报告，满足 ${requiredFire} 级要求。`;
  } else {
    fireStatus = 'needs_report';
    const srcWord = params.fireEvidence === 'manufacturer_claim' ? '厂商声明' : '品类常规参考';
    fireBadge = `${params.fireClass} 级 (${srcWord} · 待核报告)`;
    fireReason = `按${srcWord}对应 ${params.fireClass} 级（满足 ≥ ${requiredFire} 级方向），签样前须补充同批次 GB 8624 检测报告核验。`;
  }

  // 2. Evaluate Slip Gate SECOND (floor only)
  let slipStatus: GateStatus;
  let slipBadge: string;
  let slipReason: string;

  if (params.domain === 'wall' || requiredSlip === 'na') {
    slipStatus = 'verified_pass';
    slipBadge = '墙面不适用';
    slipReason = '墙面立面材料不涉及地面防滑评级。';
  } else if (params.slipGrade === 'unknown' || params.slipEvidence === 'unknown') {
    slipStatus = 'unknown_block';
    slipBadge = '防滑待测';
    slipReason = `场景建议 ≥ ${requiredSlip}（${scenario.slipCodeRef}），当前缺少防滑测试值，须补测或现场湿态试踩。`;
  } else if (SLIP_RANK[params.slipGrade] < SLIP_RANK[requiredSlip]) {
    slipStatus = 'hard_fail';
    slipBadge = `防滑不足 (${params.slipGrade} < ${requiredSlip})`;
    slipReason = `${scenario.shortLabel} 建议 ≥ ${requiredSlip}，当前所选表面为 ${params.slipGrade}，存在滑倒隐患，建议切换防滑哑面/颗粒面。`;
  } else if (params.slipEvidence === 'verified_report') {
    slipStatus = 'verified_pass';
    slipBadge = `已核 ${params.slipGrade}`;
    slipReason = `实测防滑满足 ${requiredSlip} 要求。`;
  } else {
    slipStatus = 'needs_report';
    const srcWord = params.slipEvidence === 'manufacturer_claim' ? '厂商声明' : '表面参考';
    slipBadge = `${params.slipGrade} (${srcWord} · 待测)`;
    slipReason = `${srcWord}可达 ${params.slipGrade}（满足 ≥ ${requiredSlip} 方向），大货前须核对 DIN 51130 / JGJ/T 331 检测值。`;
  }

  // 3. Fire ALWAYS overrides recommendation & adoption safety
  const fireBlocked = fireStatus === 'hard_fail';
  const slipBlocked = slipStatus === 'hard_fail';
  const canRecommend = !fireBlocked && !slipBlocked;
  const hardBlockReason = fireBlocked
    ? fireReason
    : slipBlocked
      ? slipReason
      : null;

  const summaryLevel: SafetyAuditResult['summaryLevel'] =
    fireBlocked || slipBlocked
      ? 'blocked'
      : fireStatus === 'verified_pass' && slipStatus === 'verified_pass'
        ? 'verified'
        : 'caution_report';

  return {
    requiredFire,
    fireClass: params.fireClass,
    fireEvidence: params.fireEvidence,
    fireStatus,
    fireBadge,
    fireReason,
    fireCodeRef: scenario.fireCodeRef,
    glareViolation,
    requiredSlip,
    slipGrade: params.slipGrade,
    slipEvidence: params.slipEvidence,
    slipStatus,
    slipBadge,
    slipReason,
    slipCodeRef: scenario.slipCodeRef,
    canRecommend,
    hardBlockReason,
    summaryLevel,
  };
}
