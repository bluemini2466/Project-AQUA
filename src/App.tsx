import { useEffect, useState } from 'react';
import { MainLauncher } from './components/MainLauncher';
import { SplashStage } from './components/SplashStage';
import { StageViewport } from './components/StageViewport';
import { applyCharacterTheme, loadBootstrap, switchCharacter } from './engine/configLoader';
import type { BootstrapPayload } from './types/character';

type LauncherView = 'splash' | 'main';

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
  const [view, setView] = useState<LauncherView>('splash');
  const [replayCount, setReplayCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    loadBootstrap()
      .then((payload) => {
        if (!mounted) return;
        applyCharacterTheme(payload.activeCharacter.theme);
        setBootstrap(payload);
      })
      .catch((err: unknown) => {
        if (!mounted) return;
        setError(err instanceof Error ? err.message : 'Failed to initialize launcher');
      });

    return () => {
      mounted = false;
    };
  }, []);

  const handleSelectCharacter = async (characterId: string) => {
    const next = await switchCharacter(characterId);
    applyCharacterTheme(next.activeCharacter.theme);
    setBootstrap(next);
  };

  const handleReplaySplash = () => {
    setReplayCount((c) => c + 1);
    setView('splash');
  };

  if (error) {
    return (
      <StageViewport>
        <div className="state-screen">
          <h2>启动器初始化失败</h2>
          <p>{error}</p>
        </div>
      </StageViewport>
    );
  }

  if (!bootstrap) {
    return (
      <StageViewport>
        <div className="state-screen">
          <div className="ready-dot" />
          <p>正在初始化 Project AQUA...</p>
        </div>
      </StageViewport>
    );
  }

  return (
    <StageViewport>
      {view === 'splash' ? (
        <SplashStage
          key={`splash-${replayCount}-${bootstrap.activeCharacterQualifiedId}`}
          bootstrap={bootstrap}
          onEnterMain={() => setView('main')}
          onSkip={() => setView('main')}
        />
      ) : (
        <MainLauncher
          bootstrap={bootstrap}
          onReplaySplash={handleReplaySplash}
          onSelectCharacter={(id) => void handleSelectCharacter(id)}
        />
      )}
    </StageViewport>
  );
}

export default App;
