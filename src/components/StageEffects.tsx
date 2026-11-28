import { useEffect, useId, type RefObject } from 'react';

/**
 * v0.3「水面」舞台的公共视觉层。颜色全部派生自 CSS 变量 --aqua-accent，
 * 切换角色时由 tokens.css 中注册的 @property 平滑过渡。
 */

/** 主光晕呼吸 + 两团液态光缓慢漂移（随指针产生轻微景深视差） */
export function Atmosphere() {
  return (
    <div className="atmo" aria-hidden="true">
      <div className="atmo__halo" />
      <div className="atmo__drift-a" />
      <div className="atmo__drift-b" />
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

/** 角色脚下的椭圆涟漪：loop 为持续的三圈慢波；burstKey 变化时额外荡开一圈 */
export function Ripples({ loop = true, burstKey }: { loop?: boolean; burstKey?: string }) {
  return (
    <div className="ripples" aria-hidden="true">
      <div className="ripples__pool" />
      {loop && (
        <>
          <span className="ring" />
          <span className="ring ring--d2" />
          <span className="ring ring--d3" />
        </>
      )}
      {burstKey && (
        <>
          <span key={`${burstKey}-a`} className="ring ring--burst" />
          <span key={`${burstKey}-b`} className="ring ring--burst ring--burst-late" />
        </>
      )}
    </div>
  );
}

/** 画面里一条极淡的水平线 */
export function Horizon({ draw = false }: { draw?: boolean }) {
  return <div className={`horizon${draw ? ' horizon--draw' : ''}`} aria-hidden="true" />;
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
