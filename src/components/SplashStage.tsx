import { useEffect, useMemo, useRef, useState } from 'react';
import gsap from 'gsap';
import { AwakeningGlow } from './AwakeningGlow';
import { CharacterRig } from './CharacterRig';
import { ParticleField, type ParticleAnimState } from './ParticleField';
import { buildStartupTimeline, type StartupStageNumber } from '../engine/timelineFactory';
import type { BootstrapPayload, CharacterAnchors } from '../types/character';

interface SplashStageProps {
  bootstrap: BootstrapPayload;
  onEnterMain: () => void;
  onSkip: () => void;
}

const DEFAULT_ANCHORS: CharacterAnchors = {
  leftEye: { x: 0.436, y: 0.158 },
  rightEye: { x: 0.538, y: 0.141 },
  wingHalo: { x: 0.485, y: 0.425 },
};

const STAGE_LABELS: Record<StartupStageNumber, string> = {
  1: '初醒 · 01',
  2: '苏醒 · 02',
  3: '登场 · 03',
  4: '欢迎 · 04',
};

export function SplashStage({ bootstrap, onEnterMain, onSkip }: SplashStageProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const portraitBoxRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<gsap.core.Timeline | null>(null);

  const animStateRef = useRef<ParticleAnimState>({
    ambientOpacity: 0,
    gatherProgress: 0,
    silhouetteGlow: 0,
    eyeEnergy: 0,
    releaseProgress: 0,
  });

  const [stage, setStage] = useState<StartupStageNumber>(1);
  const [isReady, setIsReady] = useState(false);

  const {
    activeCharacter,
    activeCharacterQualifiedId,
    portraitUrl,
    welcomeMessage,
    allowSkip,
    hasPrivateConfig,
  } = bootstrap;
  const anchors = activeCharacter.anchors ?? DEFAULT_ANCHORS;

  const eyeCenter = useMemo(
    () => ({
      x: (anchors.leftEye.x + anchors.rightEye.x) * 0.5,
      y: (anchors.leftEye.y + anchors.rightEye.y) * 0.5,
    }),
    [anchors.leftEye.x, anchors.leftEye.y, anchors.rightEye.x, anchors.rightEye.y],
  );

  const quoteChars = useMemo(() => Array.from(`「${welcomeMessage}」`), [welcomeMessage]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    setStage(1);
    setIsReady(false);

    const ctx = gsap.context(() => {
      timelineRef.current = buildStartupTimeline(root, animStateRef.current, {
        onStageChange: (nextStage) => setStage(nextStage),
        onReady: () => setIsReady(true),
      });
    }, rootRef);

    return () => {
      timelineRef.current = null;
      ctx.revert();
    };
  }, [activeCharacterQualifiedId, activeCharacter.id, portraitUrl, welcomeMessage]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && allowSkip) {
        event.preventDefault();
        onSkip();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (isReady) {
          onEnterMain();
        } else if (timelineRef.current) {
          timelineRef.current.progress(1);
          setStage(4);
          setIsReady(true);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [allowSkip, isReady, onEnterMain, onSkip]);

  const handlePrimaryEnter = () => {
    if (!isReady && timelineRef.current) {
      timelineRef.current.progress(1);
      setStage(4);
      setIsReady(true);
      return;
    }
    onEnterMain();
  };

  return (
    <div
      ref={rootRef}
      className="splash-stage"
      data-aqua-view="splash"
      data-aqua-stage={stage}
      data-aqua-ready={String(isReady)}
    >
      <div className="backdrop-ambient" aria-hidden="true" />
      <div className="backdrop-halo" aria-hidden="true" />

      <ParticleField
        portraitUrl={portraitUrl}
        eyeCenter={eyeCenter}
        portraitBoxRef={portraitBoxRef}
        animStateRef={animStateRef}
      />

      <header className="splash-topbar">
        <div className="topbar-left">
          <div className="brand-pill">
            <span className="brand-dot" />
            <span>{bootstrap.appName}</span>
            <span className="brand-divider">·</span>
            <span className="brand-sub">{STAGE_LABELS[stage]}</span>
          </div>

          <div className="stage-dots" aria-hidden="true">
            {([1, 2, 3, 4] as StartupStageNumber[]).map((num) => (
              <span
                key={num}
                className={`stage-dot ${stage >= num ? 'is-active' : ''}`}
              />
            ))}
          </div>
        </div>

        {allowSkip && (
          <button
            type="button"
            className="skip-btn"
            data-testid="skip-splash-btn"
            onClick={onSkip}
          >
            <span>跳过启动</span>
            <kbd>ESC</kbd>
          </button>
        )}
      </header>

      <main className="splash-grid">
        <section className="portrait-stage" aria-label="角色立绘展示区">
          <div ref={portraitBoxRef} className="portrait-safe-frame">
            <AwakeningGlow anchors={anchors} />
            <CharacterRig
              character={activeCharacter}
              portraitUrl={portraitUrl}
              anchors={anchors}
              isIdle={stage === 4}
            />
          </div>
        </section>

        <section className="welcome-panel">
          <div className="welcome-accent-line" aria-hidden="true" />

          <div className="status-row">
            <span className="ai-badge">{activeCharacter.badge}</span>
            <span className="ready-pill">
              <span className="ready-dot" />
              <span>{activeCharacter.statusText}</span>
            </span>
          </div>

          <h1 className="character-title">{activeCharacter.displayName}</h1>
          <p className="character-role">{activeCharacter.roleTitle}</p>

          <div className="welcome-card">
            <p className="welcome-quote" aria-label={`「${welcomeMessage}」`}>
              {quoteChars.map((ch, idx) => (
                <span key={`${idx}-${ch}`} className="welcome-char">
                  {ch === ' ' ? '\u00A0' : ch}
                </span>
              ))}
            </p>
            <div className="welcome-meta">
              <span>{hasPrivateConfig ? '本地私人配置已载入' : '公开默认配置'}</span>
              <span>·</span>
              <span>{isReady ? '唤醒完成，等待进入' : '正在同步唤醒序列'}</span>
            </div>
          </div>

          <div className="splash-actions">
            <button
              type="button"
              className="primary-enter-btn"
              data-testid="enter-launcher-btn"
              onClick={handlePrimaryEnter}
            >
              <span>进入桌面</span>
              <kbd>ENTER</kbd>
            </button>
            <span className="action-hint">按 Enter 或点击按钮进入主界面</span>
          </div>
        </section>
      </main>
    </div>
  );
}
