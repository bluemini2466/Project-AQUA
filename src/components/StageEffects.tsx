import gsap from 'gsap';
import { useCallback, useEffect, useId, useRef, type RefObject } from 'react';
import type { CharacterStageTheme } from '../types/character';

/**
 * v0.3「水面」舞台的公共视觉层。颜色全部派生自 CSS 变量 --aqua-accent
 * 与 --stage-glow-primary / --stage-glow-secondary，切换角色时由 GSAP 平滑过渡。
 */

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface AtmoAnimState {
  r1: number;
  g1: number;
  b1: number;
  a1: number;
  r2: number;
  g2: number;
  b2: number;
  a2: number;
  gridOpacity: number;
}

// v0.4 暖光像素：默认舞台光由冷青改为午后暖杏色（角色可用 stageTheme.glowPrimary/glowSecondary 覆盖）
const DEFAULT_GLOW_PRIMARY: RgbaColor = { r: 255, g: 196, b: 140, a: 0.22 };
const DEFAULT_GLOW_SECONDARY: RgbaColor = { r: 255, g: 226, b: 180, a: 0.2 };
const TRANSPARENT_GLOW: RgbaColor = { r: 0, g: 0, b: 0, a: 0 };
const LEAVING_GLOW_PRIMARY: RgbaColor = { r: 147, g: 197, b: 253, a: 0.22 };
const LEAVING_GLOW_SECONDARY: RgbaColor = { r: 165, g: 180, b: 252, a: 0.14 };

function parseRgbaColor(input: string | undefined, fallback: RgbaColor): RgbaColor {
  if (!input) return fallback;
  const trimmed = input.trim();
  if (trimmed.toLowerCase() === 'transparent') {
    return TRANSPARENT_GLOW;
  }
  const rgbMatch = trimmed.match(
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([\d.]+))?\s*\)$/i,
  );
  if (rgbMatch) {
    return {
      r: Math.min(255, Math.max(0, Number(rgbMatch[1]))),
      g: Math.min(255, Math.max(0, Number(rgbMatch[2]))),
      b: Math.min(255, Math.max(0, Number(rgbMatch[3]))),
      a: rgbMatch[4] !== undefined ? Math.min(1, Math.max(0, Number(rgbMatch[4]))) : 1,
    };
  }
  const hexMatch = trimmed.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: 1,
      };
    }
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: 1,
    };
  }
  return fallback;
}

/** 主光晕呼吸 + 两团液态光缓慢漂移（支持随角色主题平滑变色与像素方格微纹） */
export function Atmosphere({
  stageTheme,
  leavingMood = false,
}: {
  stageTheme?: CharacterStageTheme;
  leavingMood?: boolean;
}) {
  const atmoRef = useRef<HTMLDivElement>(null);
  const hasInitializedRef = useRef(false);
  const stateRef = useRef<AtmoAnimState>({
    r1: DEFAULT_GLOW_PRIMARY.r,
    g1: DEFAULT_GLOW_PRIMARY.g,
    b1: DEFAULT_GLOW_PRIMARY.b,
    a1: DEFAULT_GLOW_PRIMARY.a,
    r2: DEFAULT_GLOW_SECONDARY.r,
    g2: DEFAULT_GLOW_SECONDARY.g,
    b2: DEFAULT_GLOW_SECONDARY.b,
    a2: DEFAULT_GLOW_SECONDARY.a,
    gridOpacity: 0,
  });

  useEffect(() => {
    const el = atmoRef.current;
    if (!el) return undefined;

    const clearCenter = Boolean(stageTheme?.auroraCorners);
    const primary = leavingMood
      ? LEAVING_GLOW_PRIMARY
      : parseRgbaColor(stageTheme?.glowPrimary, clearCenter ? TRANSPARENT_GLOW : DEFAULT_GLOW_PRIMARY);
    const secondary = leavingMood
      ? LEAVING_GLOW_SECONDARY
      : parseRgbaColor(stageTheme?.glowSecondary, clearCenter ? TRANSPARENT_GLOW : DEFAULT_GLOW_SECONDARY);
    const gridOpacity = stageTheme?.pattern === 'pixel-grid' ? 0.045 : 0;

    const target: AtmoAnimState = {
      r1: primary.r,
      g1: primary.g,
      b1: primary.b,
      a1: primary.a,
      r2: secondary.r,
      g2: secondary.g,
      b2: secondary.b,
      a2: secondary.a,
      gridOpacity,
    };

    const applyVars = () => {
      const s = stateRef.current;
      el.style.setProperty(
        '--stage-glow-primary',
        `rgba(${Math.round(s.r1)}, ${Math.round(s.g1)}, ${Math.round(s.b1)}, ${s.a1.toFixed(3)})`,
      );
      el.style.setProperty(
        '--stage-glow-secondary',
        `rgba(${Math.round(s.r2)}, ${Math.round(s.g2)}, ${Math.round(s.b2)}, ${s.a2.toFixed(3)})`,
      );
      el.style.setProperty('--stage-pixel-grid-opacity', s.gridOpacity.toFixed(4));
    };

    const state = stateRef.current;
    gsap.killTweensOf(state);

    if (!hasInitializedRef.current) {
      hasInitializedRef.current = true;
      Object.assign(state, target);
      applyVars();
      return () => {
        gsap.killTweensOf(state);
      };
    }

    const reduced = Boolean(el.closest('.aqua-reduce'));
    gsap.to(state, {
      ...target,
      duration: reduced ? 0.15 : leavingMood ? 0.45 : 0.75,
      ease: 'power2.out',
      onUpdate: applyVars,
    });

    return () => {
      gsap.killTweensOf(state);
    };
  }, [
    stageTheme?.glowPrimary,
    stageTheme?.glowSecondary,
    stageTheme?.pattern,
    stageTheme?.auroraCorners,
    leavingMood,
  ]);

  return (
    <div ref={atmoRef} className="atmo" aria-hidden="true">
      <div className="atmo__halo" />
      <div className="atmo__drift-a" />
      <div className="atmo__drift-b" />
      <div className="atmo__pixel-grid" />
    </div>
  );
}

type StarDepthLayer = 'far' | 'near';

interface GeminiStarSeed {
  x: number;
  y: number;
  size: number;
  color: string;
  baseOpacity: number;
  driftY: number;
  twinkleDur: number;
  layer: StarDepthLayer;
  orderIndex: number;
}

const GEMINI_STAR_PATH =
  'M12 0 C12 8 16 12 24 12 C16 12 12 16 12 24 C12 16 8 12 0 12 C8 12 12 8 12 0 Z';

/**
 * 避开中央立绘区域、按左上 → 右下顺序排列的 26 颗双层视差 Gemini 四角星：
 * - far 层（13 颗）：8~11px，淡银紫，低透明度（0.28~0.42）
 * - near 层（13 颗）：14~20px，薰衣草紫 / 樱花粉 / 微光金（0.45~0.72）
 */
const GEMINI_STARFIELD_SEEDS: readonly GeminiStarSeed[] = (
  [
    { x: 9, y: 8, size: 16, color: '#a78bfa', baseOpacity: 0.66, driftY: 6, twinkleDur: 2.2, layer: 'near' },
    { x: 5, y: 14, size: 9, color: '#cbd5e1', baseOpacity: 0.34, driftY: 3, twinkleDur: 2.8, layer: 'far' },
    { x: 18, y: 7, size: 8, color: '#ddd6fe', baseOpacity: 0.32, driftY: 3, twinkleDur: 3.1, layer: 'far' },
    { x: 14, y: 22, size: 19, color: '#fcd34d', baseOpacity: 0.62, driftY: 7, twinkleDur: 2.0, layer: 'near' },
    { x: 28, y: 10, size: 14, color: '#f9a8d4', baseOpacity: 0.56, driftY: 5, twinkleDur: 2.4, layer: 'near' },
    { x: 24, y: 16, size: 10, color: '#c4b5fd', baseOpacity: 0.38, driftY: 4, twinkleDur: 2.6, layer: 'far' },
    { x: 10, y: 34, size: 9, color: '#e2d9f3', baseOpacity: 0.3, driftY: 3, twinkleDur: 3.3, layer: 'far' },
    { x: 31, y: 18, size: 11, color: '#c4b5fd', baseOpacity: 0.36, driftY: 4, twinkleDur: 2.9, layer: 'far' },
    { x: 22, y: 31, size: 17, color: '#c084fc', baseOpacity: 0.52, driftY: 6, twinkleDur: 2.7, layer: 'near' },
    { x: 46, y: 9, size: 8, color: '#cbd5e1', baseOpacity: 0.31, driftY: 3, twinkleDur: 3.2, layer: 'far' },
    { x: 13, y: 46, size: 14, color: '#fbbf24', baseOpacity: 0.58, driftY: 5, twinkleDur: 2.1, layer: 'near' },
    { x: 16, y: 52, size: 10, color: '#ddd6fe', baseOpacity: 0.35, driftY: 4, twinkleDur: 2.7, layer: 'far' },
    { x: 55, y: 14, size: 15, color: '#f472b6', baseOpacity: 0.5, driftY: 6, twinkleDur: 2.5, layer: 'near' },
    { x: 62, y: 11, size: 9, color: '#c4b5fd', baseOpacity: 0.37, driftY: 3, twinkleDur: 3.0, layer: 'far' },
    { x: 8, y: 72, size: 11, color: '#cbd5e1', baseOpacity: 0.33, driftY: 4, twinkleDur: 3.4, layer: 'far' },
    { x: 26, y: 60, size: 18, color: '#a78bfa', baseOpacity: 0.48, driftY: 7, twinkleDur: 2.8, layer: 'near' },
    { x: 70, y: 20, size: 16, color: '#fcd34d', baseOpacity: 0.64, driftY: 6, twinkleDur: 2.2, layer: 'near' },
    { x: 76, y: 15, size: 8, color: '#ddd6fe', baseOpacity: 0.4, driftY: 3, twinkleDur: 2.5, layer: 'far' },
    { x: 19, y: 78, size: 14, color: '#f9a8d4', baseOpacity: 0.52, driftY: 5, twinkleDur: 2.6, layer: 'near' },
    { x: 86, y: 20, size: 20, color: '#c084fc', baseOpacity: 0.6, driftY: 8, twinkleDur: 2.4, layer: 'near' },
    { x: 74, y: 38, size: 10, color: '#e2d9f3', baseOpacity: 0.34, driftY: 4, twinkleDur: 2.9, layer: 'far' },
    { x: 82, y: 44, size: 15, color: '#f472b6', baseOpacity: 0.58, driftY: 6, twinkleDur: 2.3, layer: 'near' },
    { x: 71, y: 72, size: 19, color: '#fbbf24', baseOpacity: 0.54, driftY: 7, twinkleDur: 2.9, layer: 'near' },
    { x: 88, y: 56, size: 9, color: '#c4b5fd', baseOpacity: 0.38, driftY: 3, twinkleDur: 3.1, layer: 'far' },
    { x: 78, y: 84, size: 11, color: '#ddd6fe', baseOpacity: 0.42, driftY: 4, twinkleDur: 2.8, layer: 'far' },
    { x: 91, y: 76, size: 17, color: '#a78bfa', baseOpacity: 0.68, driftY: 6, twinkleDur: 2.5, layer: 'near' },
  ] as const
).map((seed, orderIndex) => ({ ...seed, orderIndex }));

const FAR_STAR_SEEDS = GEMINI_STARFIELD_SEEDS.filter((s) => s.layer === 'far');
const NEAR_STAR_SEEDS = GEMINI_STARFIELD_SEEDS.filter((s) => s.layer === 'near');

/**
 * 舞台专属边角极光幕布与双层视差四角星星河（由 stageTheme 通用协议驱动）。
 */
export function StageBackdropReveal({
  stageTheme,
  revealed = true,
  leavingMood = false,
}: {
  stageTheme?: CharacterStageTheme;
  revealed?: boolean;
  leavingMood?: boolean;
}) {
  const curtainRef = useRef<HTMLDivElement>(null);
  const farLayerRef = useRef<HTMLDivElement>(null);
  const nearLayerRef = useRef<HTMLDivElement>(null);
  const starRefs = useRef<Array<SVGSVGElement | null>>([]);
  const revealTlRef = useRef<gsap.core.Timeline | null>(null);
  const idleTweensRef = useRef<gsap.core.Tween[]>([]);
  const wasActiveRef = useRef(false);
  const leavingMoodRef = useRef(leavingMood);
  leavingMoodRef.current = leavingMood;

  const wantCurtain =
    revealed && (stageTheme?.auroraCorners === true || stageTheme?.revealOrigin === 'top-left');
  const wantStars = revealed && stageTheme?.starfield === 'gemini-4point';
  const isActive = wantCurtain || wantStars;

  const killAllAnimations = useCallback(() => {
    if (revealTlRef.current) {
      revealTlRef.current.kill();
      revealTlRef.current = null;
    }
    idleTweensRef.current.forEach((tw) => tw.kill());
    idleTweensRef.current = [];
    if (curtainRef.current) gsap.killTweensOf(curtainRef.current);
    const stars = starRefs.current.filter((el): el is SVGSVGElement => Boolean(el));
    if (stars.length > 0) gsap.killTweensOf(stars);
  }, []);

  useEffect(() => killAllAnimations, [killAllAnimations]);

  useEffect(() => {
    const curtain = curtainRef.current;
    const stars = starRefs.current.filter((el): el is SVGSVGElement => Boolean(el));
    if (!curtain) return undefined;

    const reduced = Boolean(curtain.closest('.aqua-reduce'));

    if (isActive && !wasActiveRef.current) {
      wasActiveRef.current = true;
      killAllAnimations();

      const tl = gsap.timeline();
      revealTlRef.current = tl;

      if (wantCurtain) {
        gsap.set(curtain, {
          clipPath: 'circle(0% at 0% 0%)',
          opacity: leavingMoodRef.current ? 0.55 : 1,
          visibility: 'visible',
        });
        tl.to(
          curtain,
          {
            clipPath: 'circle(150% at 0% 0%)',
            duration: reduced ? 0.2 : 0.85,
            ease: 'power2.out',
          },
          0,
        );
      } else {
        gsap.set(curtain, {
          clipPath: 'circle(0% at 0% 0%)',
          opacity: 0,
          visibility: 'hidden',
        });
      }

      if (wantStars && stars.length > 0) {
        gsap.set(stars, {
          opacity: 0,
          scale: 0.25,
          y: -6,
          rotation: -14,
          transformOrigin: '50% 50%',
          visibility: 'visible',
        });

        tl.to(
          stars,
          {
            opacity: (idx: number) => GEMINI_STARFIELD_SEEDS[idx]?.baseOpacity ?? 0.45,
            scale: 1,
            y: 0,
            rotation: 0,
            duration: reduced ? 0.18 : 0.5,
            stagger: reduced ? 0 : { each: 0.026, from: 'start' },
            ease: 'back.out(1.7)',
            onComplete: () => {
              if (reduced) return;
              idleTweensRef.current = stars.map((starEl, idx) => {
                const seed = GEMINI_STARFIELD_SEEDS[idx];
                return gsap.to(starEl, {
                  opacity: seed.baseOpacity * 0.36,
                  scale: 0.78,
                  y: seed.driftY,
                  duration: seed.twinkleDur,
                  delay: (idx % 7) * 0.22,
                  repeat: -1,
                  yoyo: true,
                  ease: 'sine.inOut',
                });
              });
            },
          },
          reduced ? 0 : 0.06,
        );
      } else if (stars.length > 0) {
        gsap.set(stars, { opacity: 0, visibility: 'hidden' });
      }
      return undefined;
    }

    if (!isActive && wasActiveRef.current) {
      wasActiveRef.current = false;
      killAllAnimations();

      const outTl = gsap.timeline({
        onComplete: () => {
          gsap.set(curtain, {
            clipPath: 'circle(0% at 0% 0%)',
            opacity: 0,
            visibility: 'hidden',
          });
          if (stars.length > 0) {
            gsap.set(stars, {
              opacity: 0,
              scale: 0.25,
              y: -6,
              visibility: 'hidden',
            });
          }
        },
      });
      revealTlRef.current = outTl;

      outTl.to(
        curtain,
        {
          opacity: 0,
          duration: reduced ? 0.15 : 0.45,
          ease: 'power2.out',
        },
        0,
      );
      if (stars.length > 0) {
        outTl.to(
          stars,
          {
            opacity: 0,
            duration: reduced ? 0.15 : 0.45,
            ease: 'power2.out',
          },
          0,
        );
      }
    }

    return undefined;
  }, [isActive, wantCurtain, wantStars, killAllAnimations]);

  // 双层鼠标视差（近景 ±10px，远景 ±4px），使用 gsap.quickTo 零卡顿响应
  useEffect(() => {
    const farEl = farLayerRef.current;
    const nearEl = nearLayerRef.current;
    if (!farEl || !nearEl) return undefined;

    if (!wantStars || Boolean(farEl.closest('.aqua-reduce'))) {
      gsap.set([farEl, nearEl], { x: 0, y: 0 });
      return undefined;
    }

    const farX = gsap.quickTo(farEl, 'x', { duration: 0.8, ease: 'power2.out' });
    const farY = gsap.quickTo(farEl, 'y', { duration: 0.8, ease: 'power2.out' });
    const nearX = gsap.quickTo(nearEl, 'x', { duration: 0.65, ease: 'power2.out' });
    const nearY = gsap.quickTo(nearEl, 'y', { duration: 0.65, ease: 'power2.out' });

    const onMove = (event: PointerEvent) => {
      const vw = Math.max(1, window.innerWidth);
      const vh = Math.max(1, window.innerHeight);
      const nx = (event.clientX / vw) * 2 - 1;
      const ny = (event.clientY / vh) * 2 - 1;
      farX(-nx * 4);
      farY(-ny * 4);
      nearX(-nx * 10);
      nearY(-ny * 10);
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      gsap.killTweensOf([farEl, nearEl]);
      gsap.set([farEl, nearEl], { x: 0, y: 0 });
    };
  }, [wantStars]);

  useEffect(() => {
    const curtain = curtainRef.current;
    if (!curtain || !wantCurtain) return;
    const reduced = Boolean(curtain.closest('.aqua-reduce'));
    gsap.to(curtain, {
      opacity: leavingMood ? 0.55 : 1,
      duration: reduced ? 0.12 : 0.45,
      ease: 'power2.out',
      overwrite: 'auto',
    });
  }, [leavingMood, wantCurtain]);

  const renderStar = (seed: GeminiStarSeed) => (
    <svg
      key={seed.orderIndex}
      ref={(el) => {
        starRefs.current[seed.orderIndex] = el;
      }}
      viewBox="0 0 24 24"
      className="stage-backdrop-reveal__star"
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
      <path d={GEMINI_STAR_PATH} fill="currentColor" />
    </svg>
  );

  return (
    <div className="stage-backdrop-reveal" aria-hidden="true">
      <div ref={curtainRef} className="stage-backdrop-reveal__curtain" />
      <div className="stage-backdrop-reveal__stars">
        <div ref={farLayerRef} className="stage-backdrop-reveal__layer stage-backdrop-reveal__layer--far">
          {FAR_STAR_SEEDS.map(renderStar)}
        </div>
        <div ref={nearLayerRef} className="stage-backdrop-reveal__layer stage-backdrop-reveal__layer--near">
          {NEAR_STAR_SEEDS.map(renderStar)}
        </div>
      </div>
    </div>
  );
}

/** 极淡的胶片颗粒与冷色暗角，让纯白有一点“空气” */
export function Film() {
  return (
    <>
      <div className="film-grain" aria-hidden="true" />
      <div className="film-vignette" aria-hidden="true" />
    </>
  );
}

/** 跟随指针的一小片水光（只做 transform） */
export function Glint() {
  return <div className="glint" aria-hidden="true" />;
}

/** 空槽位与立绘加载失败时的兜底：一枚极淡的水滴微光轮廓 */
export function WaterDropPlaceholder() {
  const uid = useId().replace(/:/g, '');
  const accent = { stopColor: 'var(--aqua-accent)' };
  return (
    <div className="drop-placeholder" aria-hidden="true">
      <svg viewBox="0 0 120 160">
        <defs>
          <radialGradient id={`${uid}-glow`} cx="50%" cy="66%" r="55%">
            <stop offset="0" style={accent} stopOpacity="0.2" />
            <stop offset="0.7" style={accent} stopOpacity="0.05" />
            <stop offset="1" style={accent} stopOpacity="0" />
          </radialGradient>
          <linearGradient id={`${uid}-edge`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={accent} stopOpacity="0.15" />
            <stop offset="1" style={accent} stopOpacity="0.6" />
          </linearGradient>
        </defs>
        <path
          d="M60 14 C60 14 24 64 24 96 A36 36 0 0 0 96 96 C96 64 60 14 60 14 Z"
          fill={`url(#${uid}-glow)`}
          stroke={`url(#${uid}-edge)`}
          strokeWidth="1.1"
        />
        <path
          d="M44 100 A17 17 0 0 0 56 116"
          fill="none"
          stroke="#ffffff"
          strokeOpacity="0.9"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
}

/**
 * 景深视差：指针位置经 rAF 缓动后写入根节点的 CSS 变量
 * （--px / --py 为 -1 ~ 1，--mx / --my 为像素坐标），不触发 React 重新渲染。
 */
export function usePointerParallax(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  useEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return;

    const target = { x: 0, y: 0, mx: -999, my: -999 };
    const cur = { ...target };
    let raf = 0;

    const onMove = (e: PointerEvent) => {
      target.x = (e.clientX / window.innerWidth - 0.5) * 2;
      target.y = (e.clientY / window.innerHeight - 0.5) * 2;
      target.mx = e.clientX;
      target.my = e.clientY;
      if (cur.mx === -999) {
        cur.mx = e.clientX;
        cur.my = e.clientY;
      }
    };

    const tick = () => {
      cur.x += (target.x - cur.x) * 0.045;
      cur.y += (target.y - cur.y) * 0.045;
      cur.mx += (target.mx - cur.mx) * 0.08;
      cur.my += (target.my - cur.my) * 0.08;
      root.style.setProperty('--px', cur.x.toFixed(4));
      root.style.setProperty('--py', cur.y.toFixed(4));
      root.style.setProperty('--mx', `${cur.mx.toFixed(1)}px`);
      root.style.setProperty('--my', `${cur.my.toFixed(1)}px`);
      raf = requestAnimationFrame(tick);
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    raf = requestAnimationFrame(tick);
    return () => {
      window.removeEventListener('pointermove', onMove);
      cancelAnimationFrame(raf);
      ['--px', '--py', '--mx', '--my'].forEach((name) => root.style.removeProperty(name));
    };
  }, [ref, enabled]);
}
