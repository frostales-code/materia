import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Building2,
  CheckCircle2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Undo2,
  Wrench,
} from 'lucide-react';
import DetailDiagram from '@/DetailDiagram';
import { getDetailAssembly } from '@/detailLibrary';
import type { AuroraEngine } from '@/editions/useAuroraEngine';
import {
  auditAuroraStudy,
  type StudyTectonicAlert,
  type TectonicRemediationPatch,
} from './auroraTectonicBridge';
import { TectonicLoopPreview } from './TectonicLoopPreview';
import type { TectonicShowcaseBundle } from './types';
import { fetchTectonic, readShowcase } from './tectonicRequests';
import { isGuestModeActive } from '@/editions/guestProvider';

interface TectonicWorkspaceProps {
  standalone?: boolean;
  engine?: AuroraEngine;
  resolvePrice?: (zoneId: string, rowId: string) => void;
  onSubModeChange?: (mode: 'study' | 'facade') => void;
}

type TectonicViewMode = 'study' | 'facade';
type SeverityFilter = 'ALL' | 'BLOCKING' | 'WARNING';

export default function TectonicWorkspace({
  standalone = false,
  engine,
  resolvePrice,
  onSubModeChange,
}: TectonicWorkspaceProps) {
  const [bundle, setBundle] = useState<TectonicShowcaseBundle | null>(null);
  const [isLiveEngine, setIsLiveEngine] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<TectonicViewMode>(engine && !standalone ? 'study' : 'facade');
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('ALL');
  const [focusedZoneId, setFocusedZoneId] = useState<string | null>(null);

  useEffect(() => {
    onSubModeChange?.(mode);
  }, [mode, onSubModeChange]);

  const report = useMemo(() => (engine ? auditAuroraStudy(engine) : null), [engine]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function load() {
      if (!isGuestModeActive()) {
        try {
          const data = await fetchTectonic('/api/tectonic/cases', readShowcase, signal, 3500);
          if (!signal.aborted) {
            setBundle(data);
            setIsLiveEngine(true);
          }
          return;
        } catch {
          if (signal.aborted) return;
        }
      }

      try {
        const data = await fetchTectonic('/data/tectonic_showcase_v1.json', readShowcase, signal, 10000);
        if (!signal.aborted) {
          setBundle(data);
          setIsLiveEngine(false);
        }
      } catch (err) {
        if (!signal.aborted) {
          setError(err instanceof Error ? err.message : '无法加载建构验证数据包');
        }
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  const filteredAlerts = useMemo(() => {
    if (!report) return [];
    return report.alerts.filter((alert) => {
      if (severityFilter !== 'ALL' && alert.severity !== severityFilter) return false;
      if (focusedZoneId && alert.zoneId !== null && alert.zoneId !== focusedZoneId) return false;
      return true;
    });
  }, [report, severityFilter, focusedZoneId]);

  const activeZoneSnapshot = useMemo(() => {
    if (!report?.zones.length) return null;
    return (
      report.zones.find((z) => z.zoneId === (focusedZoneId ?? engine?.selectedId)) ??
      report.zones[0]
    );
  }, [report, focusedZoneId, engine?.selectedId]);

  const activeDetailId =
    activeZoneSnapshot?.wallDetailId ??
    activeZoneSnapshot?.spliceDetailId ??
    'dt-wl-01';
  const activeDetail = useMemo(() => getDetailAssembly(activeDetailId), [activeDetailId]);

  const handleApplyPatch = (patch: TectonicRemediationPatch) => {
    if (!engine) return;
    engine.applyTectonicPatches([patch], patch.notice ?? `已回写：${patch.label}`);
  };

  const handleApplyComplianceAll = () => {
    if (!engine || !report?.complianceBundlePatches.length) return;
    engine.applyTectonicPatches(
      report.complianceBundlePatches,
      `已一键补齐 ${report.complianceBundlePatches.length} 处合规构造节点并同步全屋算量`,
    );
  };

  const handleApplyVeBundle = () => {
    if (!engine || !report?.veBundlePatches.length) return;
    engine.applyTectonicPatches(
      report.veBundlePatches,
      `已执行全屋 VE 降本回写（预计节省 ¥${report.veBundleSavingsCny.toLocaleString()}）`,
    );
  };

  const handleJump = (alert: StudyTectonicAlert) => {
    if (!engine || !alert.jumpTo) return;
    if (alert.jumpTo.rowId && alert.jumpTo.zoneId && resolvePrice) {
      resolvePrice(alert.jumpTo.zoneId, alert.jumpTo.rowId);
      return;
    }
    if (alert.jumpTo.zoneId) {
      engine.selectZone(alert.jumpTo.zoneId);
    }
    engine.setRealm('studio');
    engine.setTab(alert.jumpTo.tab);
  };

  return (
    <section
      style={standalone ? undefined : { backgroundColor: 'transparent' }}
      className={
        standalone
          ? 'min-h-dvh bg-background text-foreground px-6 sm:px-10 py-8 overflow-y-auto'
          : 'h-full w-full overflow-y-auto px-3 sm:px-5 py-4 text-foreground'
      }
      aria-label="TectonicLoop 建构排雷与单应性造价验证"
    >
      <div className="mx-auto max-w-[1360px] space-y-7 pb-10">
        {standalone && (
          <div className="flex items-center justify-between gap-4 border-b border-border pb-4">
            <div className="flex items-center gap-4">
              <button
                type="button"
                onClick={() => {
                  window.location.hash = 'editions';
                }}
                className="inline-flex h-9 items-center gap-2 border border-border bg-card px-3.5 text-sm font-semibold text-foreground hover:bg-secondary transition-colors"
              >
                <ArrowLeft className="w-4 h-4" />
                返回材研工作台
              </button>
              <span className="font-display text-sm font-bold tracking-wider text-muted-foreground">
                MATERIA // TECTONIC HUD
              </span>
            </div>
            <span className="text-sm text-muted-foreground">
              {isLiveEngine ? '本地实时算量引擎已连接' : '确定性离线快照'}
            </span>
          </div>
        )}

        {/* Sharp Mechanical HUD Mode Switch Bay */}
        {engine && !standalone && (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div
              role="group"
              aria-label="建构排雷工作模式"
              className="dt-optical-tabs"
            >
              <button
                type="button"
                onClick={() => setMode('study')}
                className={`dt-optical-tab inline-flex items-center gap-2 text-sm font-semibold ${
                  mode === 'study' ? 'is-on' : ''
                }`}
              >
                <ShieldAlert className="w-4 h-4" />
                <span>当前项目排雷</span>
                {report?.ready && (report.blockingCount > 0 || report.warningCount > 0) && (
                  <span
                    className={`text-xs font-bold tabular-nums ${
                      report.blockingCount > 0
                        ? 'text-red-500 dark:text-red-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {report.blockingCount > 0
                      ? `${report.blockingCount} 阻断`
                      : `${report.warningCount} 警告`}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setMode('facade')}
                className={`dt-optical-tab inline-flex items-center gap-2 text-sm font-semibold ${
                  mode === 'facade' ? 'is-on' : ''
                }`}
              >
                <Building2 className="w-4 h-4" />
                <span>商业立面 3D 验证</span>
              </button>
            </div>

            {engine.hasDraft && (
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  disabled={engine.busy || engine.loading || !!engine.uncertain}
                  title="恢复上次保存的试算，放弃所有未保存的分区、材料与预算修改"
                  onClick={engine.discardDraft}
                  className="inline-flex h-9 items-center gap-2 border border-border bg-card px-3.5 text-sm font-semibold text-muted-foreground hover:text-foreground transition-colors"
                >
                  <Undo2 className="w-4 h-4" />
                  <span>撤销全部未保存修改</span>
                </button>
                <button
                  type="button"
                  disabled={!engine.canSave || engine.busy}
                  onClick={() => void engine.save()}
                  className="dt-hud-action-plate is-signal inline-flex h-9 items-center gap-2 px-4 text-sm font-bold disabled:opacity-40"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>保存回写 · v{(engine.saved?.study.revision ?? 1) + 1}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* MODE 1: LIVE AURORA STUDY BIDIRECTIONAL TECTONIC AUDIT */}
        {mode === 'study' && engine && report && (
          !report.ready ? (
            <div className="dt-hud-panel is-signal px-8 py-14 text-center space-y-5">
              <div className="mx-auto flex h-12 w-12 items-center justify-center border border-border bg-secondary text-foreground">
                <ShieldCheck className="w-6 h-6" />
              </div>
              <div className="space-y-2">
                <h2 className="font-display text-xl font-bold text-foreground">
                  打开试算研究以启动实时建构排雷
                </h2>
                <p className="text-sm leading-relaxed text-muted-foreground max-w-lg mx-auto">
                  接入当前空间分区、材料单价与预算基线后，系统将自动核验防滑安全、墙地收口节点与预算红线，并支持一键回写工作台。
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                <button
                  type="button"
                  disabled={engine.busy || engine.loading}
                  onClick={() => {
                    if (engine.available) void engine.create();
                    else { engine.setRealm('studio'); engine.setTab('plan'); }
                  }}
                  className="dt-hud-action-plate is-primary inline-flex h-10 items-center gap-2 px-5 text-sm font-bold"
                >
                  <Sparkles className="w-4 h-4" />
                  <span>{engine.available ? '打开四区域样本' : '返回画布选择或新建项目'}</span>
                </button>
              </div>
            </div>
          ) : engine.source && !engine.source.zones.length ? (
            <div className="dt-hud-panel grid justify-items-center gap-4 px-8 py-14 text-center">
              <h2 className="font-display text-xl font-bold text-foreground">暂无可核验的分区</h2>
              <button type="button" className="dt-hud-action-plate is-primary h-10 px-5"
                onClick={() => { engine.setRealm('studio'); engine.setTab('plan'); engine.setCanvasView('2d'); }}>
                去画布新增分区
              </button>
            </div>
          ) : (
            <div className="space-y-8">
              {/* Cardless Metric Horizon Strip (Option 3 Primitive: Zero Outer Box, 1px Column Hairlines) */}
              <div className="dt-metric-horizon py-5 border-y border-border">
                <div className="dt-tec-kpi-grid grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-[1.15fr_1fr_1fr_auto] lg:items-center lg:divide-x lg:divide-border">
                  <div className="space-y-1">
                    <div className="text-sm text-muted-foreground">
                      {report.totalComplete ? '全屋实时造价' : '已知采购小计'}
                    </div>
                    <div className="font-display text-[26px] leading-tight font-bold tracking-tight tabular-nums text-foreground">
                      ¥{Math.round(report.totalKnownCny).toLocaleString()}
                    </div>
                    <div
                      className={`text-sm tabular-nums ${
                        report.budgetGapCny != null && report.budgetGapCny < 0
                          ? 'font-semibold text-destructive'
                          : 'text-muted-foreground'
                      }`}
                    >
                      {report.budgetGapCny != null
                        ? report.budgetGapCny < 0
                          ? `超出预算 ¥${Math.abs(Math.round(report.budgetGapCny)).toLocaleString()}`
                          : `预算余量 ¥${Math.round(report.budgetGapCny).toLocaleString()}`
                        : '尚未设定预算上限'}
                    </div>
                  </div>

                  <div className="space-y-1 lg:pl-7">
                    <div className="text-sm text-muted-foreground">
                      建构排雷校验
                    </div>
                    <div className="flex items-baseline gap-3 font-display text-[26px] leading-tight font-bold tracking-tight tabular-nums">
                      <span className={report.blockingCount > 0 ? 'text-destructive' : 'text-emerald-600 dark:text-emerald-400'}>
                        {report.blockingCount} 阻断
                      </span>
                      <span className="text-base font-semibold text-amber-600 dark:text-amber-400">
                        {report.warningCount} 警告
                      </span>
                    </div>
                    <div className="text-sm text-muted-foreground">
                      {report.studyName} · {report.zones.length} 个分区同步校验
                    </div>
                  </div>

                  <div className="space-y-1 lg:pl-7">
                    <div className="text-sm text-muted-foreground">
                      整箱取整损耗
                    </div>
                    <div className="font-display text-[26px] leading-tight font-bold tracking-tight tabular-nums text-foreground">
                      {report.overagePct != null ? `+${report.overagePct.toFixed(1)}%` : '待核'}
                    </div>
                    <div className="text-sm text-muted-foreground">
                      {report.overagePct != null && report.overagePct >= 14
                        ? '高于 14% 模数警戒线'
                        : '处于合理施工模数区间'}
                    </div>
                  </div>

                  <div className="lg:pl-7 flex flex-col items-start lg:items-end justify-center gap-2">
                    {report.complianceBundlePatches.length > 0 ? (
                      <button
                        type="button"
                        disabled={engine.busy}
                        onClick={handleApplyComplianceAll}
                        className="dt-hud-action-plate is-signal inline-flex h-10 items-center gap-2 px-5 text-sm font-semibold disabled:opacity-40"
                      >
                        <Wrench className="w-4 h-4" />
                        <span>一键补齐 {report.complianceBundlePatches.length} 处合规节点</span>
                      </button>
                    ) : report.veBundlePatches.length > 0 ? (
                      <button
                        type="button"
                        disabled={engine.busy}
                        onClick={handleApplyVeBundle}
                        className="dt-hud-action-plate is-signal inline-flex h-10 items-center gap-2 px-5 text-sm font-semibold disabled:opacity-40"
                      >
                        <Sparkles className="w-4 h-4" />
                        <span>全屋 VE 降本 · 省 ¥{report.veBundleSavingsCny.toLocaleString()}</span>
                      </button>
                    ) : (
                      <div className="text-sm text-muted-foreground lg:text-right">
                        <div className="font-semibold text-foreground">
                          {report.alerts.length ? '请逐项核对下方风险' : '常规节点已合规'}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Asymmetric Staggered 2-Column Workspace (Container-Query Responsive) */}
              <div className="dt-tec-split-grid grid grid-cols-1 gap-8 lg:grid-cols-12 items-start">
                {/* Left 7 Cols: Sharp Diagnostic Alert Plates */}
                <div className="dt-tec-main-col space-y-5 lg:col-span-7 min-w-0">
                  <div className="dt-tec-section-head flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-baseline gap-3">
                      <h2 className="font-display text-lg font-bold text-foreground">
                        待处理事项
                      </h2>
                      <span className="text-sm text-muted-foreground tabular-nums">
                        共 {filteredAlerts.length} 项
                      </span>
                      {focusedZoneId && (
                        <button
                          type="button"
                          onClick={() => setFocusedZoneId(null)}
                          className="border border-border bg-secondary px-2.5 py-1 text-sm font-medium text-foreground hover:bg-secondary/80 transition-colors"
                        >
                          筛选：{report.zones.find((z) => z.zoneId === focusedZoneId)?.zoneName} ×
                        </button>
                      )}
                    </div>

                    <div className="dt-optical-tabs is-compact">
                      {(
                        [
                          ['ALL', '全部'],
                          ['BLOCKING', `阻断 ${report.blockingCount}`],
                          ['WARNING', `警告 ${report.warningCount}`],
                        ] as const
                      ).map(([val, lbl]) => (
                        <button
                          key={val}
                          type="button"
                          onClick={() => setSeverityFilter(val)}
                          className={`dt-optical-tab text-sm font-medium ${
                            severityFilter === val ? 'is-on' : ''
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  {filteredAlerts.length === 0 && report.alerts.length > 0 ? (
                    <div className="dt-hud-panel p-8 space-y-4" role="status">
                      <p>当前筛选条件下无匹配项（{focusedZoneId ? '全项目' : '其余级别'}仍有 {report.alerts.length} 项风险）</p>
                      <button type="button" className="dt-hud-action-plate"
                        onClick={() => { setSeverityFilter('ALL'); setFocusedZoneId(null); }}>
                        查看全部风险
                      </button>
                    </div>
                  ) : filteredAlerts.length === 0 ? (
                    <div className="dt-hud-panel border-emerald-500/40 p-8 space-y-4">
                      <div className="flex items-center gap-2.5 text-emerald-700 dark:text-emerald-300">
                        <ShieldCheck className="w-5 h-5" />
                        <h3 className="font-display text-base font-bold">
                          当前范围全部通过建构核验
                        </h3>
                      </div>
                      <p className="text-sm leading-relaxed text-muted-foreground max-w-[56ch]">
                        受检分区的防滑安全、墙地收口节点与预算基线均满足工程要求。你可以直接前往采购清单导出正式报价表，或切至商业立面验证门头分缝。
                      </p>
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            engine.setRealm('studio');
                            engine.setTab('schedule');
                          }}
                          className="dt-hud-action-plate is-primary inline-flex h-10 items-center gap-2 px-5 text-sm font-semibold"
                        >
                          <span>前往采购清单导出</span>
                          <ArrowUpRight className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="dt-filament-stream divide-y divide-border border-t border-border">
                      {filteredAlerts.map((alert) => {
                        const isBlocking = alert.severity === 'BLOCKING';
                        return (
                          <article
                            key={alert.id}
                            className={`dt-filament-row ${isBlocking ? 'is-blocking' : 'is-warning'} py-5 pl-5 pr-2 space-y-3`}
                          >
                            {/* Clean Plain-Text Metadata Row */}
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="flex items-center gap-2.5 text-sm">
                                <span
                                  className={`h-2 w-2 rotate-45 shrink-0 ${
                                    isBlocking ? 'bg-red-500' : 'bg-amber-500'
                                  }`}
                                  aria-hidden="true"
                                />
                                <span
                                  className={`font-semibold ${
                                    isBlocking ? 'text-red-600 dark:text-red-400' : 'text-amber-700 dark:text-amber-400'
                                  }`}
                                >
                                  {isBlocking ? '阻断项' : '需核查'}
                                </span>
                                <span className="text-muted-foreground">·</span>
                                <span className="font-medium text-foreground">{alert.zoneName}</span>
                              </div>

                              {alert.jumpTo && (
                                <button
                                  type="button"
                                  onClick={() => handleJump(alert)}
                                  className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
                                >
                                  <span>定位到工作台</span>
                                  <ArrowUpRight className="w-4 h-4" />
                                </button>
                              )}
                            </div>

                            {/* Clear Headline + Comfortable Prose */}
                            <div className="space-y-2">
                              <h3 className="font-display text-lg font-bold tracking-tight text-foreground">
                                {alert.title.replace(/^UNKNOWN_PRICE_MISSING\s*·\s*/, '')}
                              </h3>
                              <p className="text-sm leading-relaxed text-muted-foreground max-w-[60ch]">
                                {alert.detail}
                              </p>
                              <p className="text-sm text-muted-foreground/85 pt-0.5">
                                核验依据：{alert.standardBasis}
                              </p>
                            </div>

                            {/* Single Clear Primary Chamfered Write-Back Action */}
                            {alert.patches.length > 0 && (
                              <div className="flex flex-wrap items-center gap-3 pt-1">
                                {alert.patches.map((patch, idx) => (
                                  <button
                                    key={`${alert.id}:patch:${idx}`}
                                    type="button"
                                    disabled={engine.busy}
                                    onClick={() => handleApplyPatch(patch)}
                                    className={`inline-flex h-10 items-center gap-2 px-4 text-sm font-semibold disabled:opacity-40 ${
                                      idx === 0
                                        ? 'dt-hud-action-plate is-primary'
                                        : 'border border-border bg-secondary text-foreground hover:border-foreground'
                                    }`}
                                  >
                                    <Wrench className="w-4 h-4" />
                                    <span>{patch.label}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Right 5 Cols: Open Frameless Zone Matrix + Cross-Section (Zero Enclosed Boxes) */}
                <div className="dt-tec-side-col space-y-8 lg:col-span-5 lg:pl-6 lg:border-l lg:border-border min-w-0">
                  <div className="space-y-3">
                    <div className="flex items-baseline justify-between gap-2 pb-2.5 border-b border-border">
                      <h2 className="font-display text-lg font-bold text-foreground">
                        空间分区状态
                      </h2>
                      <span className="text-sm text-muted-foreground">
                        点选左侧底图或下方分区联动
                      </span>
                    </div>

                    <div className="divide-y divide-border">
                      {report.zones.map((z) => {
                        const isFocused = activeZoneSnapshot?.zoneId === z.zoneId;
                        const statusColor =
                          z.blockingCount > 0
                            ? 'bg-red-500'
                            : z.warningCount > 0
                              ? 'bg-amber-500'
                              : 'bg-emerald-500';
                        return (
                          <button
                            key={z.zoneId}
                            type="button"
                            onClick={() => {
                              setFocusedZoneId((curr) => (curr === z.zoneId ? null : z.zoneId));
                              engine.selectZone(z.zoneId);
                            }}
                            className={`w-full py-3.5 px-3 text-left transition-colors ${
                              isFocused
                                ? 'bg-secondary/85 border-l-2 border-l-foreground'
                                : 'bg-transparent hover:bg-secondary/45 border-l-2 border-l-transparent'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span className={`h-2 w-2 rotate-45 shrink-0 ${statusColor}`} />
                                <span className="text-sm font-semibold text-foreground truncate">
                                  {z.zoneName}
                                </span>
                              </div>
                              <span className="text-sm font-bold tabular-nums text-foreground shrink-0">
                                {z.floorAreaM2.toFixed(1)} m²
                              </span>
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm text-muted-foreground">
                              <span className="truncate">
                                {z.floorMaterialName} · {z.wallMaterialName}
                              </span>
                              <span className="shrink-0 tabular-nums font-medium">
                                {z.blockingCount === 0 && z.warningCount === 0
                                  ? '合规'
                                  : `${z.blockingCount} 阻断 · ${z.warningCount} 警告`}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Clean Open Architectural Detail Cross-Section (Hairline Separated, Zero Box) */}
                  {activeZoneSnapshot && (
                    <div className="pt-6 border-t border-border space-y-4">
                      <div className="flex items-baseline justify-between gap-3">
                        <div className="space-y-0.5 min-w-0">
                          <h3 className="font-display text-base font-bold text-foreground truncate">
                            {activeDetail.name}
                          </h3>
                          <p className="text-sm text-muted-foreground">
                            {activeZoneSnapshot.zoneName} · 构造节点剖面（{activeDetail.code}）
                          </p>
                        </div>
                        <span className="text-sm font-semibold tabular-nums text-foreground shrink-0">
                          {activeDetail.unitPrice != null
                            ? `¥${activeDetail.unitPrice}/${activeDetail.unit}`
                            : '单价待核'}
                        </span>
                      </div>

                      <div className="bg-background/55 p-4 border-y border-border overflow-hidden">
                        <DetailDiagram svgKey={activeDetail.svgKey} />
                      </div>

                      <div className="flex items-center justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            engine.selectZone(activeZoneSnapshot.zoneId);
                            engine.setRealm('studio');
                            engine.setTab('plan');
                          }}
                          className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground hover:opacity-75 transition-opacity"
                        >
                          <span>前往空间画布调整此分区</span>
                          <ArrowUpRight className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )
        )}

        {/* MODE 2: COMMERCIAL FACADE BEFORE/AFTER CURTAIN + HOMOGRAPHY 3D SANDBOX */}
        {mode === 'facade' && (
          error ? (
            <div className="dt-hud-panel border-destructive/40 bg-destructive/10 p-6 text-sm text-destructive">
              建构排雷数据包加载失败：{error}
            </div>
          ) : (
            <TectonicLoopPreview tectonicBundle={bundle} isLiveEngine={isLiveEngine} />
          )
        )}
      </div>
    </section>
  );
}
