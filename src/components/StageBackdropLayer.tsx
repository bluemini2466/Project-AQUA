import gsap from 'gsap';
import { memo, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { CharacterStageTheme } from '../types/character';

export type NamedBackdropKey =
  | 'purple-starlight'
  | 'moonlit-lake'
  | 'warm-reading'
  | 'twilight-gothic'
  | 'sea-salt-kitchen';
export type StageBackdropKey = 'default' | NamedBackdropKey;

export const BACKDROP_ORIGINS: Record<NamedBackdropKey, string> = {
  'purple-starlight': '0% 0%',
  'moonlit-lake': '50% 62%',
  'warm-reading': '100% 0%',
  'twilight-gothic': '100% 100%',
  'sea-salt-kitchen': '0% 100%',
};

const NAMED_BACKDROP_KEYS: readonly NamedBackdropKey[] = [
  'purple-starlight',
  'moonlit-lake',
  'warm-reading',
  'twilight-gothic',
  'sea-salt-kitchen',
];

export function resolveStageBackdropKey(stageTheme?: CharacterStageTheme): StageBackdropKey {
  if (stageTheme?.backdrop === 'moonlit-lake') return 'moonlit-lake';
  if (stageTheme?.backdrop === 'warm-reading') return 'warm-reading';
  if (stageTheme?.backdrop === 'twilight-gothic') return 'twilight-gothic';
  if (stageTheme?.backdrop === 'sea-salt-kitchen') return 'sea-salt-kitchen';
  if (stageTheme?.entrySweep === 'purple-starlight') return 'purple-starlight';
  return 'default';
}

const GEMINI_SWEEP_STAR_PATH =
  'M12 0 C12 8 16 12 24 12 C16 12 12 16 12 24 C12 16 8 12 0 12 C8 12 12 8 12 0 Z';

interface EntrySweepStarSeed {
  x: number;
  y: number;
  size: number;
  color: string;
  peakOpacity: number;
}

/** 沿左上 → 右下对角线波前顺序排列的 20 颗四角星（✦） */
const ENTRY_SWEEP_STARS: readonly EntrySweepStarSeed[] = [
  { x: 8, y: 9, size: 16, color: '#c084fc', peakOpacity: 0.82 },
  { x: 14, y: 12, size: 11, color: '#fde047', peakOpacity: 0.72 },
  { x: 10, y: 20, size: 14, color: '#e879f9', peakOpacity: 0.78 },
  { x: 21, y: 15, size: 19, color: '#a78bfa', peakOpacity: 0.86 },
  { x: 18, y: 27, size: 12, color: '#f472b6', peakOpacity: 0.74 },
  { x: 29, y: 20, size: 15, color: '#fde047', peakOpacity: 0.76 },
  { x: 24, y: 34, size: 20, color: '#c084fc', peakOpacity: 0.84 },
  { x: 37, y: 25, size: 11, color: '#e879f9', peakOpacity: 0.68 },
  { x: 32, y: 40, size: 14, color: '#a78bfa', peakOpacity: 0.72 },
  { x: 48, y: 24, size: 17, color: '#f472b6', peakOpacity: 0.78 },
  { x: 56, y: 31, size: 12, color: '#fde047', peakOpacity: 0.7 },
  { x: 45, y: 46, size: 15, color: '#c084fc', peakOpacity: 0.64 },
  { x: 64, y: 38, size: 21, color: '#e879f9', peakOpacity: 0.84 },
  { x: 58, y: 52, size: 13, color: '#a78bfa', peakOpacity: 0.7 },
  { x: 74, y: 44, size: 16, color: '#fde047', peakOpacity: 0.8 },
  { x: 68, y: 61, size: 18, color: '#c084fc', peakOpacity: 0.82 },
  { x: 81, y: 55, size: 12, color: '#f472b6', peakOpacity: 0.74 },
  { x: 76, y: 72, size: 20, color: '#e879f9', peakOpacity: 0.86 },
  { x: 87, y: 68, size: 14, color: '#fde047', peakOpacity: 0.76 },
  { x: 90, y: 82, size: 18, color: '#c084fc', peakOpacity: 0.84 },
];

export interface StageBackdropLayerProps {
  backdropKey: StageBackdropKey;
  replaySeq: number;
}

/**
 * 共享底层舞台背景层：置于片头层与主工作台层共同之下（z-index: 0, pointer-events: none）。
 * 三套专属背景幕布始终挂载在 DOM 中，通过统一的 GSAP clip-path 方向性接力实现零闪烁切屏。
 */
export const StageBackdropLayer = memo(function StageBackdropLayer({
  backdropKey,
  replaySeq,
}: StageBackdropLayerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const purpleRef = useRef<HTMLDivElement>(null);
  const lakeRef = useRef<HTMLDivElement>(null);
  const readingRef = useRef<HTMLDivElement>(null);
  const gothicRef = useRef<HTMLDivElement>(null);
  const kitchenRef = useRef<HTMLDivElement>(null);
  const beamRef = useRef<HTMLDivElement>(null);
  const starRefs = useRef<Array<SVGSVGElement | null>>([]);

  const activeTlRef = useRef<gsap.core.Timeline | null>(null);
  const starsTlRef = useRef<gsap.core.Timeline | null>(null);
  const currentVisibleKeyRef = useRef<StageBackdropKey>('default');
  const animatingKeyRef = useRef<StageBackdropKey | null>(null);
  const prevReplaySeqRef = useRef<number>(-1);

  const getCurtainEl = useCallback((key: NamedBackdropKey): HTMLDivElement | null => {
    if (key === 'purple-starlight') return purpleRef.current;
    if (key === 'moonlit-lake') return lakeRef.current;
    if (key === 'twilight-gothic') return gothicRef.current;
    if (key === 'sea-salt-kitchen') return kitchenRef.current;
    return readingRef.current;
  }, []);

  const hidePurpleOverlay = useCallback(() => {
    const beam = beamRef.current;
    const stars = starRefs.current.filter((el): el is SVGSVGElement => Boolean(el));
    if (beam) {
      gsap.set(beam, { opacity: 0, xPercent: -68, yPercent: -68, visibility: 'hidden' });
    }
    if (stars.length > 0) {
      gsap.set(stars, {
        opacity: 0,
        scale: 0.25,
        y: -4,
        rotation: -16,
        transformOrigin: '50% 50%',
        visibility: 'hidden',
      });
    }
  }, []);

  const killAllAnimations = useCallback(() => {
    activeTlRef.current?.kill();
    activeTlRef.current = null;
    animatingKeyRef.current = null;
    starsTlRef.current?.kill();
    starsTlRef.current = null;
    for (const k of NAMED_BACKDROP_KEYS) {
      const el = getCurtainEl(k);
      if (el) gsap.killTweensOf(el);
    }
    if (beamRef.current) gsap.killTweensOf(beamRef.current);
    const stars = starRefs.current.filter((el): el is SVGSVGElement => Boolean(el));
    if (stars.length > 0) gsap.killTweensOf(stars);
  }, [getCurtainEl]);

  useEffect(
    () => () => {
      killAllAnimations();
    },
    [killAllAnimations],
  );

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;

    const resetCurtain = (key: NamedBackdropKey) => {
      const el = getCurtainEl(key);
      if (!el) return;
      gsap.set(el, {
        visibility: 'hidden',
        zIndex: 0,
        clipPath: `circle(0% at ${BACKDROP_ORIGINS[key]})`,
      });
    };

    const settleActiveCurtain = (activeKey: StageBackdropKey) => {
      for (const k of NAMED_BACKDROP_KEYS) {
        if (k === activeKey) {
          const el = getCurtainEl(k);
          if (el) {
            gsap.set(el, {
              visibility: 'visible',
              zIndex: 2,
              clipPath: 'none',
            });
          }
        } else {
          resetCurtain(k);
        }
      }
    };

    const playPurpleOverlay = () => {
      const beam = beamRef.current;
      const stars = starRefs.current.filter((el): el is SVGSVGElement => Boolean(el));
      if (!beam) return;

      gsap.set(beam, { visibility: 'visible', opacity: 0, xPercent: -68, yPercent: -68 });
      if (stars.length > 0) {
        gsap.set(stars, { visibility: 'visible' });
      }

      const starsTl = gsap.timeline({ onComplete: hidePurpleOverlay });
      starsTlRef.current = starsTl;
      starsTl.to(
        beam,
        {
          xPercent: 68,
          yPercent: 68,
          duration: 0.9,
          ease: 'power2.out',
          force3D: true,
        },
        0,
      );
      starsTl.to(beam, { opacity: 1, duration: 0.2, ease: 'power2.out' }, 0);
      starsTl.to(beam, { opacity: 0, duration: 0.4, ease: 'power2.inOut' }, 0.5);

      if (stars.length > 0) {
        starsTl.to(
          stars,
          {
            opacity: (idx: number) => ENTRY_SWEEP_STARS[idx]?.peakOpacity ?? 0.75,
            scale: 1.06,
            y: 0,
            rotation: 0,
            duration: 0.3,
            stagger: { each: 0.032, from: 'start' },
            ease: 'back.out(1.7)',
            force3D: true,
          },
          0.04,
        );
        starsTl.to(
          stars,
          {
            opacity: 0,
            scale: 0.55,
            y: 6,
            duration: 0.45,
            stagger: { each: 0.032, from: 'start' },
            ease: 'power2.out',
            force3D: true,
          },
          0.36,
        );
      }
    };

    const isReplayOrInitial = replaySeq !== prevReplaySeqRef.current;
    const prevKey = currentVisibleKeyRef.current;

    if (!isReplayOrInitial && backdropKey === prevKey) {
      if (activeTlRef.current?.isActive() && animatingKeyRef.current === backdropKey) {
        return undefined;
      }
      settleActiveCurtain(backdropKey);
      return undefined;
    }

    prevReplaySeqRef.current = replaySeq;
    killAllAnimations();
    hidePurpleOverlay();

    const reduced = Boolean(root.closest('.aqua-reduce'));
    if (reduced) {
      settleActiveCurtain(backdropKey);
      currentVisibleKeyRef.current = backdropKey;
      return undefined;
    }

    // 1. 首次启动或点击「重播片头」：同步从对应方向原点播放专属背景扫开动画
    if (isReplayOrInitial) {
      for (const k of NAMED_BACKDROP_KEYS) {
        resetCurtain(k);
      }
      currentVisibleKeyRef.current = backdropKey;
      if (backdropKey === 'default') {
        return undefined;
      }

      const targetEl = getCurtainEl(backdropKey);
      if (targetEl) {
        const origin = BACKDROP_ORIGINS[backdropKey];
        gsap.set(targetEl, {
          visibility: 'visible',
          zIndex: 2,
          clipPath: `circle(0% at ${origin})`,
        });
        animatingKeyRef.current = backdropKey;
        const tl = gsap.timeline({
          onComplete: () => {
            gsap.set(targetEl, { clipPath: 'none' });
            activeTlRef.current = null;
            animatingKeyRef.current = null;
          },
        });
        activeTlRef.current = tl;
        tl.to(
          targetEl,
          {
            clipPath: `circle(160% at ${origin})`,
            duration: 0.85,
            ease: 'power2.out',
          },
          0,
        );
      }
      if (backdropKey === 'purple-starlight') {
        playPurpleOverlay();
      }
      return undefined;
    }

    // 2. 默认背景 -> B（专属背景）
    if (prevKey === 'default' && backdropKey !== 'default') {
      for (const k of NAMED_BACKDROP_KEYS) {
        if (k !== backdropKey) resetCurtain(k);
      }
      const targetEl = getCurtainEl(backdropKey);
      currentVisibleKeyRef.current = backdropKey;
      if (targetEl) {
        const origin = BACKDROP_ORIGINS[backdropKey];
        gsap.set(targetEl, {
          visibility: 'visible',
          zIndex: 2,
          clipPath: `circle(0% at ${origin})`,
        });
        animatingKeyRef.current = backdropKey;
        const tl = gsap.timeline({
          onComplete: () => {
            gsap.set(targetEl, { clipPath: 'none' });
            activeTlRef.current = null;
            animatingKeyRef.current = null;
          },
        });
        activeTlRef.current = tl;
        tl.to(
          targetEl,
          {
            clipPath: `circle(160% at ${origin})`,
            duration: 0.85,
            ease: 'power2.out',
          },
          0,
        );
      }
      if (backdropKey === 'purple-starlight') {
        playPurpleOverlay();
      }
      return undefined;
    }

    // 3. A（专属背景）-> 默认背景：A 平滑收缩回自身原点，露出底层暖奶油棋盘格
    if (prevKey !== 'default' && backdropKey === 'default') {
      for (const k of NAMED_BACKDROP_KEYS) {
        if (k !== prevKey) resetCurtain(k);
      }
      const prevEl = getCurtainEl(prevKey);
      currentVisibleKeyRef.current = 'default';
      if (prevEl) {
        const origin = BACKDROP_ORIGINS[prevKey];
        gsap.set(prevEl, {
          visibility: 'visible',
          zIndex: 2,
          clipPath: `circle(160% at ${origin})`,
        });
        animatingKeyRef.current = 'default';
        const tl = gsap.timeline({
          onComplete: () => {
            resetCurtain(prevKey);
            activeTlRef.current = null;
            animatingKeyRef.current = null;
          },
        });
        activeTlRef.current = tl;
        tl.to(
          prevEl,
          {
            clipPath: `circle(0% at ${origin})`,
            duration: 0.75,
            ease: 'power2.inOut',
          },
          0,
        );
      }
      return undefined;
    }

    // 4. A（专属背景）-> B（另一专属背景）：A 保持整屏置于底层 z=1，B 置于上层 z=2 从 0% 扫开至 160% 后置为 none，完成后复位 A
    if (prevKey !== 'default' && backdropKey !== 'default' && prevKey !== backdropKey) {
      for (const k of NAMED_BACKDROP_KEYS) {
        if (k !== prevKey && k !== backdropKey) resetCurtain(k);
      }
      const prevEl = getCurtainEl(prevKey);
      const nextEl = getCurtainEl(backdropKey);
      currentVisibleKeyRef.current = backdropKey;

      if (prevEl) {
        gsap.set(prevEl, {
          visibility: 'visible',
          zIndex: 1,
          clipPath: 'none',
        });
      }
      if (nextEl) {
        const nextOrigin = BACKDROP_ORIGINS[backdropKey];
        gsap.set(nextEl, {
          visibility: 'visible',
          zIndex: 2,
          clipPath: `circle(0% at ${nextOrigin})`,
        });
        animatingKeyRef.current = backdropKey;
        const tl = gsap.timeline({
          onComplete: () => {
            gsap.set(nextEl, { clipPath: 'none' });
            resetCurtain(prevKey);
            activeTlRef.current = null;
            animatingKeyRef.current = null;
          },
        });
        activeTlRef.current = tl;
        tl.to(
          nextEl,
          {
            clipPath: `circle(160% at ${nextOrigin})`,
            duration: 0.85,
            ease: 'power2.out',
          },
          0,
        );
      }
      if (backdropKey === 'purple-starlight') {
        playPurpleOverlay();
      }
    }

    return undefined;
  }, [backdropKey, getCurtainEl, hidePurpleOverlay, killAllAnimations, replaySeq]);

  return (
    <div ref={rootRef} className="stage-backdrop" aria-hidden="true">
      <div className="stage-backdrop__base" />
      <div ref={purpleRef} className="stage-backdrop__curtain entry-sweep__curtain" />
      <div ref={lakeRef} className="stage-backdrop__curtain stage-backdrop-lake">
        <div className="stage-backdrop-lake__shimmer" />
        <div className="stage-backdrop-lake__reflection" />
      </div>
      <div ref={readingRef} className="stage-backdrop__curtain stage-backdrop-reading">
        <div className="stage-backdrop-reading__sunbeam" />
        <div className="stage-backdrop-reading__parchment" />
        <div className="stage-backdrop-reading__footglow" />
      </div>
      <div ref={gothicRef} className="stage-backdrop__curtain stage-backdrop-gothic">
        <div className="stage-backdrop-gothic__lattice" />
        <div className="stage-backdrop-gothic__glow" />
      </div>
      <div ref={kitchenRef} className="stage-backdrop__curtain stage-backdrop-kitchen">
        <div className="stage-backdrop-kitchen__gingham" />
        <div className="stage-backdrop-kitchen__glow" />
      </div>
      <div ref={beamRef} className="entry-sweep__beam" />
      <div className="entry-sweep__stars">
        {ENTRY_SWEEP_STARS.map((seed, idx) => (
          <svg
            key={idx}
            ref={(el) => {
              starRefs.current[idx] = el;
            }}
            viewBox="0 0 24 24"
            className="entry-sweep__star"
            style={{
              left: `${seed.x}%`,
              top: `${seed.y}%`,
              width: `${seed.size}px`,
              height: `${seed.size}px`,
              marginLeft: `${-seed.size / 2}px`,
              marginTop: `${-seed.size / 2}px`,
              color: seed.color,
            }}
          >
            <path d={GEMINI_SWEEP_STAR_PATH} fill="currentColor" />
          </svg>
        ))}
      </div>
    </div>
  );
});
