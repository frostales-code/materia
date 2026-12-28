import { useCallback, useEffect, useState } from 'react';
import SampleA_SwissEditorial from './SampleA_SwissEditorial';
import SampleB_IsometricPoche from './SampleB_IsometricPoche';
import SampleC_ChamferCyber from './SampleC_ChamferCyber';
import SampleD_FluidThread from './SampleD_FluidThread';
import type { SampleStyleId } from './sampleData';
import './samples.css';

const STYLES: { id: SampleStyleId; num: string; label: string; sub: string; dot: string }[] = [
  { id: 'a', num: '1', label: 'Sample A · 瑞士克莱因蓝网格', sub: '#0E2DF2 / #16171B / #EEEFF4', dot: '#0E2DF2' },
  { id: 'b', num: '2', label: 'Sample B · 轴测信号剖切', sub: '#1B7D50 / #F04608 / #EFEFEF', dot: '#1B7D50' },
  { id: 'c', num: '3', label: 'Sample C · 斜切矢量演算场', sub: '#00DDA8 / #0C6CF0 / #EFF0F2', dot: '#00DDA8' },
  { id: 'd', num: '4', label: 'Sample D · 流体连线动态台', sub: '#E9FA46 / #3C3D3B / #E7E8E4', dot: '#E9FA46' },
];

function resolveInitialStyle(): SampleStyleId {
  const param = new URLSearchParams(window.location.search).get('style')?.toLowerCase();
  if (param === 'a' || param === 'b' || param === 'c' || param === 'd') return param;
  return 'a';
}

export default function StyleSamplesApp() {
  const [styleId, setStyleId] = useState<SampleStyleId>(resolveInitialStyle);

  const selectStyle = useCallback((id: SampleStyleId) => {
    setStyleId(id);
    const url = new URL(window.location.href);
    url.searchParams.set('style', id);
    window.history.replaceState(null, '', url.toString());
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const hit = STYLES.find((s) => s.num === e.key);
      if (hit) selectStyle(hit.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectStyle]);

  const currentMeta = STYLES.find((s) => s.id === styleId) ?? STYLES[0];

  return (
    <div className="aurora-samples-root">
      <div className="aurora-samples-viewport">
        {styleId === 'a' && <SampleA_SwissEditorial />}
        {styleId === 'b' && <SampleB_IsometricPoche />}
        {styleId === 'c' && <SampleC_ChamferCyber />}
        {styleId === 'd' && <SampleD_FluidThread />}
      </div>

      <nav className="sample-switcher-bar" aria-label="风格样板切换">
        <div className="sample-switcher-tabs">
          <span className="mono" style={{ fontSize: 10, color: '#6E7685', marginRight: 6 }}>
            ACTUAL BUILD SAMPLES · 快捷键 1-4
          </span>
          {STYLES.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`sample-sw-btn ${styleId === s.id ? 'is-active' : ''}`}
              onClick={() => selectStyle(s.id)}
            >
              <span className="sample-sw-dot" style={{ background: s.dot }} />
              <span>{s.label}</span>
            </button>
          ))}
        </div>

        <div className="sample-switcher-meta">
          <span className="mono" style={{ fontSize: 10 }}>{currentMeta.sub}</span>
          <a href="#nova" className="sample-sw-link" style={{ textDecoration: 'none' }}>
            #nova 原工作台
          </a>
        </div>
      </nav>
    </div>
  );
}
