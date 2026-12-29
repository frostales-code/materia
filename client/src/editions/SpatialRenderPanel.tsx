import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, CheckCircle2, AlertTriangle, ShieldCheck, Sparkles, X, Layers, RefreshCw } from 'lucide-react';
import type { AuroraEngine } from './useAuroraEngine';
import { guestUnavailable } from './providerCapabilities';
import { formatCny } from './evidenceBoard';
import type { CapturedSpatialPasses } from '@/spatial3d/capture';
import type { CameraPreset, RenderFreshness, SpatialRenderSnapshot } from '@/spatial3d/types';

type PassTab = 'output' | 'base' | 'edges' | 'surface_ids';

const VERIFICATION_COPY = {
  verified_base: {
    label: '三维几何直出 · 100% 一致',
    tone: 'is-verified',
    note: '基于当前 WebGL 真实米制贴图与门窗拓扑直接冻结，零 AI 幻觉、零云端费用。',
  },
  ai_reviewed: {
    label: 'AI 受控写实 · 几何与色相校验通过',
    tone: 'is-reviewed',
    note: '已通过边缘重叠度与 Surface ID 区域主色一致性后验校验。',
  },
  concept: {
    label: '概念参考 · 检测到几何/色相偏移',
    tone: 'is-concept',
    note: 'AI 输出与三维基准线框或材质主色存在偏差，仅供氛围参考，请随时切换对比本地三维基准。',
  },
} as const;

export function SpatialRenderPanel({
  engine,
  onCapturePasses,
  onClose,
}: {
  engine: AuroraEngine;
  onCapturePasses: () => Promise<{ passes: CapturedSpatialPasses; camera: CameraPreset }>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<SpatialRenderSnapshot[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [freshness, setFreshness] = useState<RenderFreshness | null>(null);
  const [passTab, setPassTab] = useState<PassTab>('output');
  const [provider, setProvider] = useState<'gemini' | 'openai'>('gemini');
  const [loadingList, setLoadingList] = useState(true);
  const [rendering, setRendering] = useState<'verified_base' | 'ai_enhance' | null>(null);
  const [panelError, setPanelError] = useState('');
  const pendingIdemRef = useRef<{ sig: string; key: string; captureId?: string } | null>(null);

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  const refreshList = async (preferId?: string) => {
    setLoadingList(true);
    try {
      const list = await engine.listSpatialRenders();
      setItems(list);
      setSelectedId((prev) => preferId ?? (prev && list.some((i) => i.id === prev) ? prev : list[0]?.id ?? null));
    } catch (e) {
      setPanelError(e instanceof Error ? e.message : '加载三维存证列表失败');
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    void refreshList();
  }, [engine.saved?.study.id]);

  const active = useMemo(
    () => items.find((i) => i.id === selectedId) ?? items[0] ?? null,
    [items, selectedId],
  );

  useEffect(() => {
    if (!active) {
      setFreshness(null);
      return;
    }
    let alive = true;
    void engine
      .checkSpatialRenderFreshness(active.id)
      .then((res) => {
        if (alive) setFreshness(res);
      })
      .catch(() => {
        if (alive) setFreshness(null);
      });
    return () => {
      alive = false;
    };
  }, [active?.id, engine.saved?.study.revision]);

  const canRender = engine.capabilities.cloudSpatialRender && !engine.hasDraft && !engine.busy && !rendering;
  const disableReason = !engine.capabilities.cloudSpatialRender
    ? guestUnavailable.cloudSpatialRender
    : engine.hasDraft
      ? '画布有未保存草稿，请先点击顶栏“保存”后再冻结三维证据卡。'
      : undefined;

  const runRender = async (mode: 'verified_base' | 'ai_enhance') => {
    if (!canRender) return;
    setPanelError('');
    setRendering(mode);
    const sig = `${engine.saved?.study.revision ?? 0}:${engine.scheme}:${mode}:${provider}`;
    if (!pendingIdemRef.current || pendingIdemRef.current.sig !== sig) {
      pendingIdemRef.current = {
        sig,
        key: `render-${engine.saved?.study.revision ?? 0}-${engine.scheme}-${mode}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      };
    }
    try {
      const savedCap = pendingIdemRef.current.captureId;
      const captured = savedCap ? null : await onCapturePasses();
      const snap = await engine.captureAndRenderSpatial({
        passes: captured?.passes,
        camera: captured?.camera,
        reuseCaptureId: savedCap,
        onCaptureUploaded: (cid) => {
          if (pendingIdemRef.current?.sig === sig) pendingIdemRef.current.captureId = cid;
        },
        mode,
        scheme: engine.scheme,
        provider,
        maxCostUsd: '0.15',
        idempotencyKey: pendingIdemRef.current.key,
      });
      pendingIdemRef.current = null;
      setPassTab('output');
      await refreshList(snap.id);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '空间渲染失败，请检查服务或环境变量配置。';
      const status = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : null;
      const serverDetail = typeof (e as { detail?: unknown })?.detail === 'string' ? (e as { detail: string }).detail : '';
      const isPendingInFlight = status === 409 && serverDetail.includes('正在处理中');
      if (!isPendingInFlight && (status === 409 || status === 400 || status === 404 || status === 422)) {
        pendingIdemRef.current = null;
      }
      setPanelError(serverDetail || msg);
    } finally {
      setRendering(null);
    }
  };

  const roomsCount = engine.source?.zones.length ?? 0;
  const s3d = engine.draft?.canvas?.spatial3d;
  const openingsCount = s3d?.openings.filter((o) => o.status === 'confirmed').length ?? 0;
  const structuredRooms = s3d
    ? Object.values(s3d.rooms).filter((r) => r.openingMode === 'structured').length
    : 0;
  const isFallbackBase =
    active?.mode === 'ai_enhance' &&
    active.verification === 'concept' &&
    Boolean(active.verificationMetrics.notes?.some((n) => n.includes('本地图像解码/编码失败')));
  const isUnverifiedConcept =
    active?.mode === 'ai_enhance' &&
    active.verification === 'concept' &&
    !isFallbackBase &&
    active.verificationMetrics.edgeOverlap == null;
  const verMeta = active
    ? isFallbackBase
      ? {
          label: '概念降级 · 已展示本地三维基准图',
          tone: 'is-concept' as const,
          note: active.verificationMetrics.notes?.[0] || '云端结果本地解码失败，已保守展示本地三维基准图。',
        }
      : isUnverifiedConcept
        ? {
            label: '概念参考 · 后验校验未完成',
            tone: 'is-concept' as const,
            note: active.verificationMetrics.notes?.[0] || '后验图像校验未能完成，已保守降级标注为概念参考。',
          }
        : VERIFICATION_COPY[active.verification]
    : null;

  return (
    <dialog
      ref={dialogRef}
      className="dt-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="空间三维存证与受控写实渲染"
      onCancel={(ev) => {
        ev.preventDefault();
        if (!rendering) onClose();
      }}
    >
      <section className="dt-dialog dt-render-dialog">
        <header className="dt-render-head">
          <div>
            <h2>空间三维出图与算量证据卡</h2>
            <p className="dt-render-sub">
              {roomsCount} 个分区 · {openingsCount} 处已确认门窗洞口
              {structuredRooms > 0 ? `（${structuredRooms} 室已开启实体扣洞）` : '（传统洞口系数）'}
              {' · '}
              全屋当前造价：
              <strong>
                {engine.spatial.total != null
                  ? formatCny(engine.spatial.total)
                  : `已知 ${formatCny(engine.spatial.knownSubtotal)}（含待补价）`}
              </strong>
            </p>
          </div>
          <button type="button" onClick={onClose} disabled={!!rendering} aria-label="关闭空间出图面板">
            <X size={15} /> 关闭
          </button>
        </header>

        <div className="dt-render-controls">
          <div className="dt-render-action-card">
            <div className="dt-render-card-title">
              <ShieldCheck size={15} />
              <strong>本地三维基准证据卡（离线 · ¥0）</strong>
            </div>
            <p>同步抓取当前视角的米制三维主图、边缘线框、深度与材质表面 ID 四通道，直接冻结绑定当前 SKU 与整箱采购账本。</p>
            <button
              type="button"
              className="dt-primary"
              disabled={!canRender}
              title={disableReason}
              onClick={() => void runRender('verified_base')}
            >
              <Camera size={14} />
              {rendering === 'verified_base' ? '正在冻结四通道基准…' : '冻结三维基准证据卡（离线 · ¥0）'}
            </button>
          </div>

          <div className="dt-render-action-card">
            <div className="dt-render-card-title">
              <Sparkles size={15} />
              <strong>AI 受控写实增强（几何与表面锁约束）</strong>
            </div>
            <p>仅在离线三维基准之上增强真实光影质感；自动校验边缘对齐度与表面色相，偏离时降级标注为“概念参考”。</p>
            <div className="dt-render-ai-row">
              <label>
                模型通道{' '}
                <select
                  aria-label="AI 渲染模型通道"
                  value={provider}
                  disabled={!!rendering}
                  onChange={(ev) => setProvider(ev.target.value as 'gemini' | 'openai')}
                >
                  <option value="gemini">Gemini Image</option>
                  <option value="openai">OpenAI Image</option>
                </select>
              </label>
              <span className="dt-render-cap-tag mono">上限 ≤ $0.15/次 · STRICT_FREE 自动阻断</span>
              <button
                type="button"
                disabled={!canRender}
                title={disableReason}
                onClick={() => void runRender('ai_enhance')}
              >
                <Sparkles size={14} />
                {rendering === 'ai_enhance' ? '正在生成并校验…' : '生成受控写实图'}
              </button>
            </div>
          </div>
        </div>

        {disableReason && (
          <div className="dt-render-notice" role="status">
            <AlertTriangle size={14} /> <span>{disableReason}</span>
          </div>
        )}
        {panelError && (
          <div className="dt-render-error" role="alert">
            <AlertTriangle size={14} /> <span>{panelError}</span>
          </div>
        )}

        <div className="dt-render-body">
          <aside className="dt-render-rail" aria-label="已保存的空间证据卡">
            <div className="dt-render-rail-head">
              <span>已存证快照 ({items.length})</span>
              <button type="button" onClick={() => void refreshList()} disabled={loadingList} title="刷新列表">
                <RefreshCw size={12} />
              </button>
            </div>
            {loadingList ? (
              <p className="dt-render-empty">正在读取存证记录…</p>
            ) : !items.length ? (
              <p className="dt-render-empty">尚无空间出图存证。点击上方“冻结三维基准证据卡”即可离线生成第一张可审计图纸。</p>
            ) : (
              <ul className="dt-render-list">
                {items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className={item.id === active?.id ? 'is-selected' : undefined}
                      onClick={() => {
                        setSelectedId(item.id);
                        setPassTab('output');
                      }}
                    >
                      <span className="dt-render-item-top">
                        <strong>{item.mode === 'verified_base' ? '三维基准卡' : `AI 增强 (${item.provider})`}</strong>
                        <small className="mono">v{item.studyRevision}</small>
                      </span>
                      <span className="dt-render-item-meta mono">
                        {item.verification} · {item.evidence.totalAmount ? formatCny(item.evidence.totalAmount) : `已知 ${formatCny(item.evidence.knownSubtotal)}`}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>

          <div className="dt-render-stage">
            {active ? (
              <>
                <div className="dt-render-stage-bar">
                  <div className="dt-seg" role="tablist" aria-label="通道对比切换">
                    {(
                      [
                        ['output', active.mode === 'verified_base' ? '冻结基准图' : isFallbackBase ? '降级底图（基准图）' : 'AI 写实图'],
                        ['base', '本地三维基准'],
                        ['edges', '几何线框锁'],
                        ['surface_ids', '材质分区锁'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={passTab === key}
                        onClick={() => setPassTab(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {freshness && (
                    <div className="dt-freshness-pills" role="status">
                      <span className={`dt-fresh-pill ${freshness.imageStatus === 'FRESH' ? 'is-fresh' : 'is-stale'}`}>
                        <Layers size={12} /> 图像：{freshness.imageStatus}
                      </span>
                      <span className={`dt-fresh-pill ${freshness.pricingStatus === 'FRESH' ? 'is-fresh' : 'is-stale'}`}>
                        <CheckCircle2 size={12} /> 账本：{freshness.pricingStatus}
                      </span>
                    </div>
                  )}
                </div>

                {freshness && freshness.imageStatus === 'FRESH' && freshness.pricingStatus === 'STALE' && (
                  <p className="dt-fresh-note">
                    仅报价/单价发生变更：空间几何与材料选型未变，当前三维渲染图像依然 <strong>FRESH 有效</strong>，无需重新出图。
                  </p>
                )}

                <div className="dt-render-canvas-box">
                  <img
                    src={engine.spatialRenderAssetUrl(active.id, passTab)}
                    alt={`${active.evidence.studyName} - ${passTab}`}
                  />
                </div>

                {verMeta && (
                  <div className={`dt-verify-strip ${verMeta.tone}`}>
                    <strong>{verMeta.label}</strong>
                    <span>{verMeta.note}</span>
                    {!isFallbackBase && !isUnverifiedConcept && active.verificationMetrics.notes?.length > 0 && (
                      <span>{active.verificationMetrics.notes.join(' · ')}</span>
                    )}
                    {active.verificationMetrics.edgeOverlap != null && (
                      <span className="mono">
                        边缘重合 {(active.verificationMetrics.edgeOverlap * 100).toFixed(0)}% · RGB 色差 {active.verificationMetrics.colorDelta?.toFixed(1) ?? '—'}
                      </span>
                    )}
                  </div>
                )}

                <div className="dt-render-receipt">
                  <h4>冻结材料与整箱采购回执（v{active.studyRevision}）</h4>
                  <table>
                    <thead>
                      <tr>
                        <th>部位</th>
                        <th>材料名称</th>
                        <th className="is-num">净量</th>
                        <th className="is-num">整箱/件</th>
                        <th className="is-num">小计</th>
                      </tr>
                    </thead>
                    <tbody>
                      {active.evidence.procurementRows.map((row, idx) => (
                        <tr key={`${row.surface}-${row.name}-${idx}`}>
                          <td>{row.surface}</td>
                          <td>{row.name}</td>
                          <td className="is-num mono">{row.netQuantity ?? '—'}</td>
                          <td className="is-num mono">{row.packCount ? `${row.packCount} ${row.packUnit ?? ''}` : '—'}</td>
                          <td className="is-num mono">{row.amount ? formatCny(row.amount) : '待补价'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <div className="dt-render-placeholder">
                <Camera size={28} />
                <p>从左侧选择已存证快照，或点击上方按钮即时生成离线三维基准证据卡。</p>
              </div>
            )}
          </div>
        </div>
      </section>
    </dialog>
  );
}
