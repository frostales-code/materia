/**
 * Aurora × TectonicLoop Bidirectional Constructability & VE Bridge Engine.
 *
 * Strictly deterministic (Zero-LLM): inspects Aurora's live 60fps SpatialEstimate,
 * per-zone geometry, material selections, architectural details, and project budget,
 * producing structured BLOCKING / WARNING constructability alerts and atomic
 * one-click remediation patches that write directly back into Aurora's study draft.
 */

import { getDetailAssembly, getWallMaterial } from '@/detailLibrary';
import {
  procurementStats,
  type CeilingConfig,
  type SpliceConfig,
  type WallConfig,
} from '@/spatialCost';
import type { AuroraEngine, NovaCard } from '@/editions/useAuroraEngine';

export type TectonicSeverity = 'BLOCKING' | 'WARNING';

export interface TectonicRemediationPatch {
  zoneId: string;
  label: string;
  /** Estimated CNY impact (negative = cost savings, positive = compliance investment, null = unknown price) */
  deltaCny: number | null;
  wall?: Partial<WallConfig>;
  splice?: Partial<SpliceConfig>;
  ceiling?: Partial<CeilingConfig>;
  floorCardId?: string;
  notice?: string;
}

export interface StudyTectonicAlert {
  id: string;
  code:
    | 'WET_ZONE_SLIP_HAZARD'
    | 'WALL_FLOOR_PLINTH_MISSING'
    | 'WET_MICROCEMENT_CRACK_RISK'
    | 'FLOOR_SPLICE_TRIM_MISSING'
    | 'CEILING_ACOUSTIC_OR_COVE_RISK'
    | 'UNKNOWN_PRICE_MISSING_GUARD'
    | 'HIGH_OVERAGE_PACK_WASTE'
    | 'BUDGET_OVERRUN_VE_TRIGGER';
  severity: TectonicSeverity;
  zoneId: string | null;
  zoneName: string;
  title: string;
  standardBasis: string;
  detail: string;
  remediationHint: string;
  patches: TectonicRemediationPatch[];
  jumpTo?: { tab: 'plan' | 'compare' | 'discover' | 'schedule'; zoneId?: string; rowId?: string };
}

export interface ZoneTectonicSnapshot {
  zoneId: string;
  zoneName: string;
  locked: boolean;
  floorAreaM2: number;
  wallAreaM2: number;
  skirtingM: number;
  seamM: number;
  floorMaterialName: string;
  floorSlipGrade: string | null;
  wallMaterialName: string;
  wallDetailId: string | null;
  wallDetailName: string | null;
  spliceEnabled: boolean;
  spliceDetailId: string | null;
  ceilingEnabled: boolean;
  ceilingMaterialName: string;
  blockingCount: number;
  warningCount: number;
  alerts: StudyTectonicAlert[];
}

export interface AuroraTectonicAuditReport {
  ready: boolean;
  studyName: string;
  revision: number;
  totalKnownCny: number;
  totalComplete: boolean;
  budgetCny: number | null;
  budgetGapCny: number | null;
  overagePct: number | null;
  blockingCount: number;
  warningCount: number;
  healthStatus: 'PASS' | 'WARNING' | 'BLOCKING';
  zones: ZoneTectonicSnapshot[];
  alerts: StudyTectonicAlert[];
  /** Aggregate 1-click VE bundle patches to resolve budget overrun or top cost drivers */
  veBundlePatches: TectonicRemediationPatch[];
  veBundleSavingsCny: number;
  /** Aggregate 1-click compliance fixes for all missing plinth/splice/cove details */
  complianceBundlePatches: TectonicRemediationPatch[];
}

const WET_OR_ENTRY_RE = /卫|浴|厨|茶|入口|门厅|阳|露台|湿|水|吧|玄关|卫生|洗手|前厅|lobby|bath|wet|entry/i;
const PUBLIC_ACOUSTIC_RE = /厅|会议|办公|展|中庭|洽谈|餐|咖|茶|共享|studio|hall|meeting/i;

function numOrZero(val: string | number | null | undefined): number {
  if (val == null || val === '') return 0;
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : 0;
}

function slipScore(card: NovaCard | undefined): number | null {
  if (!card) return null;
  const hay = `${card.slipGrade ?? ''} ${card.slipRating ?? ''} ${card.spec ?? ''} ${card.name ?? ''} ${card.materialType ?? ''}`;
  const m = hay.match(/R(\d{1,2})/i);
  if (m) return Number(m[1]);
  if (/哑光|防滑|火烧面|荔枝面|粗面|matte|textured|anti-slip/i.test(hay)) return 10;
  if (/抛光|亮面|木地板|实木|gloss|polished|wood/i.test(hay)) return 8;
  return null;
}

function findCardForZone(engine: AuroraEngine, zoneId: string): NovaCard | undefined {
  const token = engine.draft?.assignments?.[zoneId];
  if (!token) return undefined;
  return engine.allCards.find((c) => c.applyToken === token || c.id === token);
}

function findCompliantSlipCard(engine: AuroraEngine, currentCard?: NovaCard): NovaCard | undefined {
  const candidates = engine.allCards.filter(
    (c) =>
      c.domain === 'floor' &&
      c.id !== currentCard?.id &&
      Boolean(c.applyToken) &&
      (slipScore(c) ?? 0) >= 10,
  );
  if (!candidates.length) return undefined;
  return candidates.sort((a, b) => (a.unitPrice ?? 9999) - (b.unitPrice ?? 9999))[0];
}

export function auditAuroraStudy(engine: AuroraEngine): AuroraTectonicAuditReport {
  const ready = Boolean(engine.saved && engine.draft && engine.source);
  const studyName = engine.saved?.study.name || '四区域室内试算 (Demo)';
  const revision = engine.saved?.study.revision ?? 1;

  if (!ready || !engine.source || !engine.draft) {
    return {
      ready: false,
      studyName,
      revision,
      totalKnownCny: 0,
      totalComplete: false,
      budgetCny: null,
      budgetGapCny: null,
      overagePct: null,
      blockingCount: 0,
      warningCount: 0,
      healthStatus: 'PASS',
      zones: [],
      alerts: [],
      veBundlePatches: [],
      veBundleSavingsCny: 0,
      complianceBundlePatches: [],
    };
  }

  const zones = engine.source.zones ?? [];
  const stats = procurementStats(engine.spatial);
  const totalKnownCny = numOrZero(engine.spatial.total ?? engine.spatial.knownSubtotal);
  const totalComplete = engine.spatial.total != null;
  const budgetCny = engine.budgetNum;
  const budgetGapCny =
    engine.grandGap ?? (budgetCny != null ? budgetCny - totalKnownCny : null);

  const allAlerts: StudyTectonicAlert[] = [];
  const zoneSnapshots: ZoneTectonicSnapshot[] = [];
  const complianceBundlePatches: TectonicRemediationPatch[] = [];
  const veBundlePatches: TectonicRemediationPatch[] = [];
  let veBundleSavingsCny = 0;

  const tileWallSpec = engine.spatialCatalog.wall.find((w) => w.id === 'wall-tile-matte');
  const paintWallSpec = engine.spatialCatalog.wall.find((w) => w.id === 'wall-paint-warm');
  const gypsumCeilSpec = engine.spatialCatalog.ceiling.find((c) => c.id === 'ceil-gypsum');
  const mineralCeilSpec = engine.spatialCatalog.ceiling.find((c) => c.id === 'ceil-mineral');

  for (const z of zones) {
    const zAlerts: StudyTectonicAlert[] = [];
    const roomQty = engine.spatial.rooms[z.id];
    const floorAreaM2 = numOrZero(roomQty?.floor ?? z.quantity);
    const wallAreaM2 = numOrZero(roomQty?.wall);
    const skirtingM = numOrZero(roomQty?.skirting);
    const seamM = numOrZero(roomQty?.seam);

    const floorCard = findCardForZone(engine, z.id);
    const wallCfg = engine.spatialConfig.walls[z.id];
    const spliceCfg = engine.spatialConfig.splices[z.id];
    const ceilCfg = engine.spatialConfig.ceilings[z.id];

    const wallSpec = wallCfg?.enabled ? getWallMaterial(wallCfg.materialId) : null;
    const wallDetail = wallCfg?.detailId ? getDetailAssembly(wallCfg.detailId) : null;
    const ceilSpec = ceilCfg?.enabled
      ? engine.spatialCatalog.ceiling.find((c) => c.id === ceilCfg.materialId) ?? null
      : null;

    const isWetOrEntry = WET_OR_ENTRY_RE.test(z.name);
    const isPublicAcoustic = PUBLIC_ACOUSTIC_RE.test(z.name);
    const slip = slipScore(floorCard);

    // Rule 1: Wet / Entry zone slip resistance guard
    if (isWetOrEntry && floorCard && (slip === null || slip < 10)) {
      const safeAlt = findCompliantSlipCard(engine, floorCard);
      const deltaCny =
        safeAlt?.unitPrice != null && floorCard.unitPrice != null
          ? Math.round((safeAlt.unitPrice - floorCard.unitPrice) * floorAreaM2)
          : null;
      const patches: TectonicRemediationPatch[] =
        !z.locked && safeAlt
          ? [
              {
                zoneId: z.id,
                label: `替换为防滑合格材「${safeAlt.name.slice(0, 14)}」`,
                deltaCny,
                floorCardId: safeAlt.id,
                notice: `已将 ${z.name} 地面替换为合规防滑材料 ${safeAlt.name}`,
              },
            ]
          : [];
      zAlerts.push({
        id: `${z.id}:WET_ZONE_SLIP_HAZARD`,
        code: 'WET_ZONE_SLIP_HAZARD',
        severity: 'BLOCKING',
        zoneId: z.id,
        zoneName: z.name,
        title: '涉水 / 入口高频区防滑等级不足',
        standardBasis: '《建筑地面工程防滑技术规程》JGJ/T 331（涉水与门厅入口 ≥ R10）',
        detail: `${z.name}（${floorAreaM2.toFixed(1)} m²）当前地面为「${floorCard.name}」，未检出 R10 及以上防滑证据，存在湿态滑倒安全隐患。`,
        remediationHint: safeAlt
          ? `建议一键替换为防滑合格候选「${safeAlt.name}」或在横向比选中核对第三方防滑检测报告。`
          : '请在材料库中筛选带 R10/R11 防滑等级的哑光瓷砖或毛面石材替换。',
        patches,
        jumpTo: { tab: 'compare', zoneId: z.id },
      });
    }

    // Rule 2: Wall-Floor Recessed Plinth / Moisture Skirting Missing
    if (wallCfg?.enabled && wallCfg.materialId !== 'wall-none' && !wallCfg.detailId) {
      const shadowDetail = getDetailAssembly('dt-wl-01');
      const flushDetail = getDetailAssembly('dt-wl-02');
      const shadowDelta =
        shadowDetail.unitPrice != null ? Math.round(skirtingM * shadowDetail.unitPrice) : null;
      const flushDelta =
        flushDetail.unitPrice != null ? Math.round(skirtingM * flushDetail.unitPrice) : null;
      const primaryPatch: TectonicRemediationPatch = {
        zoneId: z.id,
        label: `加装 10mm 阴影缝踢脚（+${shadowDelta != null ? `¥${shadowDelta.toLocaleString()}` : '待核'}）`,
        deltaCny: shadowDelta,
        wall: { detailId: 'dt-wl-01' },
        notice: `已为 ${z.name} 补齐 10mm 内嵌铝合金阴影缝踢脚节点`,
      };
      if (!z.locked) complianceBundlePatches.push(primaryPatch);

      zAlerts.push({
        id: `${z.id}:WALL_FLOOR_PLINTH_MISSING`,
        code: 'WALL_FLOOR_PLINTH_MISSING',
        severity: isWetOrEntry ? 'BLOCKING' : 'WARNING',
        zoneId: z.id,
        zoneName: z.name,
        title: '墙地交接缺少防潮勒脚 / 踢脚收口节点',
        standardBasis: '《建筑装饰装修工程质量验收标准》GB 50210 · TectonicLoop 节点防潮规则',
        detail: `${z.name} 已启用「${wallSpec?.name ?? wallCfg.materialId}」（墙面净量 ${wallAreaM2.toFixed(1)} m²，周长约 ${skirtingM.toFixed(1)} m），但未配置墙地交接收口大样，拖地潮气与撞击极易引起墙根返碱开裂。`,
        remediationHint: '建议立即补齐内嵌铝合金阴影缝踢脚（dt-wl-01）或暗装平墙金属踢脚线（dt-wl-02）。',
        patches: z.locked
          ? []
          : [
              primaryPatch,
              {
                zoneId: z.id,
                label: `改配 60mm 暗装金属踢脚（+${flushDelta != null ? `¥${flushDelta.toLocaleString()}` : '待核'}）`,
                deltaCny: flushDelta,
                wall: { detailId: 'dt-wl-02' },
                notice: `已为 ${z.name} 补齐 60mm 暗装平墙金属踢脚线`,
              },
            ],
        jumpTo: { tab: 'plan', zoneId: z.id },
      });
    }

    // Rule 3: Large-span Microcement / High-Cost Wall Constructability & VE
    if (wallCfg?.enabled && wallCfg.materialId === 'wall-microcement' && (wallAreaM2 >= 24 || isWetOrEntry)) {
      const currPrice = wallSpec?.unitPrice ?? 210;
      const tileDelta =
        tileWallSpec?.unitPrice != null
          ? Math.round((tileWallSpec.unitPrice - currPrice) * wallAreaM2)
          : null;
      const paintDelta =
        paintWallSpec?.unitPrice != null
          ? Math.round((paintWallSpec.unitPrice - currPrice) * wallAreaM2)
          : null;
      zAlerts.push({
        id: `${z.id}:WET_MICROCEMENT_CRACK_RISK`,
        code: 'WET_MICROCEMENT_CRACK_RISK',
        severity: wallAreaM2 >= 36 ? 'BLOCKING' : 'WARNING',
        zoneId: z.id,
        zoneName: z.name,
        title: '大面积微水泥连续湿作业开裂与养护风险',
        standardBasis: '《商业空间快装构造与伸缩缝控制指引》§4.1（连续面积 > 24 m² 需设伸缩分缝或干挂替代）',
        detail: `${z.name} 连续微水泥墙面达 ${wallAreaM2.toFixed(1)} m²，现场多遍批刮养护周期长且基层微变形易产生贯通细裂，造价高（¥${currPrice}/m²）。`,
        remediationHint: '可一键切换为 600×1200 浅灰哑光墙砖（干湿通用、免开裂）或无机哑光乳胶漆实现同质感降本。',
        patches: z.locked
          ? []
          : [
              ...(tileWallSpec
                ? [
                    {
                      zoneId: z.id,
                      label: `替换 600×1200 哑光墙砖（省 ¥${Math.abs(tileDelta ?? 0).toLocaleString()}）`,
                      deltaCny: tileDelta,
                      wall: { materialId: 'wall-tile-matte' },
                      notice: `已将 ${z.name} 微水泥墙面替换为 600×1200 浅灰哑光墙砖`,
                    },
                  ]
                : []),
              ...(paintWallSpec
                ? [
                    {
                      zoneId: z.id,
                      label: `极限控本改无机乳胶漆（省 ¥${Math.abs(paintDelta ?? 0).toLocaleString()}）`,
                      deltaCny: paintDelta,
                      wall: { materialId: 'wall-paint-warm' },
                      notice: `已将 ${z.name} 墙面切换为哑光无机内墙乳胶漆以压缩造价与工期`,
                    },
                  ]
                : []),
            ],
        jumpTo: { tab: 'plan', zoneId: z.id },
      });
    }

    // Rule 4: Dual-Material Floor Splice Missing Transition Trim
    if (spliceCfg?.enabled && !spliceCfg.detailId) {
      const tTrim = getDetailAssembly('dt-fl-01');
      const slopeTrim = getDetailAssembly('dt-fl-03');
      const tDelta = tTrim.unitPrice != null ? Math.round(Math.max(1, seamM) * tTrim.unitPrice) : null;
      const slopeDelta =
        slopeTrim.unitPrice != null ? Math.round(Math.max(1, seamM) * slopeTrim.unitPrice) : null;
      const primaryPatch: TectonicRemediationPatch = {
        zoneId: z.id,
        label: `补齐 3mm 金属 T 型收口条（+${tDelta != null ? `¥${tDelta.toLocaleString()}` : '待核'}）`,
        deltaCny: tDelta,
        splice: { detailId: 'dt-fl-01' },
        notice: `已为 ${z.name} 地面拼缝补齐 3mm 极窄嵌入式金属 T 型收口条`,
      };
      if (!z.locked) complianceBundlePatches.push(primaryPatch);

      zAlerts.push({
        id: `${z.id}:FLOOR_SPLICE_TRIM_MISSING`,
        code: 'FLOOR_SPLICE_TRIM_MISSING',
        severity: 'BLOCKING',
        zoneId: z.id,
        zoneName: z.name,
        title: '双材地面拼缝缺失收口压条 / 过渡大样',
        standardBasis: '《建筑地面工程施工质量验收规范》GB 50209 · 异材交接抗崩边准则',
        detail: `${z.name} 已开启双材质地面分缝（接缝约 ${seamM.toFixed(1)} m），未指定金属收口条或过门石节点，两种材料厚度与热胀系数差异将直接导致崩瓷或绊脚高差。`,
        remediationHint: '点击下方按钮直接补齐 3mm 极窄嵌入式金属 T 型收口条或高低差斜面过渡条。',
        patches: z.locked
          ? []
          : [
              primaryPatch,
              {
                zoneId: z.id,
                label: `补齐高低差过渡条（+${slopeDelta != null ? `¥${slopeDelta.toLocaleString()}` : '待核'}）`,
                deltaCny: slopeDelta,
                splice: { detailId: 'dt-fl-03' },
                notice: `已为 ${z.name} 地面拼缝补齐铝合金斜面高低差过渡条`,
              },
            ],
        jumpTo: { tab: 'plan', zoneId: z.id },
      });
    }

    // Rule 5: Ceiling Acoustic / Cove Profile Guard
    if (ceilCfg?.enabled) {
      const coveLen = numOrZero(ceilCfg.coveLengthM);
      if (coveLen > 0 && !ceilCfg.coveDetailId) {
        const coveDetail = getDetailAssembly('dt-cl-01');
        const coveDelta = coveDetail.unitPrice != null ? Math.round(coveLen * coveDetail.unitPrice) : null;
        const primaryPatch: TectonicRemediationPatch = {
          zoneId: z.id,
          label: `补齐极简反光灯槽铝型材（+${coveDelta != null ? `¥${coveDelta.toLocaleString()}` : '待核'}）`,
          deltaCny: coveDelta,
          ceiling: { coveDetailId: 'dt-cl-01' },
          notice: `已为 ${z.name} 吊顶补齐极简反光灯槽铝型材节点`,
        };
        if (!z.locked) complianceBundlePatches.push(primaryPatch);
        zAlerts.push({
          id: `${z.id}:CEILING_ACOUSTIC_OR_COVE_RISK`,
          code: 'CEILING_ACOUSTIC_OR_COVE_RISK',
          severity: 'WARNING',
          zoneId: z.id,
          zoneName: z.name,
          title: '吊顶灯槽长度已计但缺少定型铝型材节点',
          standardBasis: '《民用建筑室内吊顶工程技术规程》· 防光斑与阴角开裂控制',
          detail: `${z.name} 已配置 ${coveLen.toFixed(1)} m 吊顶灯槽，但未绑定型材大样，现场木作手糊石膏板易出现暗影不均与线性开裂。`,
          remediationHint: '建议绑定预制极简反光灯槽铝型材（dt-cl-01）。',
          patches: z.locked ? [] : [primaryPatch],
          jumpTo: { tab: 'plan', zoneId: z.id },
        });
      } else if (isPublicAcoustic && floorAreaM2 >= 22 && ceilCfg.materialId === 'ceil-gypsum' && mineralCeilSpec) {
        const delta = Math.round(((mineralCeilSpec.unitPrice ?? 58) - (gypsumCeilSpec?.unitPrice ?? 31)) * floorAreaM2);
        zAlerts.push({
          id: `${z.id}:CEILING_ACOUSTIC_OR_COVE_RISK`,
          code: 'CEILING_ACOUSTIC_OR_COVE_RISK',
          severity: 'WARNING',
          zoneId: z.id,
          zoneName: z.name,
          title: '大跨度公共区平顶吸声混响预警',
          standardBasis: '《民用建筑隔声设计规范》GB 50118 · 公共空间混响时间控制',
          detail: `${z.name} 净面积 ${floorAreaM2.toFixed(1)} m²，采用常规石膏板平顶缺少多孔吸声构造，硬质地墙组合下易产生明显回声。`,
          remediationHint: '可一键升级为矿棉吸音板吊顶，提升声学舒适度。',
          patches: z.locked
            ? []
            : [
                {
                  zoneId: z.id,
                  label: `升级矿棉吸音板吊顶（+${delta.toLocaleString()} 元）`,
                  deltaCny: delta,
                  ceiling: { materialId: 'ceil-mineral' },
                  notice: `已将 ${z.name} 吊顶升级为矿棉吸音板`,
                },
              ],
          jumpTo: { tab: 'plan', zoneId: z.id },
        });
      }
    }

    // Rule 6: Zero-Hallucination Unpriced Item Guard (UNKNOWN_PRICE_MISSING)
    const unpricedRows = engine.spatial.rows.filter(
      (r) => r.status === 'unpriced' && r.zoneIds.includes(z.id),
    );
    for (const row of unpricedRows) {
      const pricedAlt =
        !z.locked && row.surface === 'floor'
          ? engine.allCards
              .filter(
                (c) =>
                  c.domain === 'floor' &&
                  Boolean(c.applyToken) &&
                  c.unitPrice != null &&
                  c.id !== floorCard?.id,
              )
              .sort((a, b) => (a.unitPrice ?? 9999) - (b.unitPrice ?? 9999))[0]
          : undefined;
      const altEstCny =
        pricedAlt?.unitPrice != null ? Math.round(pricedAlt.unitPrice * floorAreaM2) : null;
      const rowPatches: TectonicRemediationPatch[] = pricedAlt
        ? [
            {
              zoneId: z.id,
              label: `一键替换为已核价「${pricedAlt.name.slice(0, 12)}」（约 ¥${(altEstCny ?? 0).toLocaleString()}）`,
              deltaCny: altEstCny,
              floorCardId: pricedAlt.id,
              notice: `已将 ${z.name} 缺价地面替换为已核价主材 ${pricedAlt.name}，全屋总计已实时重算`,
            },
          ]
        : [];
      zAlerts.push({
        id: `${z.id}:UNKNOWN_PRICE:${row.id}`,
        code: 'UNKNOWN_PRICE_MISSING_GUARD',
        severity: 'WARNING',
        zoneId: z.id,
        zoneName: z.name,
        title: `UNKNOWN_PRICE_MISSING · 「${row.name}」单价待核`,
        standardBasis: 'Zero-LLM Decimal 诚实算账护栏（未知单价绝不臆造 0 值）',
        detail: `${z.name} 的「${row.name}」缺少权威实价，当前全屋总计已诚实降级为“已知采购小计”，防止向甲方错报低价。`,
        remediationHint: pricedAlt
          ? `可一键替换为已核价主材「${pricedAlt.name}」立即解锁完整总计，或跳转横向比选补齐原材报价。`
          : '点击跳转补齐该项材料报价，或开启顶栏参考锚点仅作内部试算。',
        patches: rowPatches,
        jumpTo: { tab: 'compare', zoneId: z.id, rowId: row.id },
      });
    }

    // Collect VE downgrade candidates for Budget Overrun / Value Engineering
    if (!z.locked) {
      if (wallCfg?.enabled && (wallCfg.materialId === 'wall-wood-slat' || wallCfg.materialId === 'wall-microcement') && wallAreaM2 > 0 && tileWallSpec?.unitPrice != null) {
        const currPrice = wallSpec?.unitPrice ?? 210;
        const targetSpec = wallCfg.materialId === 'wall-wood-slat' ? tileWallSpec : (paintWallSpec ?? tileWallSpec);
        if (targetSpec?.unitPrice != null && targetSpec.unitPrice < currPrice) {
          const save = Math.round((currPrice - targetSpec.unitPrice) * wallAreaM2);
          if (save > 0) {
            veBundlePatches.push({
              zoneId: z.id,
              label: `${z.name.split(' · ')[0]} 墙面 → ${targetSpec.name.slice(0, 12)}（省 ¥${save.toLocaleString()}）`,
              deltaCny: -save,
              wall: { materialId: targetSpec.id },
              notice: `已对 ${z.name} 执行墙面 VE 降本替换`,
            });
            veBundleSavingsCny += save;
          }
        }
      }
      if (ceilCfg?.enabled && (ceilCfg.materialId === 'ceil-perforated' || ceilCfg.materialId === 'ceil-aluminum') && floorAreaM2 > 0 && gypsumCeilSpec?.unitPrice != null) {
        const currPrice = ceilSpec?.unitPrice ?? 80;
        if (gypsumCeilSpec.unitPrice < currPrice) {
          const save = Math.round((currPrice - gypsumCeilSpec.unitPrice) * floorAreaM2);
          if (save > 0) {
            veBundlePatches.push({
              zoneId: z.id,
              label: `${z.name.split(' · ')[0]} 吊顶 → 常规石膏板平顶（省 ¥${save.toLocaleString()}）`,
              deltaCny: -save,
              ceiling: { materialId: 'ceil-gypsum' },
              notice: `已对 ${z.name} 执行吊顶 VE 降本替换`,
            });
            veBundleSavingsCny += save;
          }
        }
      }
    }

    allAlerts.push(...zAlerts);
    zoneSnapshots.push({
      zoneId: z.id,
      zoneName: z.name,
      locked: Boolean(z.locked),
      floorAreaM2,
      wallAreaM2,
      skirtingM,
      seamM,
      floorMaterialName: floorCard?.name ?? '未选地面材',
      floorSlipGrade: slip != null ? `R${slip}` : null,
      wallMaterialName: wallSpec?.name ?? '未启用墙面',
      wallDetailId: wallCfg?.detailId ?? null,
      wallDetailName: wallDetail?.name ?? null,
      spliceEnabled: Boolean(spliceCfg?.enabled),
      spliceDetailId: spliceCfg?.detailId ?? null,
      ceilingEnabled: Boolean(ceilCfg?.enabled),
      ceilingMaterialName: ceilSpec?.name ?? '未启用吊顶',
      blockingCount: zAlerts.filter((a) => a.severity === 'BLOCKING').length,
      warningCount: zAlerts.filter((a) => a.severity === 'WARNING').length,
      alerts: zAlerts,
    });
  }

  // Rule 7: Project-wide Pack Rounding Overage Guard
  if (stats.overagePct != null && stats.overagePct >= 14) {
    allAlerts.push({
      id: 'project:HIGH_OVERAGE_PACK_WASTE',
      code: 'HIGH_OVERAGE_PACK_WASTE',
      severity: 'WARNING',
      zoneId: null,
      zoneName: '全屋整箱取整损耗',
      title: `整箱向上取整富余率偏高（+${stats.overagePct.toFixed(1)}%）`,
      standardBasis: 'Decimal 整箱实买校验 · 模数损耗控制红线（≤ 14%）',
      detail: `当前全屋包装取整富余达 +${stats.overagePct.toFixed(1)}%（${stats.packUnitBreakdown || '整箱取整'}），说明部分房间净面积刚越过整箱边界，多付了一整箱成本。`,
      remediationHint: '可在「01 空间画布」微调分区轮廓模数，或在「02 横向比选」更换更小箱规的同效材料。',
      patches: [],
      jumpTo: { tab: 'plan' },
    });
  }

  // Rule 8: Project-wide Budget Overrun VE Trigger
  if (budgetCny != null && budgetGapCny != null && budgetGapCny < 0) {
    const overCny = Math.abs(Math.round(budgetGapCny));
    allAlerts.unshift({
      id: 'project:BUDGET_OVERRUN_VE_TRIGGER',
      code: 'BUDGET_OVERRUN_VE_TRIGGER',
      severity: 'BLOCKING',
      zoneId: null,
      zoneName: '全屋预算红线',
      title: `当前算量超出项目预算 ¥${overCny.toLocaleString()}`,
      standardBasis: 'Aurora × TectonicLoop 预算反制闭环（Decimal 权威预算上限校验）',
      detail: `当前全屋算量 ¥${Math.round(totalKnownCny).toLocaleString()} 已突破预算上限 ¥${Math.round(budgetCny).toLocaleString()}。`,
      remediationHint:
        veBundlePatches.length > 0
          ? `已自动识别 ${veBundlePatches.length} 处高单价墙/顶构造，点击下方即可一键执行同效异构 VE 降本（预计可省 ¥${veBundleSavingsCny.toLocaleString()}）。`
          : '建议前往「02 横向比选」为主材寻找高性价比平替或调整平面尺寸。',
      patches: veBundlePatches,
      jumpTo: { tab: 'compare' },
    });
  }

  const blockingCount = allAlerts.filter((a) => a.severity === 'BLOCKING').length;
  const warningCount = allAlerts.filter((a) => a.severity === 'WARNING').length;
  const healthStatus = blockingCount > 0 ? 'BLOCKING' : warningCount > 0 ? 'WARNING' : 'PASS';

  return {
    ready: true,
    studyName,
    revision,
    totalKnownCny,
    totalComplete,
    budgetCny,
    budgetGapCny,
    overagePct: stats.overagePct,
    blockingCount,
    warningCount,
    healthStatus,
    zones: zoneSnapshots,
    alerts: allAlerts,
    veBundlePatches,
    veBundleSavingsCny,
    complianceBundlePatches,
  };
}
