import React, { lazy, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/studioTheme.css';
import { readEdition } from './editions/edition-b/editionPreference';
import { readEditionABootBg } from './editions/editionATheme';
import { NOVA_PALETTES, resolveInitialPalette } from './nova/novaShared';

const AuroraStudy = lazy(() => import('./AuroraStudy'));
const LegacyWorkbenchApp = lazy(() => import('./LegacyAppEntry'));
const CyberDesktopApp = lazy(() => import('./desktop-cyber/CyberDesktopApp'));
const PrecisionV5App = lazy(() => import('./precision-v5/PrecisionV5App'));
const NovaApp = lazy(() => import('./nova/NovaApp'));
const StyleSamplesApp = lazy(() => import('./samples/StyleSamplesApp'));
const AuroraWorkstationApp = lazy(() => import('./editions/AuroraWorkstationApp'));
const TectonicWorkspace = lazy(() => import('./tectonic/TectonicWorkspace'));

function resolveRoute(hash: string): 'editions' | 'samples' | 'nova' | 'v5' | 'desktop' | 'poc' | 'tectonic' | 'workbench' {
  if (!hash || hash === '#' || hash === '#editions' || hash.startsWith('#editions/') || hash === '#workstation') return 'editions';
  if (hash === '#tectonic' || hash.startsWith('#tectonic/')) return 'tectonic';
  if (hash === '#samples' || hash.startsWith('#samples/')) return 'samples';
  if (hash === '#nova' || hash.startsWith('#nova/')) return 'nova';
  if (hash === '#v5' || hash.startsWith('#v5/') || hash === '#precision') return 'v5';
  if (hash === '#desktop' || hash.startsWith('#desktop/') || hash === '#cyber') return 'desktop';
  if (hash === '#poc' || hash.startsWith('#poc/')) return 'poc';
  return 'workbench';
}

function Root() {
  const [route, setRoute] = useState(() => resolveRoute(location.hash));
  useEffect(() => {
    const onHash = () => setRoute(resolveRoute(location.hash));
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  if (route === 'editions') {
    const edition = readEdition();
    const background = edition === 'a' || edition === 'b' ? readEditionABootBg() : '#EEEFF4';
    return (
      <Suspense fallback={<div style={{ height: '100dvh', background }} />}>
        <AuroraWorkstationApp />
      </Suspense>
    );
  }
  if (route === 'samples') {
    return (
      <Suspense fallback={<div style={{ height: '100dvh', background: '#EEEFF4' }} />}>
        <StyleSamplesApp />
      </Suspense>
    );
  }
  if (route === 'nova') {
    const initId = resolveInitialPalette();
    const bg = NOVA_PALETTES.find(p => p.id === initId)?.bg ?? '#f2f2ef';
    return (
      <Suspense fallback={<div style={{ height: '100dvh', background: bg }} />}>
        <NovaApp />
      </Suspense>
    );
  }
  if (route === 'v5') {
    return (
      <Suspense fallback={<div className="grid h-dvh place-items-center bg-[#0d1016] text-xs text-[#a9b3c2]">正在加载 MATERIA · 材研工作台…</div>}>
        <PrecisionV5App />
      </Suspense>
    );
  }
  if (route === 'desktop') {
    return (
      <Suspense fallback={<div className="grid h-dvh place-items-center bg-[#d9dfe7] font-mono text-xs text-[#141923]">INITIALIZING MATERIA CYBER-CAD DESKTOP…</div>}>
        <CyberDesktopApp />
      </Suspense>
    );
  }
  if (route === 'tectonic') {
    return (
      <Suspense fallback={<div className="grid h-dvh place-items-center text-xs text-muted-foreground">正在加载 TectonicLoop 建构排雷引擎…</div>}>
        <TectonicWorkspace standalone />
      </Suspense>
    );
  }
  if (route === 'poc') {
    return (
      <Suspense fallback={<div className="grid h-dvh place-items-center text-xs text-muted-foreground">正在加载试算视图…</div>}>
        <AuroraStudy />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<div className="grid h-dvh place-items-center text-xs text-muted-foreground">正在加载原工作室…</div>}>
      <LegacyWorkbenchApp />
    </Suspense>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
