import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { BootstrapPayload } from '../types/character';
import { PortraitFrame } from './PortraitFrame';
import { PixelPlatform } from './PixelUI';
import { Atmosphere, Film } from './StageEffects';

interface SplashStageProps {
  bootstrap: BootstrapPayload;
  /** 重播时先用 0.38s 柔和铺白，再开始片头；首次启动直接是白屏 */
  fadeIn: boolean;
  /** 开始交叉淡出的瞬间：主工作台随之对焦浮现 */
  onReveal: () => void;
  /** 淡出完成，可卸载启动页 */
  onFinish: () => void;
}

/** 片头节奏（ms）：0.8s 对焦入场 → 1s 停留 → 0.7s 失焦交叉淡出 */
const INTRO_IN = 800;
const INTRO_HOLD = 1000;
const INTRO_OUT = 700;
const SKIP_OUT = 480;

const GENTLE_GREETING = '又见面了。';

export function SplashStage({ bootstrap, fadeIn, onReveal, onFinish }: SplashStageProps) {
  const {
    activeCharacter,
    activeCharacterQualifiedId,
    renderMode,
    portraitUrl,
    portraitEnterUrl,
    enterVideoUrl,
    leaveVideoUrl,
    pixelHybridBlinkUrl,
    welcomeMessage,
    allowSkip,
  } = bootstrap;

  const [shown, setShown] = useState(false);
  const [covered, setCovered] = useState(!fadeIn);
  const [exiting, setExiting] = useState(false);
  const [exitMs, setExitMs] = useState(INTRO_OUT);

  const timers = useRef<number[]>([]);
  const exitingRef = useRef(false);
  const callbacks = useRef({ onReveal, onFinish });
  callbacks.current = { onReveal, onFinish };

  const greeting = useMemo(() => {
    const trimmed = welcomeMessage?.trim() ?? '';
    return !trimmed || trimmed === 'System initialized. Ready.' ? GENTLE_GREETING : trimmed;
  }, [welcomeMessage]);

  const clearTimers = () => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  };

  const beginExit = useCallback((ms: number) => {
    if (exitingRef.current) return;
    exitingRef.current = true;
    clearTimers();
    setExitMs(ms);
    setExiting(true);
    callbacks.current.onReveal();
    timers.current.push(window.setTimeout(() => callbacks.current.onFinish(), ms));
  }, []);

  useEffect(() => {
    exitingRef.current = false;
    timers.current.push(
      window.setTimeout(() => {
        setCovered(true);
        setShown(true);
      }, 30),
      window.setTimeout(() => beginExit(INTRO_OUT), INTRO_IN + INTRO_HOLD),
    );
    return clearTimers;
  }, [beginExit]);

  // 点击任意位置 / ESC（以及回车、空格）：从当前状态平滑淡出
  const skip = useCallback(() => {
    if (allowSkip) beginExit(SKIP_OUT);
  }, [allowSkip, beginExit]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        skip();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [skip]);

  const className = [
    'splash',
    shown ? 'is-shown' : '',
    covered ? '' : 'is-uncovered',
    exiting ? 'is-exiting' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={className}
      style={{ '--exit': `${exitMs}ms` } as CSSProperties}
      data-aqua-view="splash"
      onClick={skip}
      role="presentation"
    >
      <div className="splash__atmo">
        <Atmosphere stageTheme={activeCharacter.stageTheme} />
      </div>
      <Film />

      <main className="splash__poster">
        <PortraitFrame
          src={portraitUrl}
          enterSrc={portraitEnterUrl ?? null}
          enterVideoSrc={enterVideoUrl ?? null}
          leaveVideoSrc={leaveVideoUrl ?? null}
          renderMode={renderMode === 'live2d' ? 'static' : renderMode}
          live2dModelSrc={null}
          cubismCoreSrc={null}
          pixelHybrid={activeCharacter.pixelHybrid}
          blinkLayerSrc={pixelHybridBlinkUrl ?? null}
          contactShadow={Boolean(activeCharacter.stageTheme?.contactShadow)}
          playEnterOnMount
          alt={activeCharacter.displayName}
          layerKey={activeCharacterQualifiedId}
        >
          <PixelPlatform />
        </PortraitFrame>

        <h1 className="splash__name" aria-label={activeCharacter.name}>
          {[...activeCharacter.name].map((ch, i) => (
            <span key={i} aria-hidden="true" className="letter" style={{ animationDelay: `${160 + i * 70}ms` }}>
              {ch}
            </span>
          ))}
        </h1>
        <p className="splash__greeting soft-in" style={{ animationDelay: '460ms' }}>
          {greeting}
        </p>
      </main>
    </div>
  );
}
