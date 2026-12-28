import { useEffect, useState } from 'react';
import { ArrowRight, ImageOff, Play } from 'lucide-react';
import { Player } from '@remotion/player';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import './visualMotion.css';

export interface ReplayMaterial { name: string; imageUrl?: string; amount: string | null }
export interface DecisionReplayProps { before: ReplayMaterial; after: ReplayMaterial }
function useReducedMotion() {
  const [reduced, setReduced] = useState(() => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => { const query = window.matchMedia('(prefers-reduced-motion: reduce)'); const update = () => setReduced(query.matches); update(); query.addEventListener('change', update); return () => query.removeEventListener('change', update); }, []);
  return reduced;
}
function PreviewImage({ value }: { value: ReplayMaterial }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [value.imageUrl]);
  return <div className="vm-replay-image">{value.imageUrl && !failed ? <img src={value.imageUrl} alt={`${value.name}的材料样片`} onError={() => setFailed(true)} /> : <span><ImageOff size={28} strokeWidth={1.4} /><span>{value.imageUrl ? '图片暂不可用' : '未提供样片'}</span></span>}</div>;
}
function MaterialFrame({ value, label, active = false }: { value: ReplayMaterial; label: string; active?: boolean }) {
  return <div className={`vm-replay-material ${active ? 'is-active' : ''}`}><span className="vm-replay-phase">{label}</span><PreviewImage value={value} /><strong className="vm-replay-name">{value.name || '未选择材料'}</strong><span className="vm-replay-amount">{value.amount || '待计'}</span></div>;
}
function ComparisonFrames({ before, after }: DecisionReplayProps) {
  const frame = useCurrentFrame();
  const progress = interpolate(frame, [12, 66], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  return <AbsoluteFill className="vm-replay-composition"><div className="vm-replay-pair"><div style={{ opacity: 1 - progress * 0.22 }}><MaterialFrame value={before} label="调整前" /></div><div className="vm-replay-arrow" style={{ color: progress > 0.5 ? '#365cff' : '#677181' }}><ArrowRight size={26} strokeWidth={1.5} /></div><div style={{ transform: `translateY(${(1 - progress) * 8}px)` }}><MaterialFrame value={after} label="调整后" active={progress > 0.5} /></div></div><div className="vm-replay-progress"><span style={{ width: `${progress * 100}%` }} /></div></AbsoluteFill>;
}

export default function DecisionReplay({ before, after }: DecisionReplayProps) {
  const reduced = useReducedMotion();
  const key = [before.name, before.imageUrl, before.amount, after.name, after.imageUrl, after.amount].join('|');
  return <section className="vm-decision-replay" aria-label="选材草稿对比">
    <header><h3>草稿对比</h3><span>{reduced ? '并列预览' : <><Play size={12} />3 秒</>}</span></header>
    {reduced ? <div className="vm-replay-static"><MaterialFrame value={before} label="调整前" /><MaterialFrame value={after} label="调整后" active /></div> : <Player key={key} component={ComparisonFrames} inputProps={{ before, after }} durationInFrames={90} compositionWidth={640} compositionHeight={350} fps={30} controls autoPlay={false} loop={false} initialFrame={0} showVolumeControls={false} allowFullscreen={false} doubleClickToFullscreen={false} alwaysShowControls clickToPlay spaceKeyToPlayOrPause moveToBeginningWhenEnded={false} style={{ width: '100%', borderRadius: 10, overflow: 'hidden' }} errorFallback={() => <div className="vm-replay-static"><MaterialFrame value={before} label="调整前" /><MaterialFrame value={after} label="调整后" active /><span className="vm-replay-error">播放预览不可用，已显示静态对比</span></div>} />}
    <p className="vm-replay-caption">仅比较报价单价 · 不代表区域总价或节省额</p>
  </section>;
}
