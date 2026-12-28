import { hasOpenOverlay } from './overlayGuard';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useAuroraEngine } from './useAuroraEngine';
import { readEdition, selectEdition, type Edition } from './edition-b/editionPreference';
import './editions.css';
import './raunoCraft.css';

const AuroraEditionA = lazy(() => import('./AuroraEditionA'));
const AuroraEditionB = lazy(() => import('./edition-b/AuroraEditionB'));
const AuroraEditionC = lazy(() => import('./AuroraEditionC'));

export default function AuroraWorkstationApp() {
  const [edition, setEdition] = useState(readEdition);
  const switchTo = (next: Edition) => { selectEdition(next); setEdition(next); };
  useEffect(() => {
    const guardFiles = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    };
    document.addEventListener('dragover', guardFiles, true);
    document.addEventListener('drop', guardFiles, true);
    const sync = () => setEdition(readEdition());
    window.addEventListener('popstate', sync);
    return () => {
      document.removeEventListener('dragover', guardFiles, true);
      document.removeEventListener('drop', guardFiles, true);
      window.removeEventListener('popstate', sync);
    };
  }, []);
  const engine = useAuroraEngine(edition !== 'c');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || hasOpenOverlay()) return;
      if (e.key === 'Escape' && engine.presentation) {
        e.preventDefault();
        engine.setPresentation(false);
        return;
      }
      const typing = (e.target as HTMLElement)?.closest('input, textarea, select');
      if (typing || (e.target as HTMLElement)?.isContentEditable) return;
      if (edition === 'b' && engine.presentation) return;
      if (!e.metaKey && !e.ctrlKey && !e.altKey && engine.saved) {
        if (e.key === '1') { engine.setRealm('studio'); engine.setTab('plan'); }
        if (e.key === '2') { engine.setRealm('studio'); engine.setTab('compare'); }
        if (e.key === '3') { engine.setRealm('studio'); engine.setTab('discover'); }
        if (e.key === '4') { engine.setRealm('studio'); engine.setTab('schedule'); }
        if (e.key === '5') { engine.setRealm('studio'); engine.setTab('tectonic'); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [edition, engine]);

  return (
    <div className="aurora-editions">
      <div className="aurora-editions-viewport">
        <Suspense fallback={<div style={{ height: '100dvh' }} />}>
          {edition === 'c' ? <AuroraEditionC engine={engine} />
            : edition === 'b' ? <AuroraEditionB engine={engine} onSwitch={() => switchTo('a')} />
            : <AuroraEditionA engine={engine} onSwitch={() => switchTo('b')} />}
        </Suspense>
      </div>
    </div>
  );
}
