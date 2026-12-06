import { useCallback, useEffect, useRef, useState } from 'react';
import { MainLauncher } from './components/MainLauncher';
import { SplashStage } from './components/SplashStage';
import {
  StageBackdropLayer,
  resolveStageBackdropKey,
  type StageBackdropKey,
} from './components/StageBackdropLayer';
import { usePointerParallax } from './components/StageEffects';
import { StageViewport } from './components/StageViewport';
import { applyCharacterTheme, loadBootstrap, switchCharacter } from './engine/configLoader';
import { preloadAllCharacterPortraits } from './engine/portraitPreloader';
import type { BootstrapPayload } from './types/character';

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 启动页作为覆盖层叠在主工作台之上：淡出时直接露出已就位的工作台，实现真正的交叉淡化
  const [introRun, setIntroRun] = useState(0);
  const [introActive, setIntroActive] = useState(true);
  const [revealed, setRevealed] = useState(false);

  // 减弱动效只跟随本地设置 ui.reducedMotion（很多 Windows 机器关闭了系统动画，不以此为准）
  const [reduceMotion, setReduceMotion] = useState(false);
  const [reportedBackdropKey, setReportedBackdropKey] = useState<StageBackdropKey | null>(null);

  const appRef = useRef<HTMLDivElement>(null);
  usePointerParallax(appRef, !reduceMotion);

  useEffect(() => {
    let mounted = true;
    loadBootstrap()
      .then((payload) => {
        if (!mounted) return;
        applyCharacterTheme(payload.activeCharacter.theme);
        void preloadAllCharacterPortraits(payload);
        setBootstrap(payload);
      })
      .catch((err: unknown) => {
        if (!mounted) return;
        setError(err instanceof Error ? err.message : 'Failed to initialize launcher');
      });

    window.aquaAPI
      ?.getLocalSettings()
      .then((res) => {
        if (mounted) setReduceMotion(res.settings?.ui?.reducedMotion === true);
      })
      .catch(() => {
        /* 读取失败时保持完整动效 */
      });

    return () => {
      mounted = false;
    };
  }, []);

  const applyBootstrap = useCallback((next: BootstrapPayload) => {
    applyCharacterTheme(next.activeCharacter.theme);
    void preloadAllCharacterPortraits(next);
    setReportedBackdropKey(resolveStageBackdropKey(next.activeCharacter.stageTheme));
    setBootstrap(next);
  }, []);

  const handleSelectCharacter = useCallback(
    (characterId: string) => {
      switchCharacter(characterId)
        .then(applyBootstrap)
        .catch((err: unknown) => {
          console.error('[aqua] Failed to switch character:', err);
        });
    },
    [applyBootstrap],
  );

  const handleReplaySplash = useCallback(() => {
    setReportedBackdropKey(bootstrap ? resolveStageBackdropKey(bootstrap.activeCharacter.stageTheme) : null);
    setRevealed(false);
    setIntroActive(true);
    setIntroRun((n) => n + 1);
  }, [bootstrap]);

  const handleReveal = useCallback(() => setRevealed(true), []);
  const handleFinish = useCallback(() => setIntroActive(false), []);

  const activeBackdropKey: StageBackdropKey = bootstrap
    ? (reportedBackdropKey ?? resolveStageBackdropKey(bootstrap.activeCharacter.stageTheme))
    : 'default';
  const themeClass =
    activeBackdropKey === 'moonlit-lake'
      ? ' aqua-theme--moonlit-lake'
      : activeBackdropKey === 'warm-reading'
        ? ' aqua-theme--warm-reading'
        : activeBackdropKey === 'twilight-gothic'
          ? ' aqua-theme--twilight-gothic'
          : activeBackdropKey === 'sea-salt-kitchen'
            ? ' aqua-theme--sea-salt-kitchen'
            : '';

  let content;
  if (error) {
    content = (
      <div className="state-screen">
        <h2>启动器初始化失败</h2>
        <p>{error}</p>
      </div>
    );
  } else if (!bootstrap) {
    content = (
      <div className="state-screen">
        <div className="state-dot" />
        <p>正在醒来…</p>
      </div>
    );
  } else {
    content = (
      <>
        <StageBackdropLayer backdropKey={activeBackdropKey} replaySeq={introRun} />
        {introActive && (
          <SplashStage
            key={`splash-${introRun}`}
            bootstrap={bootstrap}
            fadeIn={introRun > 0}
            onReveal={handleReveal}
            onFinish={handleFinish}
          />
        )}
        <MainLauncher
          bootstrap={bootstrap}
          revealed={revealed}
          onReplaySplash={handleReplaySplash}
          onSelectCharacter={handleSelectCharacter}
          onBootstrapChange={applyBootstrap}
          onBackdropKeyChange={setReportedBackdropKey}
        />
      </>
    );
  }

  return (
    <StageViewport>
      <div ref={appRef} className={`aqua-app${reduceMotion ? ' aqua-reduce' : ''}${themeClass}`}>
        {content}
      </div>
    </StageViewport>
  );
}

export default App;
