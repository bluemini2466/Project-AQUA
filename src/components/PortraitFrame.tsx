import gsap from 'gsap';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  getCachedSubjectBounds,
  subscribePortraitBounds,
  warmPortraitTexture,
  warmVideoAsset,
  type SubjectBounds,
} from '../engine/portraitPreloader';
import { normalizeExpressionSteps, type ExpressionStep } from '../engine/live2dExpressions';
import type {
  CharacterExpressionCues,
  CharacterPixelHybrid,
  CharacterRenderMode,
  PixelHybridAmbientFx,
} from '../types/character';
import { Live2DStage, type Live2DStageHandle } from './Live2DStage';
import { WaterDropPlaceholder } from './StageEffects';

interface PortraitFrameProps {
  /** 常态主立绘地址；null 表示空槽位 */
  src: string | null;
  /** 可选进场过渡差分立绘地址 */
  enterSrc?: string | null;
  /** 可选退场差分立绘地址 */
  leaveSrc?: string | null;
  /** 可选进场过渡纯白底视频地址 */
  enterVideoSrc?: string | null;
  /** 可选退场过渡纯白底视频地址 */
  leaveVideoSrc?: string | null;
  /** 渲染模式：'static' | 'video' | 'live2d' */
  renderMode?: CharacterRenderMode;
  /** 可选 Live2D .model3.json 地址 */
  live2dModelSrc?: string | null;
  /** 可选私有 Cubism Core 运行时脚本地址 */
  cubismCoreSrc?: string | null;
  /** Live2D 角色切入 / 切出时的表情序列 */
  expressionCues?: CharacterExpressionCues;
  /** 可选真 1:1 像素混合渲染协议配置 */
  pixelHybrid?: CharacterPixelHybrid;
  /** 可选像素混合闭眼覆盖层资源 URL */
  blinkLayerSrc?: string | null;
  /** 是否在脚底地平线正下方渲染动态接触阴影 */
  contactShadow?: boolean;
  alt: string;
  /** 角色唯一标识：变化时触发退场与重叠入场 */
  layerKey: string;
  /** 首次挂载时是否播放进场过渡（片头海报开启；主工作台首屏静置承接片头） */
  playEnterOnMount?: boolean;
  /** 退场视频预演序号（> 0 时触发播放 leaveVideo -> 尾帧切换高清委屈图驻留 900ms -> 通知父组件切换淡出） */
  leaveVideoRunSeq?: number;
  onLeaveVideoHoldComplete?: (runSeq: number) => void;
  /** 点击立绘本体时的轻互动回调 */
  onPortraitTap?: () => void;
  float?: boolean;
  className?: string;
  /** 渲染在立绘脚下的水面元素（涟漪、水平线） */
  children?: ReactNode;
}

interface StageActorSpec {
  uid: number;
  key: string;
  renderMode: CharacterRenderMode;
  src: string | null;
  enterSrc: string | null;
  leaveSrc: string | null;
  enterVideoSrc: string | null;
  leaveVideoSrc: string | null;
  live2dModelSrc: string | null;
  expressionCues?: CharacterExpressionCues;
  pixelHybrid?: CharacterPixelHybrid;
  blinkLayerSrc?: string | null;
  contactShadow?: boolean;
  alt: string;
  status: 'active' | 'leaving';
  completedVideoPreplay: boolean;
  isInitial: boolean;
}

/** 静态角色并行重叠（Overlap）时间轴常量（秒） */
const LEAVE_DRIFT_SEC = 0.65;
const ENTER_OVERLAP_SEC = 0.25;
const ENTER_RISE_SEC = 0.55;
const ENTER_POSE_HOLD_SEC = 0.7;
const STATIC_LEAVE_HOLD_SEC = 0.7;
const CROSSFADE_SEC = 0.22;

/** 视频流「动态播视频、静止切高清静图」时间参数 */
const ENTER_VIDEO_RATE = 1.15;
const LEAVE_VIDEO_RATE = 1.15;
const VIDEO_TO_IMG_FADE_SEC = 0.1; // 100ms（处于 80ms~120ms 黄金区间）：onEnded 瞬间极速切入高清静图并隐藏视频
const LEAVE_VIDEO_HOLD_MS = 900;
const LEAVE_VIDEO_WATCHDOG_MS = 4800;

const DEFAULT_ASPECT = 3 / 4;
const MIN_ASPECT = 0.52;
const MAX_ASPECT = 1.34;

const pct = (n: number) => `${(n * 100).toFixed(2)}%`;

function mergeActorBounds(list: Array<SubjectBounds | null | undefined>): SubjectBounds | null {
  const valid = list.filter((b): b is SubjectBounds => Boolean(b));
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];

  const base = valid[0];
  const top = Math.min(...valid.map((b) => b.top));
  const right = Math.min(...valid.map((b) => b.right));
  const bottom = Math.min(...valid.map((b) => b.bottom));
  const left = Math.min(...valid.map((b) => b.left));
  const cropW = Math.max(0.05, 1 - left - right) * base.naturalW;
  const cropH = Math.max(0.05, 1 - top - bottom) * base.naturalH;

  return {
    top,
    right,
    bottom,
    left,
    naturalW: base.naturalW,
    naturalH: base.naturalH,
    aspect: cropW / cropH,
  };
}

function cropStyle(bounds: SubjectBounds | null | undefined): CSSProperties | undefined {
  if (!bounds) return undefined;
  return {
    objectViewBox: `inset(${pct(bounds.top)} ${pct(bounds.right)} ${pct(bounds.bottom)} ${pct(bounds.left)})`,
  } as CSSProperties;
}

function isReducedMotionEnabled(el: HTMLElement | null): boolean {
  return Boolean(el?.closest('.aqua-reduce'));
}

function stopAndHideVideo(video: HTMLVideoElement | null): void {
  if (!video) return;
  gsap.killTweensOf(video);
  try {
    video.pause();
    if (video.readyState >= 1) {
      video.currentTime = 0;
    }
  } catch {
    /* 忽略未就绪流重置异常 */
  }
  video.style.opacity = '0';
  video.style.visibility = 'hidden';
}

/* ==========================================================================
   1. 视频流角色演员层（动态播视频、静止切高清静图）
   - 动态阶段：显示 <video>（mix-blend-mode: multiply 融入背景水光）、隐藏高清 <img>；
   - onEnded 瞬间：用 100ms 极速淡入无损高清 <img> 并彻底隐藏 <video>，绝不停留在压缩视频尾帧上；
   - <video> 与高清 <img> 共享完全一致的 16:9 几何定位类（.portrait-media-16x9），切换零像素跳动。
   ========================================================================== */

interface VideoStageActorProps {
  actor: StageActorSpec;
  playEnterOnMount: boolean;
  leaveVideoRunSeq: number;
  onLeaveVideoHoldComplete?: (runSeq: number) => void;
  onLeaveDone: (uid: number) => void;
}

const VideoStageActor = memo(function VideoStageActor({
  actor,
  playEnterOnMount,
  leaveVideoRunSeq,
  onLeaveVideoHoldComplete,
  onLeaveDone,
}: VideoStageActorProps) {
  const videoLayerRef = useRef<HTMLDivElement>(null);
  const staticLayerRef = useRef<HTMLDivElement>(null);
  const enterVideoRef = useRef<HTMLVideoElement>(null);
  const leaveVideoRef = useRef<HTMLVideoElement>(null);
  const idleImgRef = useRef<HTMLImageElement>(null);
  const leaveImgRef = useRef<HTMLImageElement>(null);

  const stageTlRef = useRef<gsap.core.Timeline | null>(null);
  const handoffTlRef = useRef<gsap.core.Timeline | null>(null);
  const timersRef = useRef<number[]>([]);
  const activeRunSeqRef = useRef(0);

  const [videoFailed, setVideoFailed] = useState(false);

  const clearActorTimers = useCallback(() => {
    timersRef.current.forEach((id) => window.clearTimeout(id));
    timersRef.current = [];
  }, []);

  const killHandoff = useCallback(() => {
    handoffTlRef.current?.kill();
    handoffTlRef.current = null;
  }, []);

  useEffect(() => {
    if (actor.enterVideoSrc) warmVideoAsset(actor.enterVideoSrc);
    if (actor.leaveVideoSrc) warmVideoAsset(actor.leaveVideoSrc);
    if (actor.src) void warmPortraitTexture(actor.src);
    if (actor.leaveSrc) void warmPortraitTexture(actor.leaveSrc);
  }, [actor.enterVideoSrc, actor.leaveVideoSrc, actor.src, actor.leaveSrc]);

  // 组件卸载时彻底清理所有定时器、GSAP 时间轴并暂停重置双视频流
  useEffect(
    () => () => {
      clearActorTimers();
      killHandoff();
      stageTlRef.current?.kill();
      stopAndHideVideo(enterVideoRef.current);
      stopAndHideVideo(leaveVideoRef.current);
    },
    [clearActorTimers, killHandoff],
  );

  /** onEnded 瞬间：100ms 极速淡入静态高清 <img> 并彻底隐藏 <video> */
  const handoffVideoToStaticImg = useCallback(
    (fromVideo: HTMLVideoElement | null, toImg: HTMLImageElement | null, otherImg: HTMLImageElement | null) => {
      killHandoff();
      if (otherImg) {
        gsap.set(otherImg, { opacity: 0 });
      }
      if (!toImg) {
        if (fromVideo) fromVideo.pause();
        return;
      }

      fromVideo?.pause();
      const tl = gsap.timeline();
      handoffTlRef.current = tl;

      // 高清静图在 100ms 内快速浮现至 100% 不透明，视频延后 15ms 在 95ms 内同步隐退并设为 visibility: hidden
      tl.to(
        toImg,
        {
          opacity: 1,
          duration: VIDEO_TO_IMG_FADE_SEC,
          ease: 'power2.out',
          overwrite: 'auto',
        },
        0,
      );

      if (fromVideo) {
        tl.to(
          fromVideo,
          {
            opacity: 0,
            duration: VIDEO_TO_IMG_FADE_SEC,
            ease: 'power2.in',
            overwrite: 'auto',
            onComplete: () => {
              stopAndHideVideo(fromVideo);
            },
          },
          0.015,
        );
      }
    },
    [killHandoff],
  );

  // —— A. 挂载与进场：动态播 enter_hd.mp4（隐藏 <img>），onEnded 100ms 极速切高清 <img>（隐藏 <video>） ——
  useLayoutEffect(() => {
    const vLayer = videoLayerRef.current;
    const sLayer = staticLayerRef.current;
    const ev = enterVideoRef.current;
    const lv = leaveVideoRef.current;
    const idleImg = idleImgRef.current;
    const leaveImg = leaveImgRef.current;
    if (!vLayer || !sLayer) return undefined;

    const layers = [vLayer, sLayer];
    const reduced = isReducedMotionEnabled(sLayer);
    const shouldPlayEnter =
      Boolean(actor.enterVideoSrc && ev && !videoFailed && !reduced) &&
      (!actor.isInitial || playEnterOnMount);

    stopAndHideVideo(lv);
    if (leaveImg) gsap.set(leaveImg, { opacity: 0 });

    // 首屏静置挂载（或无进场视频/减弱动效）：直接展示锐利静态高清主立绘，彻底隐藏 <video>
    if (!shouldPlayEnter) {
      stopAndHideVideo(ev);
      if (idleImg) gsap.set(idleImg, { opacity: 1 });

      if (actor.isInitial && !playEnterOnMount) {
        gsap.set(layers, { x: 0, y: 0, z: 0, scale: 1, opacity: 1, force3D: true });
        return undefined;
      }

      const startDelay = reduced ? 0 : actor.isInitial ? 0.02 : 0.16;
      gsap.set(layers, { x: 0, y: reduced ? 0 : 22, z: 0, scale: reduced ? 1 : 0.982, opacity: 0, force3D: true });
      const tl = gsap.timeline();
      stageTlRef.current = tl;
      tl.to(
        layers,
        { x: 0, y: 0, scale: 1, opacity: 1, duration: reduced ? 0.2 : 0.52, ease: 'power3.out', force3D: true },
        startDelay,
      );
      return () => {
        tl.kill();
        stageTlRef.current = null;
      };
    }

    // 动态进场阶段：显示 <video>、隐藏静态 <img>
    if (idleImg) gsap.set(idleImg, { opacity: 0 });
    if (ev) {
      ev.style.visibility = 'visible';
      gsap.set(ev, { opacity: 1 });
    }

    const startDelay = actor.isInitial ? 0.02 : 0.16;
    gsap.set(layers, { x: 0, y: 22, z: 0, scale: 0.982, opacity: 0, force3D: true });

    const tl = gsap.timeline();
    stageTlRef.current = tl;
    tl.to(
      layers,
      {
        x: 0,
        y: 0,
        scale: 1,
        opacity: 1,
        duration: 0.52,
        ease: 'power3.out',
        force3D: true,
      },
      startDelay,
    );

    const startTimer = window.setTimeout(() => {
      const curEv = enterVideoRef.current;
      if (!curEv || actor.status !== 'active' || activeRunSeqRef.current > 0) return;
      try {
        curEv.style.visibility = 'visible';
        curEv.style.opacity = '1';
        curEv.currentTime = 0;
        curEv.playbackRate = ENTER_VIDEO_RATE;
        const p = curEv.play();
        if (p) {
          p.catch(() => {
            setVideoFailed(true);
            handoffVideoToStaticImg(curEv, idleImgRef.current, leaveImgRef.current);
          });
        }
      } catch {
        setVideoFailed(true);
        handoffVideoToStaticImg(curEv, idleImgRef.current, leaveImgRef.current);
      }
    }, Math.round(startDelay * 500));
    timersRef.current.push(startTimer);

    return () => {
      tl.kill();
      stageTlRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actor.uid]);

  // —— B. 退场视频预演：动态播放 leave_hd.mp4（隐藏常态 <img>）-> onEnded 100ms 切高清委屈图驻留 900ms -> 淡出 ——
  useEffect(() => {
    if (actor.status !== 'active') return undefined;

    // 若用户在退场视频播放中途反悔点回当前角色（leaveVideoRunSeq 回落为 0）：立即中断旧退场视频并恢复进场/高清静图
    if (leaveVideoRunSeq <= 0) {
      if (activeRunSeqRef.current > 0) {
        activeRunSeqRef.current = 0;
        clearActorTimers();
        killHandoff();
        stopAndHideVideo(leaveVideoRef.current);
        if (leaveImgRef.current) gsap.set(leaveImgRef.current, { opacity: 0 });

        const ev = enterVideoRef.current;
        if (ev && actor.enterVideoSrc && !videoFailed) {
          if (idleImgRef.current) gsap.set(idleImgRef.current, { opacity: 0 });
          ev.style.visibility = 'visible';
          gsap.set(ev, { opacity: 1 });
          try {
            ev.currentTime = 0;
            ev.playbackRate = ENTER_VIDEO_RATE;
            void ev.play().catch(() => {
              handoffVideoToStaticImg(ev, idleImgRef.current, leaveImgRef.current);
            });
          } catch {
            handoffVideoToStaticImg(ev, idleImgRef.current, leaveImgRef.current);
          }
        } else if (idleImgRef.current) {
          gsap.set(idleImgRef.current, { opacity: 1 });
        }
      }
      return undefined;
    }

    activeRunSeqRef.current = leaveVideoRunSeq;
    clearActorTimers();
    killHandoff();
    stageTlRef.current?.kill();
    stageTlRef.current = null;

    if (videoLayerRef.current && staticLayerRef.current) {
      gsap.to([videoLayerRef.current, staticLayerRef.current], {
        x: 0,
        y: 0,
        scale: 1,
        opacity: 1,
        duration: 0.12,
        ease: 'power2.out',
        overwrite: 'auto',
      });
    }

    // 立即停止并隐藏进场视频
    stopAndHideVideo(enterVideoRef.current);
    if (leaveImgRef.current) gsap.set(leaveImgRef.current, { opacity: 0 });

    const lv = leaveVideoRef.current;
    if (!lv || !actor.leaveVideoSrc || videoFailed) {
      if (leaveImgRef.current) {
        gsap.to(leaveImgRef.current, { opacity: 1, duration: 0.12 });
        if (idleImgRef.current) gsap.to(idleImgRef.current, { opacity: 0, duration: 0.12 });
      }
      const fallbackTimer = window.setTimeout(() => {
        if (activeRunSeqRef.current === leaveVideoRunSeq) {
          onLeaveVideoHoldComplete?.(leaveVideoRunSeq);
        }
      }, LEAVE_VIDEO_HOLD_MS);
      timersRef.current.push(fallbackTimer);
      return () => clearActorTimers();
    }

    // 显示退场视频，并在 80ms 内极速隐退静态常态 <img>，无缝进入退场动作
    lv.style.visibility = 'visible';
    gsap.set(lv, { opacity: 1 });
    if (idleImgRef.current) {
      gsap.to(idleImgRef.current, { opacity: 0, duration: 0.08, ease: 'power2.in', overwrite: 'auto' });
    }

    let finished = false;
    const triggerHoldThenComplete = () => {
      if (finished || activeRunSeqRef.current !== leaveVideoRunSeq) return;
      finished = true;

      // 若配置了与退场视频尾帧一致的高清委屈静图（portraitLeave），onEnded 瞬间同样 100ms 切入高清静图驻留 900ms！
      if (leaveImgRef.current && actor.leaveSrc) {
        handoffVideoToStaticImg(lv, leaveImgRef.current, idleImgRef.current);
      } else {
        lv.pause();
      }

      const holdId = window.setTimeout(() => {
        if (activeRunSeqRef.current === leaveVideoRunSeq) {
          onLeaveVideoHoldComplete?.(leaveVideoRunSeq);
        }
      }, LEAVE_VIDEO_HOLD_MS);
      timersRef.current.push(holdId);
    };

    const onEnded = () => triggerHoldThenComplete();
    lv.addEventListener('ended', onEnded, { once: true });

    const watchdogId = window.setTimeout(triggerHoldThenComplete, LEAVE_VIDEO_WATCHDOG_MS);
    timersRef.current.push(watchdogId);

    try {
      lv.currentTime = 0;
      lv.playbackRate = LEAVE_VIDEO_RATE;
      const playPromise = lv.play();
      if (playPromise) {
        playPromise.catch(() => triggerHoldThenComplete());
      }
    } catch {
      triggerHoldThenComplete();
    }

    return () => {
      lv.removeEventListener('ended', onEnded);
      clearActorTimers();
    };
  }, [
    actor.enterVideoSrc,
    actor.leaveSrc,
    actor.leaveVideoSrc,
    actor.status,
    clearActorTimers,
    handoffVideoToStaticImg,
    killHandoff,
    leaveVideoRunSeq,
    onLeaveVideoHoldComplete,
    videoFailed,
  ]);

  // —— C. 退场淡出与快速连点打断 ——
  useLayoutEffect(() => {
    if (actor.status !== 'leaving') return undefined;

    activeRunSeqRef.current = -1;
    clearActorTimers();
    killHandoff();
    stageTlRef.current?.kill();
    stageTlRef.current = null;

    if (!actor.completedVideoPreplay) {
      // 快速连点中途打断：立即停止重置视频并展示高清静图做干净退场
      stopAndHideVideo(enterVideoRef.current);
      stopAndHideVideo(leaveVideoRef.current);
      if (leaveImgRef.current && actor.leaveSrc) {
        gsap.set(leaveImgRef.current, { opacity: 1 });
        if (idleImgRef.current) gsap.set(idleImgRef.current, { opacity: 0 });
      } else if (idleImgRef.current) {
        gsap.set(idleImgRef.current, { opacity: 1 });
      }
    } else {
      enterVideoRef.current?.pause();
      leaveVideoRef.current?.pause();
    }

    const vLayer = videoLayerRef.current;
    const sLayer = staticLayerRef.current;
    if (!vLayer || !sLayer) {
      onLeaveDone(actor.uid);
      return undefined;
    }

    const reduced = isReducedMotionEnabled(sLayer);
    const fadeDur = !actor.completedVideoPreplay ? 0.36 : 0.56;

    const tl = gsap.timeline({
      onComplete: () => {
        stopAndHideVideo(enterVideoRef.current);
        stopAndHideVideo(leaveVideoRef.current);
        onLeaveDone(actor.uid);
      },
    });
    stageTlRef.current = tl;

    tl.to(
      [vLayer, sLayer],
      {
        x: reduced ? 0 : 22,
        y: reduced ? 0 : 12,
        scale: reduced ? 1 : 0.986,
        opacity: 0,
        duration: reduced ? 0.2 : fadeDur,
        ease: 'power3.out',
        force3D: true,
      },
      0,
    );

    return () => {
      tl.kill();
      stageTlRef.current = null;
    };
  }, [actor.completedVideoPreplay, actor.leaveSrc, actor.status, actor.uid, clearActorTimers, killHandoff, onLeaveDone]);

  return (
    <>
      {/* 动态视频混合层：仅在播放 enter_hd / leave_hd 期间可见，通过 mix-blend-mode: multiply 融入背景水光 */}
      <div
        ref={videoLayerRef}
        className={`portrait__video-layer${actor.status === 'leaving' ? ' is-leaving' : ' is-active'}`}
      >
        {!videoFailed && actor.enterVideoSrc && (
          <video
            ref={enterVideoRef}
            src={actor.enterVideoSrc}
            muted
            playsInline
            preload="auto"
            crossOrigin="anonymous"
            aria-hidden="true"
            className="portrait-media-16x9 portrait-video"
            onEnded={() => {
              if (actor.status === 'active' && activeRunSeqRef.current === 0) {
                handoffVideoToStaticImg(enterVideoRef.current, idleImgRef.current, leaveImgRef.current);
              }
            }}
            onError={() => {
              setVideoFailed(true);
              handoffVideoToStaticImg(enterVideoRef.current, idleImgRef.current, leaveImgRef.current);
            }}
          />
        )}

        {!videoFailed && actor.leaveVideoSrc && (
          <video
            ref={leaveVideoRef}
            src={actor.leaveVideoSrc}
            muted
            playsInline
            preload="auto"
            crossOrigin="anonymous"
            aria-hidden="true"
            className="portrait-media-16x9 portrait-video"
            onError={() => setVideoFailed(true)}
          />
        )}
      </div>

      {/* 静止无损高清图层：不加 multiply/brightness 滤镜，在 onEnded 瞬间 100ms 极速接管画面，呈现与静态角色同等锐度 */}
      <div
        ref={staticLayerRef}
        className={`portrait__hd-static-layer${actor.status === 'leaving' ? ' is-leaving' : ' is-active'}`}
      >
        {actor.src && (
          <img
            ref={idleImgRef}
            src={actor.src}
            alt={actor.status === 'leaving' ? '' : actor.alt}
            className="portrait-media-16x9 portrait-hd-static"
            crossOrigin="anonymous"
            draggable={false}
          />
        )}
        {actor.leaveSrc && (
          <img
            ref={leaveImgRef}
            src={actor.leaveSrc}
            alt=""
            aria-hidden="true"
            className="portrait-media-16x9 portrait-hd-static"
            crossOrigin="anonymous"
            draggable={false}
          />
        )}
      </div>
    </>
  );
});

/* ==========================================================================
   2. 静态立绘角色演员层（未配置视频的角色：保持原有静态立绘 + GSAP Overlap 过渡不变）
   ========================================================================== */

type PixelHybridPhase = 'enter' | 'idle' | 'leave';

interface SparklePalette {
  core: string;
  arm: string;
  tip: string;
}

const SPARKLE_PALETTES: readonly SparklePalette[] = [
  { core: '#ffffff', arm: '#fde047', tip: '#facc15' }, // 暖金 #FDE047
  { core: '#ffffff', arm: '#c084fc', tip: '#a855f7' }, // 香芋紫 #C084FC
  { core: '#ffffff', arm: '#f472b6', tip: '#ec4899' }, // 樱花粉 #F472B6
];

const LEAVE_SPARKLE_PALETTES: readonly SparklePalette[] = [
  { core: '#f0f9ff', arm: '#93c5fd', tip: '#60a5fa' }, // 冰晶淡蓝
  { core: '#eef2ff', arm: '#a5b4fc', tip: '#818cf8' }, // 雾蓝浅靛
  { core: '#f5f3ff', arm: '#c4b5fd', tip: '#8b5cf6' }, // 冷调淡紫
];

const LEAVE_HOLD_MS = 720;
const LEAVE_FADE_END_MS = 1280;

interface SparkleSeed {
  bx: number;
  by: number;
  periodSec: number;
  phaseOffset: number;
  paletteIndex: number;
}

/** 固定锚定在发梢、猫耳与尾巴外侧留白处的 7 颗极简 16-bit 像素星光（原地明暗闪烁，零遮挡五官） */
const PIXEL_SPARKLE_SEEDS: readonly SparkleSeed[] = [
  { bx: 15, by: 11, periodSec: 1.8, phaseOffset: 0.0, paletteIndex: 0 },
  { bx: 73, by: 13, periodSec: 2.2, phaseOffset: 1.1, paletteIndex: 1 },
  { bx: 7, by: 39, periodSec: 1.6, phaseOffset: 2.1, paletteIndex: 2 },
  { bx: 73, by: 35, periodSec: 2.5, phaseOffset: 3.0, paletteIndex: 0 },
  { bx: 70, by: 54, periodSec: 1.9, phaseOffset: 4.1, paletteIndex: 2 },
  { bx: 9, by: 63, periodSec: 2.3, phaseOffset: 5.0, paletteIndex: 1 },
  { bx: 38, by: 7, periodSec: 1.5, phaseOffset: 2.6, paletteIndex: 0 },
];

const BLINK_MIN_INTERVAL_MS = 2800;
const BLINK_MAX_INTERVAL_MS = 3800;
const BLINK_DURATION_MS = 150;
const DOUBLE_BLINK_CHANCE = 0.3;
const DOUBLE_BLINK_GAP_MS = 110;
const RESTRAINED_BLINK_MIN_MS = 4200;
const RESTRAINED_BLINK_MAX_MS = 5500;
const RESTRAINED_BLINK_DURATION_MS = 160;
const LITERARY_PAGE_MIN_MS = 5200;
const LITERARY_PAGE_MAX_MS = 6800;
const LITERARY_PAGE_DURATION_MS = 220;
const LITERARY_ENTER_HOLD_SEC = 0.9;
const LITERARY_SMILE_HOLD_SEC = 1.5;
const TSUNDERE_BLINK_MIN_MS = 3600;
const TSUNDERE_BLINK_MAX_MS = 5000;
const TSUNDERE_BLINK_DURATION_MS = 150;
const TSUNDERE_ENTER_HOLD_SEC = 1.0;
const FOODIE_ENTER_HOLD_SEC = 1.0;
const FOODIE_MUNCH_MIN_MS = 3800;
const FOODIE_MUNCH_MAX_MS = 5200;
const FOODIE_MUNCH_ON_MS = 180;
const FOODIE_MUNCH_GAP_MS = 140;
const FOODIE_CAUGHT_HOLD_SEC = 1.4;
const POKE_POP_DURATION_MS = 860;

type PokeSymbolKind = 'heart' | 'note' | 'bang';

interface PokePopItem {
  id: number;
  kind: PokeSymbolKind;
  color: string;
  offsetX: number;
}

const POKE_SYMBOL_KINDS: readonly PokeSymbolKind[] = ['heart', 'note', 'bang'];
const POKE_SYMBOL_COLORS = ['#c084fc', '#f472b6', '#a78bfa', '#eca9d4'] as const;

const POKE_PIXEL_RECTS: Record<PokeSymbolKind, readonly (readonly [number, number, number, number])[]> = {
  // 9x9 crisp pixel heart
  heart: [
    [1, 1, 2, 1],
    [6, 1, 2, 1],
    [0, 2, 4, 1],
    [5, 2, 4, 1],
    [0, 3, 9, 2],
    [1, 5, 7, 1],
    [2, 6, 5, 1],
    [3, 7, 3, 1],
    [4, 8, 1, 1],
  ],
  // 9x9 crisp pixel music note
  note: [
    [4, 1, 4, 1],
    [4, 2, 1, 5],
    [7, 2, 1, 4],
    [2, 5, 3, 2],
    [1, 6, 3, 2],
    [5, 5, 3, 2],
  ],
  // 9x9 crisp pixel exclamation mark
  bang: [
    [3, 0, 3, 5],
    [3, 7, 3, 2],
  ],
};

function PixelPokeSymbol({ kind, color }: { kind: PokeSymbolKind; color: string }) {
  return (
    <svg
      viewBox="0 0 9 9"
      width="18"
      height="18"
      shapeRendering="crispEdges"
      aria-hidden="true"
      style={{ display: 'block', imageRendering: 'pixelated' }}
    >
      {POKE_PIXEL_RECTS[kind].map(([x, y, w, h], idx) => (
        <rect key={idx} x={x} y={y} width={w} height={h} fill={color} />
      ))}
    </svg>
  );
}

function drawCrossStar(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  stage: number,
  palette: SparklePalette,
  alpha: number,
): void {
  if (alpha <= 0.04) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));

  if (stage <= 0) {
    ctx.fillStyle = palette.arm;
    ctx.fillRect(px, py, 1, 1);
    ctx.restore();
    return;
  }

  // 3x3 cross
  ctx.fillStyle = palette.arm;
  ctx.fillRect(px - 1, py, 1, 1);
  ctx.fillRect(px + 1, py, 1, 1);
  ctx.fillRect(px, py - 1, 1, 1);
  ctx.fillRect(px, py + 1, 1, 1);

  if (stage >= 2) {
    // 5x5 outer tips
    ctx.fillStyle = palette.tip;
    ctx.fillRect(px - 2, py, 1, 1);
    ctx.fillRect(px + 2, py, 1, 1);
    ctx.fillRect(px, py - 2, 1, 1);
    ctx.fillRect(px, py + 2, 1, 1);
  }

  ctx.fillStyle = palette.core;
  ctx.fillRect(px, py, 1, 1);
  ctx.restore();
}

interface MoonDewSeed {
  xNorm: number;
  yStartNorm: number;
  yEndNorm: number;
  size: 2 | 3;
  cycleSec: number;
  phaseOffset: number;
  swayCycles: number;
  swayPhase: number;
}

/** 分布在角色左右翼与裙摆外侧的 6 颗 16-bit 像素月光水珠（避开中央脸部，缓升并伴随 ±1 格轻摆） */
const MOON_DEW_SEEDS: readonly MoonDewSeed[] = [
  { xNorm: 0.06, yStartNorm: 0.84, yEndNorm: 0.16, size: 2, cycleSec: 7.4, phaseOffset: 0.0, swayCycles: 1.5, swayPhase: 0.2 },
  { xNorm: 0.13, yStartNorm: 0.88, yEndNorm: 0.22, size: 3, cycleSec: 8.6, phaseOffset: 0.17, swayCycles: 1.0, swayPhase: 1.8 },
  { xNorm: 0.19, yStartNorm: 0.80, yEndNorm: 0.28, size: 2, cycleSec: 6.9, phaseOffset: 0.34, swayCycles: 1.5, swayPhase: 3.1 },
  { xNorm: 0.81, yStartNorm: 0.82, yEndNorm: 0.24, size: 2, cycleSec: 7.1, phaseOffset: 0.51, swayCycles: 1.5, swayPhase: 4.3 },
  { xNorm: 0.87, yStartNorm: 0.89, yEndNorm: 0.14, size: 3, cycleSec: 8.4, phaseOffset: 0.68, swayCycles: 1.0, swayPhase: 0.9 },
  { xNorm: 0.94, yStartNorm: 0.85, yEndNorm: 0.18, size: 2, cycleSec: 7.8, phaseOffset: 0.85, swayCycles: 1.5, swayPhase: 2.5 },
];

const MOON_DEW_LEAVE_FADE_MS = 650;

interface AutumnPetalSeed {
  xStartNorm: number;
  xDriftNorm: number;
  yStartNorm: number;
  yEndNorm: number;
  size: 2 | 3;
  color: '#D97742' | '#F2C17D';
  cycleSec: number;
  phaseOffset: number;
  swayCycles: number;
  swayPhase: number;
}

/** 左右两侧外缘斜向飘落的 6 片 16-bit 赤陶/暖杏花瓣（严格避开中央脸部，落至脚底淡出重生） */
const AUTUMN_PETAL_SEEDS: readonly AutumnPetalSeed[] = [
  { xStartNorm: 0.14, xDriftNorm: -0.08, yStartNorm: 0.08, yEndNorm: 0.89, size: 2, color: '#D97742', cycleSec: 7.6, phaseOffset: 0.0, swayCycles: 1.5, swayPhase: 0.4 },
  { xStartNorm: 0.19, xDriftNorm: -0.1, yStartNorm: 0.16, yEndNorm: 0.92, size: 3, color: '#F2C17D', cycleSec: 8.8, phaseOffset: 0.19, swayCycles: 1.0, swayPhase: 1.7 },
  { xStartNorm: 0.1, xDriftNorm: -0.06, yStartNorm: 0.28, yEndNorm: 0.86, size: 2, color: '#F2C17D', cycleSec: 7.1, phaseOffset: 0.41, swayCycles: 1.5, swayPhase: 3.1 },
  { xStartNorm: 0.88, xDriftNorm: -0.07, yStartNorm: 0.12, yEndNorm: 0.9, size: 3, color: '#D97742', cycleSec: 8.3, phaseOffset: 0.56, swayCycles: 1.0, swayPhase: 2.3 },
  { xStartNorm: 0.94, xDriftNorm: -0.09, yStartNorm: 0.22, yEndNorm: 0.93, size: 2, color: '#F2C17D', cycleSec: 7.4, phaseOffset: 0.74, swayCycles: 1.5, swayPhase: 0.9 },
  { xStartNorm: 0.83, xDriftNorm: -0.05, yStartNorm: 0.06, yEndNorm: 0.87, size: 2, color: '#D97742', cycleSec: 8.5, phaseOffset: 0.88, swayCycles: 1.5, swayPhase: 4.0 },
];

interface BurstPetal {
  bornAt: number;
  lifeMs: number;
  xStartNorm: number;
  xDriftNorm: number;
  yStartNorm: number;
  yEndNorm: number;
  size: 2 | 3;
  color: '#D97742' | '#F2C17D';
  swayPhase: number;
}

function drawAutumnPetal(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  size: 2 | 3,
  color: '#D97742' | '#F2C17D',
  alpha: number,
): void {
  if (alpha <= 0.03) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));

  if (size === 2) {
    // 2x2 赤陶/暖杏花瓣 + 左上米白高光
    ctx.fillStyle = color;
    ctx.fillRect(px + 1, py, 1, 1);
    ctx.fillRect(px, py + 1, 2, 1);
    ctx.fillStyle = '#FAF3E3';
    ctx.fillRect(px, py, 1, 1);
    ctx.restore();
    return;
  }

  // 3x3 错落斜片花瓣 + 米白高光
  ctx.fillStyle = color;
  ctx.fillRect(px + 1, py, 2, 1);
  ctx.fillRect(px, py + 1, 3, 1);
  ctx.fillRect(px, py + 2, 2, 1);
  ctx.fillStyle = '#FAF3E3';
  ctx.fillRect(px + 1, py + 1, 1, 1);
  ctx.restore();
}

type GothicDiamondColor = '#D9385A' | '#EBC475';

interface GothicBatSeed {
  xNorm: number;
  yNorm: number;
  hoverSec: number;
  hoverPhase: number;
  flapOffsetSec: number;
}

/** 分布在双马尾外侧上方（避开脸部与皇冠）的 2 只 7×5 迷你像素小黑蝠 */
const GOTHIC_BAT_SEEDS: readonly GothicBatSeed[] = [
  { xNorm: 0.08, yNorm: 0.14, hoverSec: 3.1, hoverPhase: 0.2, flapOffsetSec: 0.0 },
  { xNorm: 0.85, yNorm: 0.12, hoverSec: 3.4, hoverPhase: 1.9, flapOffsetSec: 0.35 },
];

interface GothicDiamondSeed {
  xNorm: number;
  yNorm: number;
  color: GothicDiamondColor;
  periodSec: number;
  phaseOffset: number;
  floatPhase: number;
}

/** 分布在裙摆与双马尾中下段外侧的 4 颗 5×5 暗描边绯红/香槟金菱晶 */
const GOTHIC_DIAMOND_SEEDS: readonly GothicDiamondSeed[] = [
  { xNorm: 0.11, yNorm: 0.44, color: '#D9385A', periodSec: 2.9, phaseOffset: 0.0, floatPhase: 0.4 },
  { xNorm: 0.08, yNorm: 0.72, color: '#EBC475', periodSec: 3.3, phaseOffset: 1.6, floatPhase: 2.1 },
  { xNorm: 0.85, yNorm: 0.42, color: '#EBC475', periodSec: 3.1, phaseOffset: 0.9, floatPhase: 1.3 },
  { xNorm: 0.88, yNorm: 0.73, color: '#D9385A', periodSec: 3.5, phaseOffset: 2.5, floatPhase: 3.4 },
];

interface BurstDiamond {
  bornAt: number;
  lifeMs: number;
  xStartNorm: number;
  xDriftNorm: number;
  yStartNorm: number;
  yDriftNorm: number;
  color: GothicDiamondColor;
}

interface BurstBat {
  bornAt: number;
  lifeMs: number;
  xStartNorm: number;
  xDriftNorm: number;
  yStartNorm: number;
  yDriftNorm: number;
  flapOffsetSec: number;
}

function drawGothicBat(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  wingsUp: boolean,
  alpha: number,
): void {
  if (alpha <= 0.03) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
  ctx.fillStyle = '#3B2838';

  if (wingsUp) {
    // 展翼（7×5）：翼尖上扬
    ctx.fillRect(px + 2, py, 1, 1);
    ctx.fillRect(px + 4, py, 1, 1);
    ctx.fillRect(px, py + 1, 1, 1);
    ctx.fillRect(px + 2, py + 1, 3, 1);
    ctx.fillRect(px + 6, py + 1, 1, 1);
    ctx.fillRect(px, py + 2, 7, 2);
    ctx.fillRect(px + 1, py + 4, 1, 1);
    ctx.fillRect(px + 3, py + 4, 1, 1);
    ctx.fillRect(px + 5, py + 4, 1, 1);
  } else {
    // 收翼（7×5）：翼尖下垂
    ctx.fillRect(px + 2, py, 1, 1);
    ctx.fillRect(px + 4, py, 1, 1);
    ctx.fillRect(px + 2, py + 1, 3, 1);
    ctx.fillRect(px + 1, py + 2, 5, 1);
    ctx.fillRect(px, py + 3, 7, 1);
    ctx.fillRect(px, py + 4, 1, 1);
    ctx.fillRect(px + 2, py + 4, 3, 1);
    ctx.fillRect(px + 6, py + 4, 1, 1);
  }

  // 1px 绯红双目
  ctx.fillStyle = '#E04368';
  ctx.fillRect(px + 2, py + 2, 1, 1);
  ctx.fillRect(px + 4, py + 2, 1, 1);
  ctx.restore();
}

function drawGothicDiamond(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  color: GothicDiamondColor,
  alpha: number,
): void {
  if (alpha <= 0.03) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));

  // 1px 深李子棕 #3B2838 暗描边（5×5 外圈）
  ctx.fillStyle = '#3B2838';
  ctx.fillRect(px + 2, py, 1, 1);
  ctx.fillRect(px + 1, py + 1, 1, 1);
  ctx.fillRect(px + 3, py + 1, 1, 1);
  ctx.fillRect(px, py + 2, 1, 1);
  ctx.fillRect(px + 4, py + 2, 1, 1);
  ctx.fillRect(px + 1, py + 3, 1, 1);
  ctx.fillRect(px + 3, py + 3, 1, 1);
  ctx.fillRect(px + 2, py + 4, 1, 1);

  // 内部高对比绯红/香槟金填充
  ctx.fillStyle = color;
  ctx.fillRect(px + 2, py + 1, 1, 1);
  ctx.fillRect(px + 1, py + 2, 1, 1);
  ctx.fillRect(px + 3, py + 2, 1, 1);
  ctx.fillRect(px + 2, py + 3, 1, 1);

  // 中心 1px 晶面高光
  ctx.fillStyle = color === '#D9385A' ? '#FFD6E0' : '#FFF8DC';
  ctx.fillRect(px + 2, py + 2, 1, 1);
  ctx.restore();
}

function drawMoonDew(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  size: 2 | 3,
  alpha: number,
): void {
  if (alpha <= 0.03) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));

  if (size === 2) {
    // 2x2 像素小水滴：冰月蓝 #7AA7E0 / #5B8FD9 + 左上珍珠白 #FFFFFF 高光点
    ctx.fillStyle = '#7AA7E0';
    ctx.fillRect(px + 1, py, 1, 1);
    ctx.fillRect(px, py + 1, 1, 1);
    ctx.fillStyle = '#5B8FD9';
    ctx.fillRect(px + 1, py + 1, 1, 1);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(px, py, 1, 1);
    ctx.restore();
    return;
  }

  // 3x3 像素水滴：上部 #7AA7E0、下部 #5B8FD9 + 中心珍珠白 #FFFFFF 高光点
  ctx.fillStyle = '#7AA7E0';
  ctx.fillRect(px + 1, py, 1, 1);
  ctx.fillRect(px, py + 1, 1, 1);
  ctx.fillRect(px + 2, py + 1, 1, 1);
  ctx.fillStyle = '#5B8FD9';
  ctx.fillRect(px, py + 2, 3, 1);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(px + 1, py + 1, 1, 1);
  ctx.restore();
}

interface WhaleBubbleSeed {
  xNorm: number;
  yStartNorm: number;
  yEndNorm: number;
  radius: 2 | 3;
  cycleSec: number;
  phaseOffset: number;
  swayCycles: number;
  swayPhase: number;
}

/** 分布在角色左右外侧的 5 颗空心海盐蓝像素大泡泡（严格避开脸部与躯干，接近顶部自然消散重生） */
const WHALE_BUBBLE_SEEDS: readonly WhaleBubbleSeed[] = [
  { xNorm: 0.08, yStartNorm: 0.84, yEndNorm: 0.14, radius: 3, cycleSec: 7.4, phaseOffset: 0.0, swayCycles: 1.5, swayPhase: 0.3 },
  { xNorm: 0.15, yStartNorm: 0.78, yEndNorm: 0.2, radius: 2, cycleSec: 6.8, phaseOffset: 0.24, swayCycles: 1.0, swayPhase: 1.9 },
  { xNorm: 0.86, yStartNorm: 0.82, yEndNorm: 0.16, radius: 3, cycleSec: 7.9, phaseOffset: 0.45, swayCycles: 1.5, swayPhase: 3.1 },
  { xNorm: 0.92, yStartNorm: 0.88, yEndNorm: 0.22, radius: 2, cycleSec: 7.1, phaseOffset: 0.67, swayCycles: 1.0, swayPhase: 0.9 },
  { xNorm: 0.11, yStartNorm: 0.9, yEndNorm: 0.28, radius: 2, cycleSec: 8.2, phaseOffset: 0.84, swayCycles: 1.5, swayPhase: 2.4 },
];

interface WhaleSteamSeed {
  xNorm: number;
  yStartNorm: number;
  yEndNorm: number;
  cycleSec: number;
  phaseOffset: number;
  swayPhase: number;
}

/** 胸前饭碗上方缓慢升起的柔和 16-bit 米白像素饭香热气（严格低于下颌，绝不遮挡脸部） */
const WHALE_STEAM_SEEDS: readonly WhaleSteamSeed[] = [
  { xNorm: 0.48, yStartNorm: 0.56, yEndNorm: 0.495, cycleSec: 3.6, phaseOffset: 0.0, swayPhase: 0.4 },
  { xNorm: 0.515, yStartNorm: 0.555, yEndNorm: 0.49, cycleSec: 4.1, phaseOffset: 0.34, swayPhase: 2.2 },
  { xNorm: 0.54, yStartNorm: 0.56, yEndNorm: 0.5, cycleSec: 3.8, phaseOffset: 0.68, swayPhase: 4.0 },
];

interface BurstWhaleBubble {
  bornAt: number;
  lifeMs: number;
  xStartNorm: number;
  xDriftNorm: number;
  yStartNorm: number;
  yDriftNorm: number;
  radius: 2 | 3;
}

function drawWhaleBubble(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  alpha: number,
): void {
  if (alpha <= 0.03) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
  ctx.fillStyle = '#62A8E5';
  const steps = Math.max(12, r * 8);
  const seen = new Set<number>();
  for (let i = 0; i < steps; i += 1) {
    const ang = (i / steps) * Math.PI * 2;
    const ix = Math.round(cx + Math.cos(ang) * r);
    const iy = Math.round(cy + Math.sin(ang) * r);
    const key = iy * 512 + ix;
    if (seen.has(key)) continue;
    seen.add(key);
    ctx.fillRect(ix, iy, 1, 1);
  }
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(Math.round(cx - r * 0.45), Math.round(cy - r * 0.45), 1, 1);
  ctx.restore();
}

function drawRiceSteam(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  alpha: number,
): void {
  if (alpha <= 0.03) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
  ctx.fillStyle = '#FFFDF7';
  ctx.fillRect(px, py, 1, 1);
  ctx.fillRect(px + 1, py - 1, 1, 1);
  ctx.fillStyle = '#F2EFE6';
  ctx.fillRect(px, py - 1, 1, 1);
  ctx.restore();
}

function drawCaughtSweatDrop(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  alpha: number,
): void {
  if (alpha <= 0.03) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
  ctx.fillStyle = '#2B334E';
  ctx.fillRect(px, py - 1, 1, 1);
  ctx.fillRect(px - 1, py + 3, 3, 1);
  ctx.fillStyle = '#7CC4FA';
  ctx.fillRect(px, py, 1, 1);
  ctx.fillRect(px - 1, py + 1, 3, 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(px, py + 1, 1, 1);
  ctx.restore();
}

function drawCaughtExclamation(
  ctx: CanvasRenderingContext2D,
  px: number,
  py: number,
  alpha: number,
): void {
  if (alpha <= 0.03) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, alpha));
  ctx.fillStyle = '#2B334E';
  ctx.fillRect(px - 1, py - 1, 4, 7);
  ctx.fillRect(px - 1, py + 7, 4, 4);
  ctx.fillStyle = '#FF6B5B';
  ctx.fillRect(px, py, 2, 5);
  ctx.fillRect(px, py + 8, 2, 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(px, py, 1, 2);
  ctx.restore();
}

const PixelSparkleCanvas = memo(function PixelSparkleCanvas({
  gridSize,
  phase,
  ambientFx = 'star-twinkle',
  petalBurstSeq = 0,
  diamondBurstSeq = 0,
  caughtBurstSeq = 0,
}: {
  gridSize: number;
  phase: PixelHybridPhase;
  ambientFx?: PixelHybridAmbientFx;
  petalBurstSeq?: number;
  diamondBurstSeq?: number;
  caughtBurstSeq?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const phaseRef = useRef<PixelHybridPhase>(phase);
  const enterStartRef = useRef<number>(performance.now());
  const idleStartRef = useRef<number>(performance.now());
  const leaveStartRef = useRef<number>(0);
  const frozenElapsedRef = useRef<number>(0);
  const burstPetalsRef = useRef<BurstPetal[]>([]);
  const burstDiamondsRef = useRef<BurstDiamond[]>([]);
  const burstBatsRef = useRef<BurstBat[]>([]);
  const burstWhaleBubblesRef = useRef<BurstWhaleBubble[]>([]);
  const caughtBurstStartRef = useRef<number>(0);
  const rafRef = useRef<number | null>(null);
  const lastDrawRef = useRef<number>(0);
  const startTimeRef = useRef<number>(performance.now());

  useEffect(() => {
    if (petalBurstSeq <= 0) return;
    const now = performance.now();
    const presets: readonly Omit<BurstPetal, 'bornAt'>[] = [
      { lifeMs: 2200, xStartNorm: 0.22, xDriftNorm: -0.1, yStartNorm: 0.24, yEndNorm: 0.72, size: 3, color: '#D97742', swayPhase: 0.4 },
      { lifeMs: 2400, xStartNorm: 0.8, xDriftNorm: -0.09, yStartNorm: 0.2, yEndNorm: 0.76, size: 2, color: '#F2C17D', swayPhase: 2.1 },
      { lifeMs: 2100, xStartNorm: 0.76, xDriftNorm: -0.11, yStartNorm: 0.34, yEndNorm: 0.82, size: 3, color: '#D97742', swayPhase: 3.9 },
    ];
    burstPetalsRef.current = [
      ...burstPetalsRef.current.filter((p) => now - p.bornAt < p.lifeMs).slice(-6),
      ...presets.map((p) => ({ ...p, bornAt: now })),
    ];
  }, [petalBurstSeq]);

  useEffect(() => {
    if (diamondBurstSeq <= 0) return;
    const now = performance.now();
    const presets: readonly Omit<BurstDiamond, 'bornAt'>[] = [
      { lifeMs: 1050, xStartNorm: 0.2, xDriftNorm: -0.08, yStartNorm: 0.26, yDriftNorm: -0.09, color: '#D9385A' },
      { lifeMs: 1120, xStartNorm: 0.16, xDriftNorm: -0.09, yStartNorm: 0.35, yDriftNorm: -0.04, color: '#EBC475' },
      { lifeMs: 1080, xStartNorm: 0.8, xDriftNorm: 0.08, yStartNorm: 0.24, yDriftNorm: -0.1, color: '#EBC475' },
      { lifeMs: 1160, xStartNorm: 0.84, xDriftNorm: 0.09, yStartNorm: 0.33, yDriftNorm: -0.05, color: '#D9385A' },
      { lifeMs: 1000, xStartNorm: 0.77, xDriftNorm: 0.06, yStartNorm: 0.19, yDriftNorm: -0.08, color: '#D9385A' },
    ];
    burstDiamondsRef.current = [
      ...burstDiamondsRef.current.filter((d) => now - d.bornAt < d.lifeMs).slice(-5),
      ...presets.map((d) => ({ ...d, bornAt: now })),
    ];
    const batPresets: readonly Omit<BurstBat, 'bornAt'>[] = [
      { lifeMs: 1150, xStartNorm: 0.19, xDriftNorm: -0.1, yStartNorm: 0.22, yDriftNorm: -0.1, flapOffsetSec: 0.0 },
      { lifeMs: 1200, xStartNorm: 0.76, xDriftNorm: 0.1, yStartNorm: 0.2, yDriftNorm: -0.11, flapOffsetSec: 0.14 },
    ];
    burstBatsRef.current = [
      ...burstBatsRef.current.filter((b) => now - b.bornAt < b.lifeMs).slice(-2),
      ...batPresets.map((b) => ({ ...b, bornAt: now })),
    ];
  }, [diamondBurstSeq]);

  useEffect(() => {
    if (caughtBurstSeq <= 0) return;
    const now = performance.now();
    caughtBurstStartRef.current = now;
    const bubblePresets: readonly Omit<BurstWhaleBubble, 'bornAt'>[] = [
      { lifeMs: 1120, xStartNorm: 0.19, xDriftNorm: -0.09, yStartNorm: 0.36, yDriftNorm: -0.18, radius: 3 },
      { lifeMs: 1050, xStartNorm: 0.15, xDriftNorm: -0.07, yStartNorm: 0.48, yDriftNorm: -0.15, radius: 2 },
      { lifeMs: 1180, xStartNorm: 0.81, xDriftNorm: 0.09, yStartNorm: 0.34, yDriftNorm: -0.19, radius: 3 },
      { lifeMs: 1080, xStartNorm: 0.84, xDriftNorm: 0.08, yStartNorm: 0.46, yDriftNorm: -0.16, radius: 2 },
      { lifeMs: 1150, xStartNorm: 0.78, xDriftNorm: 0.07, yStartNorm: 0.25, yDriftNorm: -0.14, radius: 2 },
    ];
    burstWhaleBubblesRef.current = [
      ...burstWhaleBubblesRef.current.filter((b) => now - b.bornAt < b.lifeMs).slice(-5),
      ...bubblePresets.map((b) => ({ ...b, bornAt: now })),
    ];
  }, [caughtBurstSeq]);

  useEffect(() => {
    const prev = phaseRef.current;
    phaseRef.current = phase;
    const now = performance.now();
    if (phase === 'enter' && prev !== 'enter') {
      enterStartRef.current = now;
    } else if (phase === 'idle' && prev !== 'idle') {
      idleStartRef.current = now;
    } else if (phase === 'leave' && prev !== 'leave') {
      leaveStartRef.current = now;
      frozenElapsedRef.current = (now - startTimeRef.current) / 1000;
    }
  }, [phase]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    ctx.imageSmoothingEnabled = false;
    const scale = gridSize / 80;
    const reduced = isReducedMotionEnabled(canvas);
    const isMoonDew = ambientFx === 'moon-dew';
    const isAutumnPetals = ambientFx === 'autumn-petals';
    const isGothicDiamonds = ambientFx === 'gothic-diamonds';
    const isWhaleBubbles = ambientFx === 'whale-bubbles';

    const stopRaf = () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    const drawBurstPetals = (now: number, masterAlpha: number) => {
      if (burstPetalsRef.current.length === 0) return;
      const alive: BurstPetal[] = [];
      for (const bp of burstPetalsRef.current) {
        const p = (now - bp.bornAt) / bp.lifeMs;
        if (p < 0 || p >= 1) continue;
        alive.push(bp);
        const yNorm = bp.yStartNorm + (bp.yEndNorm - bp.yStartNorm) * p;
        const xNorm = bp.xStartNorm + bp.xDriftNorm * p;
        const sway = Math.round(Math.sin(p * Math.PI * 3 + bp.swayPhase));
        const px = Math.max(1, Math.min(gridSize - bp.size - 1, Math.round(xNorm * gridSize) + sway));
        const py = Math.max(1, Math.min(gridSize - bp.size - 1, Math.round(yNorm * (gridSize - 4))));
        const fadeIn = p < 0.14 ? p / 0.14 : 1;
        const fadeOut = p > 0.65 ? Math.max(0, (1 - p) / 0.35) : 1;
        drawAutumnPetal(ctx, px, py, bp.size, bp.color, masterAlpha * fadeIn * fadeOut * 0.95);
      }
      burstPetalsRef.current = alive;
    };

    const drawBurstDiamonds = (now: number, masterAlpha: number) => {
      if (burstDiamondsRef.current.length === 0) return;
      const alive: BurstDiamond[] = [];
      for (const bd of burstDiamondsRef.current) {
        const p = (now - bd.bornAt) / bd.lifeMs;
        if (p < 0 || p >= 1) continue;
        alive.push(bd);
        const eased = 1 - (1 - p) * (1 - p);
        const px = Math.max(1, Math.min(gridSize - 6, Math.round((bd.xStartNorm + bd.xDriftNorm * eased) * gridSize)));
        const py = Math.max(1, Math.min(gridSize - 6, Math.round((bd.yStartNorm + bd.yDriftNorm * eased) * gridSize)));
        const fadeIn = p < 0.14 ? p / 0.14 : 1;
        const fadeOut = p > 0.55 ? Math.max(0, (1 - p) / 0.45) : 1;
        drawGothicDiamond(ctx, px, py, bd.color, masterAlpha * fadeIn * fadeOut * 0.96);
      }
      burstDiamondsRef.current = alive;
    };

    const drawBurstBats = (now: number, masterAlpha: number) => {
      if (burstBatsRef.current.length === 0) return;
      const alive: BurstBat[] = [];
      for (const bb of burstBatsRef.current) {
        const ageMs = now - bb.bornAt;
        const p = ageMs / bb.lifeMs;
        if (p < 0 || p >= 1) continue;
        alive.push(bb);
        const eased = 1 - (1 - p) * (1 - p);
        const bx = Math.max(1, Math.min(gridSize - 8, Math.round((bb.xStartNorm + bb.xDriftNorm * eased) * gridSize)));
        const by = Math.max(1, Math.min(gridSize - 6, Math.round((bb.yStartNorm + bb.yDriftNorm * eased) * gridSize)));
        const wingsUp = Math.floor((ageMs / 1000 + bb.flapOffsetSec) / 0.24) % 2 === 0;
        const fadeIn = p < 0.12 ? p / 0.12 : 1;
        const fadeOut = p > 0.58 ? Math.max(0, (1 - p) / 0.42) : 1;
        drawGothicBat(ctx, bx, by, wingsUp, masterAlpha * fadeIn * fadeOut * 0.96);
      }
      burstBatsRef.current = alive;
    };

    const drawCaughtBurst = (now: number, masterAlpha: number) => {
      const burstAge = now - caughtBurstStartRef.current;
      if (caughtBurstStartRef.current > 0 && burstAge >= 0 && burstAge < 1150) {
        const p = burstAge / 1150;
        const headX = Math.round(0.49 * gridSize);
        const headY = Math.max(4, Math.round(0.06 * gridSize));
        if (p < 0.82) {
          const popP = Math.min(1, p / 0.16);
          const popDy = Math.round((1 - (1 - popP) * (1 - popP)) * 3 - 3);
          const bangAlpha = p < 0.56 ? Math.min(1, p / 0.1) : Math.max(0, (0.82 - p) / 0.26);
          drawCaughtExclamation(ctx, headX, headY + popDy, masterAlpha * bangAlpha);
        }
        if (p > 0.05 && p < 0.72) {
          const sp = (p - 0.05) / 0.67;
          const eased = 1 - (1 - sp) * (1 - sp);
          const sAlpha = sp > 0.6 ? (1 - sp) / 0.4 : 1;
          for (const dir of [-1, 1] as const) {
            const sx = Math.max(2, Math.min(gridSize - 3, Math.round(headX + dir * (12 + eased * 7))));
            const sy = Math.max(3, Math.round(headY + 5 - Math.sin(sp * Math.PI) * 4 + eased * 2));
            drawCaughtSweatDrop(ctx, sx, sy, masterAlpha * sAlpha * 0.95);
          }
        }
      }

      if (burstWhaleBubblesRef.current.length === 0) return;
      const alive: BurstWhaleBubble[] = [];
      for (const bb of burstWhaleBubblesRef.current) {
        const p = (now - bb.bornAt) / bb.lifeMs;
        if (p < 0 || p >= 1) continue;
        alive.push(bb);
        const eased = 1 - (1 - p) * (1 - p);
        const bx = Math.max(4, Math.min(gridSize - 5, Math.round((bb.xStartNorm + bb.xDriftNorm * eased) * gridSize)));
        const by = Math.max(4, Math.min(gridSize - 5, Math.round((bb.yStartNorm + bb.yDriftNorm * eased) * gridSize)));
        const fadeIn = p < 0.14 ? p / 0.14 : 1;
        const fadeOut = p > 0.62 ? Math.max(0, (1 - p) / 0.38) : 1;
        drawWhaleBubble(ctx, bx, by, bb.radius, masterAlpha * fadeIn * fadeOut * 0.94);
      }
      burstWhaleBubblesRef.current = alive;
    };

    const renderFrame = (now: number) => {
      const currentPhase = phaseRef.current;
      ctx.clearRect(0, 0, gridSize, gridSize);

      if (isWhaleBubbles) {
        if (reduced) {
          if (currentPhase === 'idle') {
            WHALE_BUBBLE_SEEDS.forEach((seed, idx) => {
              const bx = Math.max(4, Math.min(gridSize - 5, Math.round(seed.xNorm * gridSize)));
              const by = Math.round((0.3 + (idx % 3) * 0.18) * gridSize);
              drawWhaleBubble(ctx, bx, by, seed.radius, 0.82);
            });
          }
          return;
        }

        const isLeave = currentPhase === 'leave';
        let masterAlpha = 1;
        if (isLeave) {
          const leaveAgeMs = Math.max(0, now - leaveStartRef.current);
          if (leaveAgeMs >= MOON_DEW_LEAVE_FADE_MS) {
            burstWhaleBubblesRef.current = [];
            caughtBurstStartRef.current = 0;
            ctx.clearRect(0, 0, gridSize, gridSize);
            stopRaf();
            return;
          }
          masterAlpha = 1 - leaveAgeMs / MOON_DEW_LEAVE_FADE_MS;
        }

        if (currentPhase !== 'enter') {
          const elapsedSec = (now - startTimeRef.current) / 1000;
          const idleGlow = currentPhase === 'idle' ? Math.min(1, (now - idleStartRef.current) / 420) : 1;

          // 胸前饭碗上方柔和的 16-bit 米白像素饭香热气
          for (let i = 0; i < WHALE_STEAM_SEEDS.length; i += 1) {
            const st = WHALE_STEAM_SEEDS[i];
            const p = (elapsedSec / st.cycleSec + st.phaseOffset) % 1;
            const yNorm = st.yStartNorm + (st.yEndNorm - st.yStartNorm) * p;
            const sway = Math.round(Math.sin(p * Math.PI * 2 + st.swayPhase));
            const sx = Math.round(st.xNorm * gridSize) + sway;
            const sy = Math.round(yNorm * gridSize);
            const fadeIn = p < 0.2 ? p / 0.2 : 1;
            const fadeOut = p > 0.65 ? Math.max(0, (1 - p) / 0.35) : 1;
            drawRiceSteam(ctx, sx, sy, masterAlpha * idleGlow * fadeIn * fadeOut * 0.68);
          }

          // 左右外侧缓慢上浮的空心海盐蓝像素大泡泡
          for (let i = 0; i < WHALE_BUBBLE_SEEDS.length; i += 1) {
            const seed = WHALE_BUBBLE_SEEDS[i];
            const p = (elapsedSec / seed.cycleSec + seed.phaseOffset) % 1;
            const yNorm = seed.yStartNorm + (seed.yEndNorm - seed.yStartNorm) * p;
            const sway = Math.round(Math.sin(p * Math.PI * 2 * seed.swayCycles + seed.swayPhase));
            const bx = Math.max(4, Math.min(gridSize - 5, Math.round(seed.xNorm * gridSize) + sway));
            const by = Math.max(4, Math.min(gridSize - 5, Math.round(yNorm * gridSize)));
            const fadeIn = p < 0.16 ? p / 0.16 : 1;
            const fadeOut = p > 0.74 ? Math.max(0, (1 - p) / 0.26) : 1;
            drawWhaleBubble(ctx, bx, by, seed.radius, masterAlpha * idleGlow * fadeIn * fadeOut * 0.9);
          }
        }
        drawCaughtBurst(now, masterAlpha);
        return;
      }

      if (isGothicDiamonds) {
        if (reduced) {
          if (currentPhase === 'idle') {
            GOTHIC_BAT_SEEDS.forEach((bat) => {
              const bx = Math.max(1, Math.min(gridSize - 8, Math.round(bat.xNorm * gridSize)));
              const by = Math.max(1, Math.min(gridSize - 6, Math.round(bat.yNorm * gridSize)));
              drawGothicBat(ctx, bx, by, true, 0.92);
            });
            GOTHIC_DIAMOND_SEEDS.forEach((seed) => {
              const px = Math.max(1, Math.min(gridSize - 6, Math.round(seed.xNorm * gridSize)));
              const py = Math.max(1, Math.min(gridSize - 6, Math.round(seed.yNorm * gridSize)));
              drawGothicDiamond(ctx, px, py, seed.color, 0.9);
            });
          }
          return;
        }

        const isLeave = currentPhase === 'leave';
        let masterAlpha = 1;
        if (isLeave) {
          const leaveAgeMs = Math.max(0, now - leaveStartRef.current);
          if (leaveAgeMs >= MOON_DEW_LEAVE_FADE_MS) {
            burstDiamondsRef.current = [];
            burstBatsRef.current = [];
            ctx.clearRect(0, 0, gridSize, gridSize);
            stopRaf();
            return;
          }
          masterAlpha = 1 - leaveAgeMs / MOON_DEW_LEAVE_FADE_MS;
        }

        if (currentPhase !== 'enter') {
          const elapsedSec = (now - startTimeRef.current) / 1000;
          const idleGlow = currentPhase === 'idle' ? Math.min(1, (now - idleStartRef.current) / 400) : 1;

          for (let i = 0; i < GOTHIC_BAT_SEEDS.length; i += 1) {
            const bat = GOTHIC_BAT_SEEDS[i];
            const wingsUp = Math.floor((elapsedSec + bat.flapOffsetSec) / 0.7) % 2 === 0;
            const hoverDy = Math.round(Math.sin((elapsedSec / bat.hoverSec) * Math.PI * 2 + bat.hoverPhase) * 1.5);
            const bx = Math.max(1, Math.min(gridSize - 8, Math.round(bat.xNorm * gridSize)));
            const by = Math.max(1, Math.min(gridSize - 6, Math.round(bat.yNorm * gridSize) + hoverDy));
            drawGothicBat(ctx, bx, by, wingsUp, masterAlpha * idleGlow * 0.96);
          }

          for (let i = 0; i < GOTHIC_DIAMOND_SEEDS.length; i += 1) {
            const seed = GOTHIC_DIAMOND_SEEDS[i];
            const wave = Math.sin((elapsedSec / seed.periodSec) * Math.PI * 2 + seed.phaseOffset);
            const pulse = 0.5 + 0.5 * wave;
            const dy = Math.round(Math.sin((elapsedSec / 3.2) * Math.PI * 2 + seed.floatPhase));
            const px = Math.max(1, Math.min(gridSize - 6, Math.round(seed.xNorm * gridSize)));
            const py = Math.max(1, Math.min(gridSize - 6, Math.round(seed.yNorm * gridSize) + dy));
            const alpha = masterAlpha * idleGlow * (0.42 + 0.56 * pulse);
            drawGothicDiamond(ctx, px, py, seed.color, alpha);
          }
        }
        drawBurstDiamonds(now, masterAlpha);
        drawBurstBats(now, masterAlpha);
        return;
      }

      if (isAutumnPetals) {
        if (reduced) {
          if (currentPhase === 'idle') {
            AUTUMN_PETAL_SEEDS.forEach((seed, idx) => {
              const py = Math.round((0.26 + (idx % 3) * 0.2) * (gridSize - 4));
              const px = Math.max(1, Math.min(gridSize - seed.size - 1, Math.round(seed.xStartNorm * gridSize)));
              drawAutumnPetal(ctx, px, py, seed.size, seed.color, 0.85);
            });
          }
          return;
        }

        const isLeave = currentPhase === 'leave';
        let masterAlpha = 1;
        if (isLeave) {
          const leaveAgeMs = Math.max(0, now - leaveStartRef.current);
          if (leaveAgeMs >= MOON_DEW_LEAVE_FADE_MS) {
            burstPetalsRef.current = [];
            ctx.clearRect(0, 0, gridSize, gridSize);
            stopRaf();
            return;
          }
          masterAlpha = 1 - leaveAgeMs / MOON_DEW_LEAVE_FADE_MS;
        }

        if (currentPhase !== 'enter') {
          const elapsedSec = (now - startTimeRef.current) / 1000;
          const idleGlow = currentPhase === 'idle' ? Math.min(1, (now - idleStartRef.current) / 450) : 1;
          for (let i = 0; i < AUTUMN_PETAL_SEEDS.length; i += 1) {
            const seed = AUTUMN_PETAL_SEEDS[i];
            const p = (elapsedSec / seed.cycleSec + seed.phaseOffset) % 1;
            const yNorm = seed.yStartNorm + (seed.yEndNorm - seed.yStartNorm) * p;
            const xNorm = seed.xStartNorm + seed.xDriftNorm * p;
            const sway = Math.round(Math.sin(p * Math.PI * 2 * seed.swayCycles + seed.swayPhase));
            const px = Math.max(1, Math.min(gridSize - seed.size - 1, Math.round(xNorm * gridSize) + sway));
            const py = Math.max(1, Math.min(gridSize - seed.size - 1, Math.round(yNorm * (gridSize - 4))));

            const fadeIn = p < 0.16 ? p / 0.16 : 1;
            const fadeOut = p > 0.74 ? Math.max(0, (1 - p) / 0.26) : 1;
            const alpha = masterAlpha * idleGlow * fadeIn * fadeOut * 0.92;
            drawAutumnPetal(ctx, px, py, seed.size, seed.color, alpha);
          }
        }
        drawBurstPetals(now, masterAlpha);
        return;
      }

      if (isMoonDew) {
        if (currentPhase === 'enter') {
          return;
        }
        if (reduced) {
          if (currentPhase === 'idle') {
            MOON_DEW_SEEDS.forEach((seed, idx) => {
              const py = Math.round((0.36 + (idx % 3) * 0.16) * (gridSize - 4));
              const px = Math.max(1, Math.min(gridSize - seed.size - 1, Math.round(seed.xNorm * gridSize)));
              drawMoonDew(ctx, px, py, seed.size, 0.8);
            });
          }
          return;
        }

        const isLeave = currentPhase === 'leave';
        const elapsedSec = (now - startTimeRef.current) / 1000;
        let masterAlpha = 1;
        if (isLeave) {
          const leaveAgeMs = Math.max(0, now - leaveStartRef.current);
          if (leaveAgeMs >= MOON_DEW_LEAVE_FADE_MS) {
            ctx.clearRect(0, 0, gridSize, gridSize);
            stopRaf();
            return;
          }
          masterAlpha = 1 - leaveAgeMs / MOON_DEW_LEAVE_FADE_MS;
        }

        const idleGlow = currentPhase === 'idle' ? Math.min(1, (now - idleStartRef.current) / 400) : 1;

        for (let i = 0; i < MOON_DEW_SEEDS.length; i += 1) {
          const seed = MOON_DEW_SEEDS[i];
          const p = (elapsedSec / seed.cycleSec + seed.phaseOffset) % 1;
          const yNorm = seed.yStartNorm + (seed.yEndNorm - seed.yStartNorm) * p;
          const py = Math.max(1, Math.min(gridSize - seed.size - 1, Math.round(yNorm * (gridSize - 4))));
          const sway = Math.round(Math.sin(p * Math.PI * 2 * seed.swayCycles + seed.swayPhase));
          const px = Math.max(1, Math.min(gridSize - seed.size - 1, Math.round(seed.xNorm * gridSize) + sway));

          const fadeIn = p < 0.16 ? p / 0.16 : 1;
          const fadeOut = p > 0.76 ? Math.max(0, (1 - p) / 0.24) : 1;
          const alpha = masterAlpha * idleGlow * fadeIn * fadeOut * 0.92;
          drawMoonDew(ctx, px, py, seed.size, alpha);
        }
        return;
      }

      if (reduced) {
        if (currentPhase === 'leave') {
          PIXEL_SPARKLE_SEEDS.forEach((seed, idx) => {
            const px = Math.round(seed.bx * scale);
            const py = Math.round(seed.by * scale);
            const palette = LEAVE_SPARKLE_PALETTES[seed.paletteIndex];
            drawCrossStar(ctx, px, py, idx % 2 === 0 ? 1 : 0, palette, 0.72);
          });
        } else {
          PIXEL_SPARKLE_SEEDS.forEach((seed, idx) => {
            const px = Math.round(seed.bx * scale);
            const py = Math.round(seed.by * scale);
            const palette = SPARKLE_PALETTES[seed.paletteIndex];
            drawCrossStar(ctx, px, py, idx % 2 === 0 ? 2 : 1, palette, 0.9);
          });
        }
        return;
      }

      let masterAlpha = 1;
      let elapsedSec = (now - startTimeRef.current) / 1000;
      let leaveAgeMs = 0;
      const isLeave = currentPhase === 'leave';

      if (isLeave) {
        elapsedSec = frozenElapsedRef.current;
        leaveAgeMs = Math.max(0, now - leaveStartRef.current);
        if (leaveAgeMs >= LEAVE_FADE_END_MS) {
          ctx.clearRect(0, 0, gridSize, gridSize);
          stopRaf();
          return;
        }
        if (leaveAgeMs <= LEAVE_HOLD_MS) {
          masterAlpha = 0.92 - (leaveAgeMs / LEAVE_HOLD_MS) * 0.24;
        } else {
          const fadeProgress = (leaveAgeMs - LEAVE_HOLD_MS) / (LEAVE_FADE_END_MS - LEAVE_HOLD_MS);
          masterAlpha = 0.68 * (1 - fadeProgress);
        }
      }

      const activePalettes = isLeave ? LEAVE_SPARKLE_PALETTES : SPARKLE_PALETTES;
      const leaveAgeSec = leaveAgeMs / 1000;
      const enterGlow = currentPhase === 'enter' ? Math.min(1, (now - enterStartRef.current) / 280) : 1;

      for (let i = 0; i < PIXEL_SPARKLE_SEEDS.length; i += 1) {
        const seed = PIXEL_SPARKLE_SEEDS[i];
        const palette = activePalettes[seed.paletteIndex];
        const px = Math.max(2, Math.min(gridSize - 3, Math.round(seed.bx * scale)));
        const py = Math.max(2, Math.min(gridSize - 3, Math.round(seed.by * scale)));

        let stage: number;
        let starAlpha: number;
        if (isLeave) {
          const slowTick = Math.floor(leaveAgeSec * 2.2 + seed.phaseOffset) % 4;
          stage = slowTick === 1 || slowTick === 2 ? 1 : 0;
          const pulse = 0.55 + 0.45 * Math.sin(leaveAgeSec * 3.0 + seed.phaseOffset);
          starAlpha = masterAlpha * pulse;
        } else {
          // 原地周期性像素闪烁与星芒微扩（周期 1.4~2.6s），错开相位
          const wave = Math.sin((elapsedSec / seed.periodSec) * Math.PI * 2 + seed.phaseOffset);
          const pulse = 0.5 + 0.5 * wave;
          stage = pulse > 0.72 ? 2 : pulse > 0.3 ? 1 : 0;
          starAlpha = masterAlpha * enterGlow * (0.22 + 0.78 * pulse);
        }

        drawCrossStar(ctx, px, py, stage, palette, starAlpha);
      }
    };

    if (reduced) {
      renderFrame(performance.now());
      return stopRaf;
    }

    const leaveLimitMs =
      isMoonDew || isAutumnPetals || isGothicDiamonds || isWhaleBubbles
        ? MOON_DEW_LEAVE_FADE_MS + 40
        : LEAVE_FADE_END_MS + 40;
    const tick = (now: number) => {
      if (document.hidden) {
        stopRaf();
        return;
      }
      if (now - lastDrawRef.current >= 64) {
        lastDrawRef.current = now;
        renderFrame(now);
      }
      if (phaseRef.current !== 'leave' || performance.now() - leaveStartRef.current < leaveLimitMs) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        stopRaf();
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopRaf();
      } else if (rafRef.current === null) {
        renderFrame(performance.now());
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    renderFrame(performance.now());
    if (!document.hidden) {
      rafRef.current = requestAnimationFrame(tick);
    }
    return () => {
      stopRaf();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [ambientFx, gridSize, phase]);

  return (
    <canvas
      ref={canvasRef}
      width={gridSize}
      height={gridSize}
      className="portrait__pixel-layer portrait__pixel-layer--sparkle"
      style={{ imageRendering: 'pixelated' }}
      aria-hidden="true"
    />
  );
});

interface StaticStageActorProps {
  actor: StageActorSpec;
  playEnterOnMount: boolean;
  boundsTick: number;
  leaveRunSeq: number;
  getShadowEl?: (uid: number) => HTMLDivElement | null;
  onLeaveHoldComplete?: (runSeq: number) => void;
  onPortraitTap?: () => void;
  onLeaveDone: (uid: number) => void;
}

const StaticStageActor = memo(function StaticStageActor({
  actor,
  playEnterOnMount,
  boundsTick: _boundsTick,
  leaveRunSeq,
  getShadowEl,
  onLeaveHoldComplete,
  onPortraitTap,
  onLeaveDone,
}: StaticStageActorProps) {
  const layerRef = useRef<HTMLDivElement>(null);
  const breathRef = useRef<HTMLDivElement>(null);
  const baseImgRef = useRef<HTMLImageElement>(null);
  const enterImgRef = useRef<HTMLImageElement>(null);
  const leaveImgRef = useRef<HTMLImageElement>(null);
  const activeTlRef = useRef<gsap.core.Timeline | null>(null);
  const idleTlRef = useRef<gsap.core.Timeline | null>(null);
  const pokeTlRef = useRef<gsap.core.Timeline | null>(null);
  const isPokingRef = useRef(false);
  const pokePopIdRef = useRef(0);
  const pokePopTimersRef = useRef<number[]>([]);
  const leaveRunRef = useRef(0);

  const [mainFailed, setMainFailed] = useState(false);
  const [enterFailed, setEnterFailed] = useState(false);
  const [leaveFailed, setLeaveFailed] = useState(false);
  const [blinkFailed, setBlinkFailed] = useState(false);
  const [isBlinking, setIsBlinking] = useState(false);
  const [isLiterarySmiling, setIsLiterarySmiling] = useState(false);
  const [isFoodieCaught, setIsFoodieCaught] = useState(false);
  const [petalBurstSeq, setPetalBurstSeq] = useState(0);
  const [diamondBurstSeq, setDiamondBurstSeq] = useState(0);
  const [caughtBurstSeq, setCaughtBurstSeq] = useState(0);
  const [pokePops, setPokePops] = useState<PokePopItem[]>([]);

  const isPixelHybrid = Boolean(actor.pixelHybrid?.enabled);
  const isRestrained = isPixelHybrid && actor.pixelHybrid?.motionStyle === 'restrained';
  const isLiterary = isPixelHybrid && actor.pixelHybrid?.motionStyle === 'literary';
  const isTsundere = isPixelHybrid && actor.pixelHybrid?.motionStyle === 'tsundere';
  const isFoodie = isPixelHybrid && actor.pixelHybrid?.motionStyle === 'foodie';
  const isCalmMotion = isRestrained || isLiterary;
  const pixelGridSize = Math.max(16, Math.round(actor.pixelHybrid?.gridSize ?? 80));
  const usePixelSnap = Boolean(isPixelHybrid && actor.pixelHybrid?.pixelSnap !== false);
  const sparkleEnabled = Boolean(isPixelHybrid && actor.pixelHybrid?.sparkleOverlay !== false);
  const pixelAmbientFx: PixelHybridAmbientFx = actor.pixelHybrid?.ambientFx ?? 'star-twinkle';
  const blinkSrc = isPixelHybrid ? (actor.blinkLayerSrc ?? null) : null;

  const [pixelPhase, setPixelPhase] = useState<PixelHybridPhase>(() =>
    actor.isInitial && !playEnterOnMount ? 'idle' : actor.enterSrc ? 'enter' : 'idle',
  );

  const clearPokeTimers = useCallback(() => {
    pokePopTimersRef.current.forEach((id) => window.clearTimeout(id));
    pokePopTimersRef.current = [];
  }, []);

  const killTimelines = useCallback(() => {
    if (activeTlRef.current) {
      activeTlRef.current.kill();
      activeTlRef.current = null;
    }
    if (idleTlRef.current) {
      idleTlRef.current.kill();
      idleTlRef.current = null;
    }
    if (pokeTlRef.current) {
      pokeTlRef.current.kill();
      pokeTlRef.current = null;
    }
    isPokingRef.current = false;
    setIsBlinking(false);
    setIsLiterarySmiling(false);
    setIsFoodieCaught(false);
    if (layerRef.current) gsap.killTweensOf(layerRef.current);
    if (baseImgRef.current) gsap.killTweensOf(baseImgRef.current);
    if (enterImgRef.current) gsap.killTweensOf(enterImgRef.current);
    if (leaveImgRef.current) gsap.killTweensOf(leaveImgRef.current);
    const shadowEl = getShadowEl?.(actor.uid);
    if (shadowEl) gsap.killTweensOf(shadowEl);
  }, [actor.uid, getShadowEl]);

  useEffect(
    () => () => {
      clearPokeTimers();
      killTimelines();
    },
    [clearPokeTimers, killTimelines],
  );

  // 独立内层常驻呼吸（与外层切入/点击动效完全解耦，彻底避免 GSAP 冲突或误杀）
  useEffect(() => {
    const breathEl = breathRef.current;
    if (!isPixelHybrid || !breathEl || mainFailed) return undefined;

    const shadowEl = getShadowEl?.(actor.uid) ?? null;
    gsap.killTweensOf(breathEl);
    gsap.set(breathEl, {
      y: 0,
      scale: 1,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      transformOrigin: 'bottom center',
      force3D: true,
    });

    if (actor.status !== 'active' || pixelPhase !== 'idle' || isReducedMotionEnabled(breathEl)) {
      return undefined;
    }

    const breathAmp = isLiterary || isFoodie ? -1 : isTsundere ? -2 : isRestrained ? -2 : -5;
    const breathDur = isLiterary ? 1.8 : isFoodie ? 1.5 : isTsundere ? 1.3 : isRestrained ? 1.6 : 2.2;
    const breathTl = gsap.timeline({ repeat: -1, yoyo: true });
    breathTl.to(
      breathEl,
      {
        y: breathAmp,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        duration: breathDur,
        ease: 'sine.inOut',
        force3D: true,
        snap: { x: 1, y: 1 },
      },
      0,
    );
    if (shadowEl) {
      gsap.killTweensOf(shadowEl);
      gsap.set(shadowEl, { scaleX: 1, scaleY: 1, opacity: 1, force3D: true });
      breathTl.to(
        shadowEl,
        {
          scaleX: isLiterary || isFoodie ? 0.985 : isRestrained || isTsundere ? 0.97 : 0.93,
          scaleY: isLiterary || isFoodie ? 0.99 : isRestrained || isTsundere ? 0.98 : 0.94,
          opacity: isLiterary || isFoodie ? 0.94 : isRestrained || isTsundere ? 0.9 : 0.82,
          duration: breathDur,
          ease: 'sine.inOut',
          force3D: true,
        },
        0,
      );
    }

    return () => {
      breathTl.kill();
      gsap.set(breathEl, { y: 0, scale: 1, scaleX: 1, scaleY: 1, rotation: 0 });
    };
  }, [actor.status, actor.uid, getShadowEl, isFoodie, isLiterary, isPixelHybrid, isRestrained, isTsundere, mainFailed, pixelPhase]);

  const startIdleBreathing = useCallback(() => {
    const layerEl = layerRef.current;
    const shadowEl = getShadowEl?.(actor.uid) ?? null;
    setPixelPhase('idle');
    if (!layerEl || isReducedMotionEnabled(layerEl)) {
      if (layerEl) {
        gsap.set(layerEl, { y: 0, scale: 1, scaleX: 1, scaleY: 1, rotation: 0, transformOrigin: 'bottom center' });
      }
      if (shadowEl) gsap.set(shadowEl, { scaleX: 1, scaleY: 1, opacity: 1 });
      return;
    }
    if (idleTlRef.current) {
      idleTlRef.current.kill();
      idleTlRef.current = null;
    }
    const snapVars: gsap.TweenVars = usePixelSnap ? { snap: { x: 1, y: 1 } } : {};
    gsap.set(layerEl, {
      y: 0,
      scale: 1,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      transformOrigin: 'bottom center',
      force3D: true,
    });
    if (isPixelHybrid) {
      // pixelHybrid 的常驻呼吸由独立内层 breathRef (.portrait__pixel-stack) 驱动，外层保持静止零干扰
      return;
    }

    const breathTl = gsap.timeline({ repeat: -1, yoyo: true });
    breathTl.to(
      layerEl,
      {
        y: -4,
        scale: 1,
        rotation: 0,
        duration: 2.2,
        ease: 'sine.inOut',
        force3D: true,
        ...snapVars,
      },
      0,
    );
    if (shadowEl) {
      breathTl.to(
        shadowEl,
        {
          scaleX: 0.91,
          scaleY: 0.92,
          opacity: 0.76,
          duration: 2.2,
          ease: 'sine.inOut',
          force3D: true,
        },
        0,
      );
    }
    idleTlRef.current = breathTl;
  }, [actor.uid, getShadowEl, isPixelHybrid, usePixelSnap]);

  const playEnterEmotion = useCallback(
    (startDelay: number, fromVisible: boolean) => {
      const layerEl = layerRef.current;
      const baseEl = baseImgRef.current;
      const enterEl = enterImgRef.current;
      const leaveEl = leaveImgRef.current;
      const shadowEl = getShadowEl?.(actor.uid) ?? null;
      if (!layerEl) return;

      killTimelines();
      const reduced = isReducedMotionEnabled(layerEl);
      const hasEnterPose = Boolean(actor.enterSrc && !enterFailed && enterEl && baseEl);
      const snapVars: gsap.TweenVars = usePixelSnap ? { snap: { x: 1, y: 1 } } : {};

      gsap.set(layerEl, { transformOrigin: 'bottom center', force3D: true });
      if (!fromVisible) {
        gsap.set(layerEl, {
          x: 0,
          y: reduced ? 0 : hasEnterPose ? (isLiterary ? -3 : isRestrained ? -4 : isFoodie ? -5 : isTsundere ? -6 : 10) : 26,
          z: 0,
          rotation: 0,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          opacity: 0,
          force3D: true,
        });
        if (shadowEl) {
          gsap.set(shadowEl, {
            scaleX: isCalmMotion || isTsundere || isFoodie ? 0.92 : 0.76,
            scaleY: isCalmMotion || isTsundere || isFoodie ? 0.94 : 0.82,
            opacity: 0,
            force3D: true,
          });
        }
      }
      if (leaveEl) {
        gsap.set(leaveEl, { opacity: 0, z: 0, force3D: true });
      }

      if (hasEnterPose && enterEl && baseEl) {
        setPixelPhase('enter');
        gsap.set(enterEl, { opacity: 1, z: 0, force3D: true });
        gsap.set(baseEl, { opacity: 0, z: 0, force3D: true });

        const tl = gsap.timeline({ onComplete: startIdleBreathing });
        activeTlRef.current = tl;

        if (isFoodie) {
          // 吃货抓包切入：从 y: -5 急促弹落至 0（0.45s, power2.out）+ 慌张小抖动（x: -1 -> 1 -> 0, 0.2s），停留 1.0s 后切入偷吃常驻态
          const dropDur = reduced ? 0.18 : 0.45;
          const holdDur = reduced ? 0.12 : FOODIE_ENTER_HOLD_SEC;
          tl.to(
            layerEl,
            {
              x: 0,
              y: 0,
              rotation: 0,
              scale: 1,
              scaleX: 1,
              scaleY: 1,
              opacity: 1,
              duration: dropDur,
              ease: 'power2.out',
              force3D: true,
              ...snapVars,
            },
            startDelay,
          );
          if (shadowEl) {
            tl.to(
              shadowEl,
              {
                scaleX: 1,
                scaleY: 1,
                opacity: 1,
                duration: dropDur,
                ease: 'power2.out',
                force3D: true,
              },
              startDelay,
            );
          }

          const shakeAt = startDelay + dropDur;
          if (!reduced) {
            tl.to(
              layerEl,
              { x: -1, y: 0, scale: 1, scaleX: 1, scaleY: 1, rotation: 0, duration: 0.06, ease: 'power1.out', force3D: true, ...snapVars },
              shakeAt,
            )
              .to(
                layerEl,
                { x: 1, y: 0, scale: 1, scaleX: 1, scaleY: 1, rotation: 0, duration: 0.07, ease: 'power1.inOut', force3D: true, ...snapVars },
                shakeAt + 0.06,
              )
              .to(
                layerEl,
                { x: 0, y: 0, scale: 1, scaleX: 1, scaleY: 1, rotation: 0, duration: 0.07, ease: 'power1.out', force3D: true, ...snapVars },
                shakeAt + 0.13,
              );
          }

          const morphAt = shakeAt + (reduced ? 0 : 0.2) + holdDur;
          tl.call(() => setPixelPhase('idle'), undefined, morphAt);
          tl.to(
            baseEl,
            {
              opacity: 1,
              duration: CROSSFADE_SEC,
              ease: 'power2.out',
              force3D: true,
            },
            morphAt,
          );
          tl.to(
            enterEl,
            {
              opacity: 0,
              duration: CROSSFADE_SEC,
              ease: 'power2.in',
              force3D: true,
            },
            morphAt,
          );
          return;
        }

        if (isCalmMotion || isTsundere) {
          // 克制 / 文学 / 傲娇切入：从 y: -3/-4/-6 利落落定至 0，停留后交叉淡入常驻态
          const enterDur = reduced ? 0.18 : isTsundere ? 0.55 : isLiterary ? 0.85 : 0.75;
          const enterEase = isTsundere ? 'power3.out' : isLiterary ? 'power1.out' : 'power2.out';
          const holdDur = isTsundere
            ? reduced
              ? 0.12
              : TSUNDERE_ENTER_HOLD_SEC
            : isLiterary
              ? reduced
                ? 0.12
                : LITERARY_ENTER_HOLD_SEC
              : 0;
          tl.to(
            layerEl,
            {
              x: 0,
              y: 0,
              rotation: 0,
              scale: 1,
              scaleX: 1,
              scaleY: 1,
              opacity: 1,
              duration: enterDur,
              ease: enterEase,
              force3D: true,
              ...snapVars,
            },
            startDelay,
          );
          if (shadowEl) {
            tl.to(
              shadowEl,
              {
                scaleX: 1,
                scaleY: 1,
                opacity: 1,
                duration: enterDur,
                ease: enterEase,
                force3D: true,
              },
              startDelay,
            );
          }

          const morphAt = startDelay + enterDur + holdDur;
          tl.call(() => setPixelPhase('idle'), undefined, morphAt);
          tl.to(
            baseEl,
            {
              opacity: 1,
              duration: CROSSFADE_SEC,
              ease: 'power2.out',
              force3D: true,
            },
            morphAt,
          );
          tl.to(
            enterEl,
            {
              opacity: 0,
              duration: CROSSFADE_SEC,
              ease: 'power2.in',
              force3D: true,
            },
            morphAt,
          );
          return;
        }

        // 切入阶段 1：纯整数像素轻跳回落（全程保持 scale: 1 与零旋转）
        tl.to(
          layerEl,
          {
            x: 0,
            y: reduced ? 0 : -14,
            rotation: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            opacity: 1,
            duration: 0.16,
            ease: 'power2.out',
            force3D: true,
            ...snapVars,
          },
          startDelay,
        );
        if (shadowEl) {
          tl.to(
            shadowEl,
            {
              scaleX: reduced ? 1 : 0.76,
              scaleY: reduced ? 1 : 0.82,
              opacity: reduced ? 1 : 0.62,
              duration: 0.16,
              ease: 'power2.out',
              force3D: true,
            },
            startDelay,
          );
        }

        const settleAt = startDelay + 0.16;
        tl.to(
          layerEl,
          {
            y: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            duration: 0.16,
            ease: 'power2.in',
            force3D: true,
            ...snapVars,
          },
          settleAt,
        );
        if (shadowEl) {
          tl.to(
            shadowEl,
            {
              scaleX: 1,
              scaleY: 1,
              opacity: 1,
              duration: 0.16,
              ease: 'power2.out',
              force3D: true,
            },
            settleAt,
          );
        }

        // 惊讶神态短驻后交叉淡入开心立绘，随后立即启动常驻呼吸循环
        const morphAt = settleAt + 0.16 + (reduced ? 0.12 : Math.max(0.28, ENTER_POSE_HOLD_SEC - 0.14));
        tl.call(() => setPixelPhase('idle'), undefined, morphAt);
        tl.to(
          baseEl,
          {
            opacity: 1,
            duration: CROSSFADE_SEC,
            ease: 'power2.out',
            force3D: true,
          },
          morphAt,
        );
        tl.to(
          enterEl,
          {
            opacity: 0,
            duration: CROSSFADE_SEC,
            ease: 'power2.in',
            force3D: true,
          },
          morphAt,
        );

        if (!reduced && !isPixelHybrid) {
          tl.to(
            layerEl,
            {
              y: -3,
              scale: 1,
              duration: 0.14,
              ease: 'sine.out',
              force3D: true,
              ...snapVars,
            },
            morphAt,
          );
          tl.to(
            layerEl,
            {
              y: 0,
              scale: 1,
              duration: 0.16,
              ease: 'power2.out',
              force3D: true,
              ...snapVars,
            },
            morphAt + 0.14,
          );
        }
        return;
      }

      setPixelPhase('idle');
      if (baseEl) gsap.set(baseEl, { opacity: 1, z: 0, force3D: true });
      if (enterEl) gsap.set(enterEl, { opacity: 0, z: 0, force3D: true });

      const tl = gsap.timeline({ onComplete: startIdleBreathing });
      activeTlRef.current = tl;
      tl.to(
        layerEl,
        {
          x: 0,
          y: 0,
          rotation: 0,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          opacity: 1,
          duration: reduced ? 0.18 : ENTER_RISE_SEC,
          ease: 'power3.out',
          force3D: true,
          ...snapVars,
        },
        startDelay,
      );
      if (shadowEl) {
        tl.to(
          shadowEl,
          {
            scaleX: 1,
            scaleY: 1,
            opacity: 1,
            duration: reduced ? 0.18 : ENTER_RISE_SEC,
            ease: 'power3.out',
            force3D: true,
          },
          startDelay,
        );
      }
    },
    [
      actor.enterSrc,
      actor.uid,
      blinkFailed,
      blinkSrc,
      enterFailed,
      getShadowEl,
      isCalmMotion,
      isFoodie,
      isLiterary,
      isPixelHybrid,
      isRestrained,
      isTsundere,
      killTimelines,
      startIdleBreathing,
      usePixelSnap,
    ],
  );

  useEffect(() => {
    setBlinkFailed(false);
  }, [blinkSrc]);

  useEffect(() => {
    if (actor.src) void warmPortraitTexture(actor.src);
    if (actor.enterSrc) void warmPortraitTexture(actor.enterSrc);
    if (actor.leaveSrc) void warmPortraitTexture(actor.leaveSrc);
    if (blinkSrc) void warmPortraitTexture(blinkSrc);
  }, [actor.src, actor.enterSrc, actor.leaveSrc, blinkSrc]);

  // 常驻自动眨眼 / 静谧翻页 / 幸福双拍咀嚼：吃货态每 3.8~5.2s 触发双拍嚼嚼（亮 0.18s -> 灭 0.14s -> 亮 0.18s）
  useEffect(() => {
    if (
      !isPixelHybrid ||
      !blinkSrc ||
      blinkFailed ||
      pixelPhase !== 'idle' ||
      actor.status !== 'active' ||
      isLiterarySmiling ||
      isFoodieCaught
    ) {
      setIsBlinking(false);
      return undefined;
    }

    const minInterval = isFoodie
      ? FOODIE_MUNCH_MIN_MS
      : isLiterary
        ? LITERARY_PAGE_MIN_MS
        : isTsundere
          ? TSUNDERE_BLINK_MIN_MS
          : isRestrained
            ? RESTRAINED_BLINK_MIN_MS
            : BLINK_MIN_INTERVAL_MS;
    const maxInterval = isFoodie
      ? FOODIE_MUNCH_MAX_MS
      : isLiterary
        ? LITERARY_PAGE_MAX_MS
        : isTsundere
          ? TSUNDERE_BLINK_MAX_MS
          : isRestrained
            ? RESTRAINED_BLINK_MAX_MS
            : BLINK_MAX_INTERVAL_MS;
    const blinkDur = isFoodie
      ? FOODIE_MUNCH_ON_MS
      : isLiterary
        ? LITERARY_PAGE_DURATION_MS
        : isTsundere
          ? TSUNDERE_BLINK_DURATION_MS
          : isRestrained
            ? RESTRAINED_BLINK_DURATION_MS
            : BLINK_DURATION_MS;
    const gapMs = isFoodie ? FOODIE_MUNCH_GAP_MS : DOUBLE_BLINK_GAP_MS;
    const allowDouble = isFoodie || (!isRestrained && !isLiterary && !isTsundere);

    let waitTimer: number | undefined;
    let blinkTimer: number | undefined;
    let gapTimer: number | undefined;
    let doubleTimer: number | undefined;
    let cancelled = false;

    const triggerBlinkCycle = () => {
      if (cancelled) return;
      setIsBlinking(true);
      blinkTimer = window.setTimeout(() => {
        if (cancelled) return;
        setIsBlinking(false);
        if (allowDouble && (isFoodie || Math.random() < DOUBLE_BLINK_CHANCE)) {
          gapTimer = window.setTimeout(() => {
            if (cancelled) return;
            setIsBlinking(true);
            doubleTimer = window.setTimeout(() => {
              if (cancelled) return;
              setIsBlinking(false);
              scheduleBlink();
            }, blinkDur);
          }, gapMs);
        } else {
          scheduleBlink();
        }
      }, blinkDur);
    };

    const scheduleBlink = (initialWaitMs?: number) => {
      const waitMs = initialWaitMs ?? minInterval + Math.random() * (maxInterval - minInterval);
      waitTimer = window.setTimeout(triggerBlinkCycle, waitMs);
    };

    scheduleBlink(isFoodie ? 1100 : isLiterary ? 1800 : isTsundere ? 1200 : isRestrained ? 1400 : 420);
    return () => {
      cancelled = true;
      if (waitTimer !== undefined) window.clearTimeout(waitTimer);
      if (blinkTimer !== undefined) window.clearTimeout(blinkTimer);
      if (gapTimer !== undefined) window.clearTimeout(gapTimer);
      if (doubleTimer !== undefined) window.clearTimeout(doubleTimer);
      setIsBlinking(false);
    };
  }, [actor.status, blinkFailed, blinkSrc, isFoodie, isFoodieCaught, isLiterary, isLiterarySmiling, isPixelHybrid, isRestrained, isTsundere, pixelPhase]);

  const actorBounds = useMemo(() => {
    if (isPixelHybrid || !actor.src || mainFailed) return null;
    return mergeActorBounds([
      getCachedSubjectBounds(actor.src),
      actor.enterSrc && !enterFailed ? getCachedSubjectBounds(actor.enterSrc) : null,
      actor.leaveSrc && !leaveFailed ? getCachedSubjectBounds(actor.leaveSrc) : null,
    ]);
  }, [isPixelHybrid, actor.src, actor.enterSrc, actor.leaveSrc, mainFailed, enterFailed, leaveFailed, _boundsTick]);

  const actorAspect = isPixelHybrid
    ? 1
    : actorBounds
      ? Math.min(MAX_ASPECT, Math.max(MIN_ASPECT, actorBounds.aspect))
      : DEFAULT_ASPECT;
  const sharedCrop = useMemo(() => (isPixelHybrid ? undefined : cropStyle(actorBounds)), [isPixelHybrid, actorBounds]);
  const isEmotionSpriteActor = Boolean(actor.enterSrc && actor.leaveSrc);
  const isPixelChibiPortrait =
    !isPixelHybrid && isEmotionSpriteActor && (!actorBounds || actorBounds.naturalW <= 1024);
  const isFullBodyEmotionPortrait =
    !isPixelHybrid &&
    Boolean(actor.enterSrc || actor.leaveSrc) &&
    Boolean(actorBounds && actorBounds.naturalW > 1024 && actorBounds.aspect < 0.68);
  const actorBoxStyle = useMemo<CSSProperties>(() => {
    const base: CSSProperties = { aspectRatio: actorAspect.toFixed(4) };
    if (isPixelHybrid) {
      base.height = '86%';
    } else if (isPixelChibiPortrait) {
      base.transformOrigin = '50% 100%';
      base.transform = 'scale(0.86)';
    } else if (isFullBodyEmotionPortrait) {
      base.transformOrigin = '50% 0%';
      base.transform = 'translateY(4%) scale(1.3)';
    }
    return base;
  }, [actorAspect, isPixelHybrid, isPixelChibiPortrait, isFullBodyEmotionPortrait]);
  const portraitImgStyle = useMemo<CSSProperties | undefined>(() => {
    if (!isPixelChibiPortrait) return sharedCrop;
    return { ...sharedCrop, imageRendering: 'pixelated' };
  }, [isPixelChibiPortrait, sharedCrop]);

  useLayoutEffect(() => {
    const layerEl = layerRef.current;
    const baseEl = baseImgRef.current;
    const enterEl = enterImgRef.current;
    const leaveEl = leaveImgRef.current;
    if (!layerEl) return undefined;

    if (actor.isInitial && !playEnterOnMount) {
      killTimelines();
      const shadowEl = getShadowEl?.(actor.uid);
      gsap.set(layerEl, {
        x: 0,
        y: 0,
        z: 0,
        rotation: 0,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        opacity: 1,
        transformOrigin: 'bottom center',
        force3D: true,
      });
      if (shadowEl) gsap.set(shadowEl, { scaleX: 1, scaleY: 1, opacity: 1, force3D: true });
      if (baseEl) gsap.set(baseEl, { opacity: 1, z: 0, force3D: true });
      if (enterEl) gsap.set(enterEl, { opacity: 0, z: 0, force3D: true });
      if (leaveEl) gsap.set(leaveEl, { opacity: 0, z: 0, force3D: true });
      startIdleBreathing();
      return killTimelines;
    }

    const reduced = isReducedMotionEnabled(layerEl);
    const hasEnterPose = Boolean(actor.enterSrc && !enterFailed);
    const startDelay = reduced ? 0 : actor.isInitial ? 0.02 : hasEnterPose ? 0.06 : ENTER_OVERLAP_SEC;
    playEnterEmotion(startDelay, false);

    return killTimelines;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actor.uid]);

  // 切出预演（开心 -> 委屈）：交叉淡入委屈立绘 + 下沉与轻歪头，驻留后通知父组件切换；若中途点回本角色则清理并恢复
  useLayoutEffect(() => {
    if (actor.status !== 'active') return undefined;

    if (leaveRunSeq > 0) {
      if (leaveRunRef.current === leaveRunSeq) return undefined;
      leaveRunRef.current = leaveRunSeq;
      const seq = leaveRunSeq;

      killTimelines();
      const layerEl = layerRef.current;
      const baseEl = baseImgRef.current;
      const enterEl = enterImgRef.current;
      const leaveEl = leaveImgRef.current;

      if (!layerEl || !actor.leaveSrc || leaveFailed || !leaveEl || !baseEl) {
        setPixelPhase('leave');
        onLeaveHoldComplete?.(seq);
        return undefined;
      }

      setPixelPhase('leave');
      const reduced = isReducedMotionEnabled(layerEl);
      const snapVars: gsap.TweenVars = usePixelSnap ? { snap: { x: 1, y: 1 } } : {};
      if (enterEl) gsap.set(enterEl, { opacity: 0, force3D: true });
      gsap.set(layerEl, { transformOrigin: 'bottom center', force3D: true });

      const tl = gsap.timeline({
        onComplete: () => {
          if (leaveRunRef.current === seq) {
            onLeaveHoldComplete?.(seq);
          }
        },
      });
      activeTlRef.current = tl;

      tl.to(
        leaveEl,
        {
          opacity: 1,
          duration: CROSSFADE_SEC,
          ease: 'power2.out',
          force3D: true,
        },
        0,
      );
      tl.to(
        baseEl,
        {
          opacity: 0,
          duration: CROSSFADE_SEC,
          ease: 'power2.in',
          force3D: true,
        },
        0,
      );
      if (isCalmMotion || isTsundere || isFoodie) {
        // 克制 / 文学 / 傲娇 / 吃货告别：交叉淡入告别态并做一次微停顿点头（吃货递出大米饭碗）
        const nodHalf = reduced ? 0.09 : isTsundere ? 0.275 : 0.325;
        const nodY = reduced ? 0 : isTsundere ? 1 : 2;
        tl.to(
          layerEl,
          {
            x: 0,
            y: nodY,
            rotation: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            duration: nodHalf,
            ease: 'sine.inOut',
            force3D: true,
            ...snapVars,
          },
          0,
        );
        tl.to(
          layerEl,
          {
            x: 0,
            y: 0,
            rotation: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            duration: nodHalf,
            ease: 'sine.inOut',
            force3D: true,
            ...snapVars,
          },
          nodHalf,
        );
        return undefined;
      }

      tl.to(
        layerEl,
        {
          x: 0,
          y: reduced ? 0 : 6,
          rotation: reduced || isPixelHybrid ? 0 : -2.2,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          duration: reduced ? 0.18 : 0.34,
          ease: 'power2.out',
          force3D: true,
          ...snapVars,
        },
        0,
      );
      const shadowEl = getShadowEl?.(actor.uid);
      if (shadowEl) {
        tl.to(
          shadowEl,
          {
            scaleX: reduced ? 1 : 1.05,
            scaleY: reduced ? 1 : 1.03,
            opacity: 0.96,
            duration: reduced ? 0.18 : 0.34,
            ease: 'power2.out',
            force3D: true,
          },
          0,
        );
      }
      tl.to({}, { duration: reduced ? 0.12 : STATIC_LEAVE_HOLD_SEC });
      return undefined;
    }

    if (leaveRunRef.current > 0) {
      leaveRunRef.current = 0;
      playEnterEmotion(0, true);
    }
    return undefined;
  }, [
    actor.status,
    actor.leaveSrc,
    actor.uid,
    getShadowEl,
    isCalmMotion,
    isFoodie,
    isPixelHybrid,
    isTsundere,
    leaveFailed,
    leaveRunSeq,
    killTimelines,
    onLeaveHoldComplete,
    playEnterEmotion,
    usePixelSnap,
  ]);

  // 退场淡出阶段：清理旧 timeline，保持委屈表情与下沉歪头姿态淡出
  useLayoutEffect(() => {
    if (actor.status !== 'leaving') return undefined;

    setPixelPhase('leave');
    killTimelines();
    const layerEl = layerRef.current;
    const shadowEl = getShadowEl?.(actor.uid) ?? null;
    if (!layerEl) {
      onLeaveDone(actor.uid);
      return undefined;
    }

    const reduced = isReducedMotionEnabled(layerEl);
    const snapVars: gsap.TweenVars = usePixelSnap ? { snap: { x: 1, y: 1 } } : {};
    const hasLeavePose = Boolean(actor.leaveSrc && !leaveFailed && leaveImgRef.current && baseImgRef.current);
    gsap.set(layerEl, { transformOrigin: 'bottom center', force3D: true });

    const tl = gsap.timeline({
      onComplete: () => onLeaveDone(actor.uid),
    });
    activeTlRef.current = tl;

    if (hasLeavePose && leaveImgRef.current && baseImgRef.current) {
      if (enterImgRef.current) gsap.set(enterImgRef.current, { opacity: 0, force3D: true });
      const fadeDur = actor.completedVideoPreplay ? 0.08 : CROSSFADE_SEC;
      tl.to(leaveImgRef.current, { opacity: 1, duration: fadeDur, ease: 'power2.out', force3D: true }, 0);
      tl.to(baseImgRef.current, { opacity: 0, duration: fadeDur, ease: 'power2.in', force3D: true }, 0);

      tl.to(
        layerEl,
        {
          x: 0,
          y: reduced ? 0 : isTsundere ? 1 : isCalmMotion || isFoodie ? 2 : 6,
          rotation: reduced || isPixelHybrid ? 0 : -2,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          duration: reduced ? 0.18 : isCalmMotion || isTsundere || isFoodie ? 0.25 : 0.32,
          ease: isCalmMotion || isTsundere || isFoodie ? 'sine.inOut' : 'power2.out',
          force3D: true,
          ...snapVars,
        },
        0,
      );
      const fadeOutAt = actor.completedVideoPreplay || reduced ? 0 : 0.1;
      const fadeOutDur = reduced ? 0.2 : actor.completedVideoPreplay ? 0.28 : 0.42;
      tl.to(
        layerEl,
        {
          opacity: 0,
          duration: fadeOutDur,
          ease: 'power2.out',
          force3D: true,
        },
        fadeOutAt,
      );
      if (shadowEl) {
        tl.to(
          shadowEl,
          {
            scaleX: reduced ? 1 : 1.06,
            scaleY: reduced ? 1 : 1.04,
            opacity: 0,
            duration: fadeOutDur,
            ease: 'power2.out',
            force3D: true,
          },
          fadeOutAt,
        );
      }
    } else {
      tl.to(
        layerEl,
        {
          x: reduced ? 0 : 28,
          y: reduced ? 0 : 14,
          rotation: reduced ? 0 : 1.6,
          scale: reduced ? 1 : 0.985,
          duration: reduced ? 0.22 : LEAVE_DRIFT_SEC,
          ease: 'power3.out',
          force3D: true,
          ...snapVars,
        },
        0,
      );
      const fadeOutAt = reduced ? 0 : 0.13;
      const fadeOutDur = reduced ? 0.22 : LEAVE_DRIFT_SEC - 0.13;
      tl.to(
        layerEl,
        {
          opacity: 0,
          duration: fadeOutDur,
          ease: 'power3.out',
          force3D: true,
        },
        fadeOutAt,
      );
      if (shadowEl) {
        tl.to(
          shadowEl,
          {
            opacity: 0,
            duration: fadeOutDur,
            ease: 'power3.out',
            force3D: true,
          },
          fadeOutAt,
        );
      }
    }

    return killTimelines;
  }, [actor.status, actor.uid, actor.completedVideoPreplay, actor.leaveSrc, getShadowEl, isCalmMotion, isFoodie, isPixelHybrid, isTsundere, leaveFailed, killTimelines, onLeaveDone, usePixelSnap]);

  const canTapInteract = actor.status === 'active' && Boolean(onPortraitTap) && !mainFailed;

  const handleActorClick = useCallback(() => {
    if (!onPortraitTap || actor.status !== 'active' || pixelPhase !== 'idle' || isPokingRef.current) {
      return;
    }
    onPortraitTap();

    if (isTsundere) {
      setDiamondBurstSeq((n) => n + 1);
      const layerEl = layerRef.current;
      if (!layerEl || isReducedMotionEnabled(layerEl)) return;

      pokeTlRef.current?.kill();
      isPokingRef.current = true;

      const pokeTl = gsap.timeline({
        onComplete: () => {
          pokeTlRef.current = null;
          isPokingRef.current = false;
        },
      });
      pokeTlRef.current = pokeTl;

      // 傲娇小扭头（x: -2 -> 2 -> 0，总时长 0.35s），全程锁死 scale: 1 与整数像素对齐
      pokeTl
        .to(
          layerEl,
          {
            x: -2,
            y: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            duration: 0.11,
            ease: 'power2.out',
            force3D: true,
            snap: { x: 1, y: 1 },
          },
          0,
        )
        .to(
          layerEl,
          {
            x: 2,
            y: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            duration: 0.12,
            ease: 'power2.inOut',
            force3D: true,
            snap: { x: 1, y: 1 },
          },
          0.11,
        )
        .to(
          layerEl,
          {
            x: 0,
            y: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            duration: 0.12,
            ease: 'power2.out',
            force3D: true,
            snap: { x: 1, y: 1 },
          },
          0.23,
        );
      return;
    }

    if (isLiterary) {
      setPetalBurstSeq((n) => n + 1);
      const layerEl = layerRef.current;
      const baseEl = baseImgRef.current;
      const smileEl = leaveImgRef.current;
      const reduced = isReducedMotionEnabled(layerEl);
      if (!layerEl) return;

      pokeTlRef.current?.kill();
      isPokingRef.current = true;
      setIsLiterarySmiling(true);
      setIsBlinking(false);

      const snapVars: gsap.TweenVars = usePixelSnap ? { snap: { x: 1, y: 1 } } : {};
      const pokeTl = gsap.timeline({
        onComplete: () => {
          pokeTlRef.current = null;
          isPokingRef.current = false;
          setIsLiterarySmiling(false);
        },
      });
      pokeTlRef.current = pokeTl;

      const hasSmilePose = Boolean(actor.leaveSrc && !leaveFailed && smileEl && baseEl);
      if (hasSmilePose && smileEl && baseEl) {
        pokeTl.to(smileEl, { opacity: 1, duration: 0.22, ease: 'power2.out', force3D: true }, 0);
        pokeTl.to(baseEl, { opacity: 0, duration: 0.22, ease: 'power2.in', force3D: true }, 0);
      }

      if (!reduced) {
        pokeTl.to(
          layerEl,
          {
            y: 1,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            duration: 0.2,
            ease: 'sine.out',
            force3D: true,
            ...snapVars,
          },
          0,
        );
        pokeTl.to(
          layerEl,
          {
            y: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            rotation: 0,
            duration: 0.24,
            ease: 'sine.inOut',
            force3D: true,
            ...snapVars,
          },
          0.2,
        );
      }

      const holdEnd = reduced ? 0.6 : LITERARY_SMILE_HOLD_SEC;
      if (hasSmilePose && smileEl && baseEl) {
        pokeTl.to(baseEl, { opacity: 1, duration: 0.24, ease: 'power2.out', force3D: true }, holdEnd);
        pokeTl.to(smileEl, { opacity: 0, duration: 0.24, ease: 'power2.in', force3D: true }, holdEnd);
      } else {
        pokeTl.to({}, { duration: holdEnd }, 0);
      }
      return;
    }

    if (isFoodie) {
      setCaughtBurstSeq((n) => n + 1);
      const layerEl = layerRef.current;
      const baseEl = baseImgRef.current;
      const enterEl = enterImgRef.current;
      const reduced = isReducedMotionEnabled(layerEl);
      if (!layerEl) return;

      pokeTlRef.current?.kill();
      isPokingRef.current = true;
      setIsFoodieCaught(true);
      setIsBlinking(false);

      const snapVars: gsap.TweenVars = usePixelSnap ? { snap: { x: 1, y: 1 } } : {};
      const pokeTl = gsap.timeline({
        onComplete: () => {
          pokeTlRef.current = null;
          isPokingRef.current = false;
          setIsFoodieCaught(false);
        },
      });
      pokeTlRef.current = pokeTl;

      const hasCaughtPose = Boolean(actor.enterSrc && !enterFailed && enterEl && baseEl);
      if (hasCaughtPose && enterEl && baseEl) {
        pokeTl.to(enterEl, { opacity: 1, duration: 0.14, ease: 'power2.out', force3D: true }, 0);
        pokeTl.to(baseEl, { opacity: 0, duration: 0.14, ease: 'power2.in', force3D: true }, 0);
      }

      if (!reduced) {
        pokeTl
          .to(
            layerEl,
            {
              x: -1,
              y: -3,
              scale: 1,
              scaleX: 1,
              scaleY: 1,
              rotation: 0,
              duration: 0.1,
              ease: 'power2.out',
              force3D: true,
              ...snapVars,
            },
            0,
          )
          .to(
            layerEl,
            {
              x: 1,
              y: 0,
              scale: 1,
              scaleX: 1,
              scaleY: 1,
              rotation: 0,
              duration: 0.1,
              ease: 'power2.in',
              force3D: true,
              ...snapVars,
            },
            0.1,
          )
          .to(
            layerEl,
            {
              x: 0,
              y: 0,
              scale: 1,
              scaleX: 1,
              scaleY: 1,
              rotation: 0,
              duration: 0.08,
              ease: 'power2.out',
              force3D: true,
              ...snapVars,
            },
            0.2,
          );
      }

      const holdEnd = reduced ? 0.5 : FOODIE_CAUGHT_HOLD_SEC;
      if (hasCaughtPose && enterEl && baseEl) {
        pokeTl.to(baseEl, { opacity: 1, duration: 0.22, ease: 'power2.out', force3D: true }, holdEnd);
        pokeTl.to(enterEl, { opacity: 0, duration: 0.22, ease: 'power2.in', force3D: true }, holdEnd);
      } else {
        pokeTl.to({}, { duration: holdEnd }, 0);
      }
      return;
    }

    const id = ++pokePopIdRef.current;
    const kind = POKE_SYMBOL_KINDS[Math.floor(Math.random() * POKE_SYMBOL_KINDS.length)];
    const color = POKE_SYMBOL_COLORS[Math.floor(Math.random() * POKE_SYMBOL_COLORS.length)];
    const offsetX = Math.round((Math.random() - 0.5) * 28);
    setPokePops((prev) => [...prev.slice(-3), { id, kind, color, offsetX }]);
    const removeTimer = window.setTimeout(() => {
      setPokePops((prev) => prev.filter((item) => item.id !== id));
      pokePopTimersRef.current = pokePopTimersRef.current.filter((t) => t !== removeTimer);
    }, POKE_POP_DURATION_MS);
    pokePopTimersRef.current.push(removeTimer);

    const layerEl = layerRef.current;
    if (!layerEl || isReducedMotionEnabled(layerEl)) return;

    const shadowEl = isPixelHybrid ? null : (getShadowEl?.(actor.uid) ?? null);
    if (!isPixelHybrid && idleTlRef.current) {
      idleTlRef.current.kill();
      idleTlRef.current = null;
    }
    pokeTlRef.current?.kill();
    isPokingRef.current = true;

    const pokeTl = gsap.timeline({
      onComplete: () => {
        pokeTlRef.current = null;
        isPokingRef.current = false;
        if (!isPixelHybrid) {
          startIdleBreathing();
        }
      },
    });
    pokeTlRef.current = pokeTl;

    const pokeY = isRestrained ? 2 : -10;
    const pokeUpDur = isRestrained ? 0.16 : 0.11;
    const pokeDownDur = isRestrained ? 0.18 : 0.15;

    pokeTl.to(
      layerEl,
      {
        y: pokeY,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        duration: pokeUpDur,
        ease: isRestrained ? 'sine.out' : 'power2.out',
        force3D: true,
        snap: { x: 1, y: 1 },
      },
      0,
    );
    if (shadowEl) {
      pokeTl.to(
        shadowEl,
        {
          scaleX: 0.86,
          scaleY: 0.9,
          opacity: 0.72,
          duration: pokeUpDur,
          ease: 'power2.out',
          force3D: true,
        },
        0,
      );
    }
    pokeTl.to(
      layerEl,
      {
        y: 0,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        duration: pokeDownDur,
        ease: isRestrained ? 'sine.inOut' : 'power2.in',
        force3D: true,
        snap: { x: 1, y: 1 },
      },
      pokeUpDur,
    );
    if (shadowEl) {
      pokeTl.to(
        shadowEl,
        {
          scaleX: 1,
          scaleY: 1,
          opacity: 1,
          duration: pokeDownDur,
          ease: 'power2.in',
          force3D: true,
        },
        pokeUpDur,
      );
    }
  }, [actor.enterSrc, actor.leaveSrc, actor.status, actor.uid, enterFailed, getShadowEl, isFoodie, isLiterary, isPixelHybrid, isRestrained, isTsundere, leaveFailed, onPortraitTap, pixelPhase, startIdleBreathing, usePixelSnap]);

  return (
    <div
      ref={layerRef}
      className={`portrait__layer${actor.status === 'leaving' ? ' is-leaving' : ' is-active'}`}
    >
      <div
        className={`portrait__actor-box${isPixelHybrid ? ' portrait__actor-box--pixel-hybrid' : ''}${
          canTapInteract ? ' portrait__actor-box--interactive' : ''
        }`}
        style={actorBoxStyle}
        onPointerDown={
          canTapInteract
            ? (e) => {
                e.stopPropagation();
              }
            : undefined
        }
        onClick={canTapInteract ? handleActorClick : undefined}
      >
        {pokePops.length > 0 && (
          <div className="portrait__poke-layer" aria-hidden="true">
            {pokePops.map((pop) => (
              <span
                key={pop.id}
                className="portrait__poke-symbol"
                style={{ '--poke-x': `${pop.offsetX}px` } as CSSProperties}
              >
                <PixelPokeSymbol kind={pop.kind} color={pop.color} />
              </span>
            ))}
          </div>
        )}
        {actor.src && !mainFailed ? (
          isPixelHybrid ? (
            <div ref={breathRef} className="portrait__pixel-stack">
              {/* Layer 0：主体 1:1 真像素立绘层 */}
              <img
                ref={baseImgRef}
                src={actor.src}
                alt={actor.status === 'leaving' ? '' : actor.alt}
                className="portrait__pixel-layer portrait__pixel-layer--base"
                crossOrigin="anonymous"
                draggable={false}
                onError={() => setMainFailed(true)}
              />
              {actor.enterSrc && !enterFailed && (
                <img
                  ref={enterImgRef}
                  src={actor.enterSrc}
                  alt=""
                  aria-hidden="true"
                  className="portrait__pixel-layer portrait__pixel-layer--overlay"
                  style={{ opacity: 0 }}
                  crossOrigin="anonymous"
                  draggable={false}
                  onError={() => {
                    setEnterFailed(true);
                    if (baseImgRef.current) gsap.set(baseImgRef.current, { opacity: 1 });
                  }}
                />
              )}
              {actor.leaveSrc && !leaveFailed && (
                <img
                  ref={leaveImgRef}
                  src={actor.leaveSrc}
                  alt=""
                  aria-hidden="true"
                  className="portrait__pixel-layer portrait__pixel-layer--overlay"
                  style={{ opacity: 0 }}
                  crossOrigin="anonymous"
                  draggable={false}
                  onError={() => {
                    setLeaveFailed(true);
                    if (baseImgRef.current) gsap.set(baseImgRef.current, { opacity: 1 });
                  }}
                />
              )}
              {/* Layer 1：闭眼覆盖层（开心常驻态每 2.8~3.8s 闪现 0.15s，支持 30% 双眨） */}
              {blinkSrc && !blinkFailed && (
                <img
                  src={blinkSrc}
                  alt=""
                  aria-hidden="true"
                  loading="eager"
                  decoding="sync"
                  className="portrait__pixel-layer portrait__pixel-layer--blink"
                  style={{ opacity: isBlinking ? 1 : 0 }}
                  crossOrigin="anonymous"
                  draggable={false}
                  onError={() => setBlinkFailed(true)}
                />
              )}
              {/* Layer 2：像素级程序光效层 */}
              {sparkleEnabled && (
                <PixelSparkleCanvas
                  gridSize={pixelGridSize}
                  phase={pixelPhase}
                  ambientFx={pixelAmbientFx}
                  petalBurstSeq={petalBurstSeq}
                  diamondBurstSeq={diamondBurstSeq}
                  caughtBurstSeq={caughtBurstSeq}
                />
              )}
            </div>
          ) : (
            <>
              <img
                ref={baseImgRef}
                src={actor.src}
                alt={actor.status === 'leaving' ? '' : actor.alt}
                className="portrait-img portrait-img--base"
                crossOrigin="anonymous"
                style={portraitImgStyle}
                draggable={false}
                onError={() => setMainFailed(true)}
              />
              {actor.enterSrc && !enterFailed && (
                <img
                  ref={enterImgRef}
                  src={actor.enterSrc}
                  alt=""
                  aria-hidden="true"
                  className="portrait-img portrait-img--overlay"
                  crossOrigin="anonymous"
                  style={{ ...portraitImgStyle, opacity: 0 }}
                  draggable={false}
                  onError={() => {
                    setEnterFailed(true);
                    if (baseImgRef.current) gsap.set(baseImgRef.current, { opacity: 1 });
                  }}
                />
              )}
              {actor.leaveSrc && !leaveFailed && (
                <img
                  ref={leaveImgRef}
                  src={actor.leaveSrc}
                  alt=""
                  aria-hidden="true"
                  className="portrait-img portrait-img--overlay"
                  crossOrigin="anonymous"
                  style={{ ...portraitImgStyle, opacity: 0 }}
                  draggable={false}
                  onError={() => {
                    setLeaveFailed(true);
                    if (baseImgRef.current) gsap.set(baseImgRef.current, { opacity: 1 });
                  }}
                />
              )}
            </>
          )
        ) : (
          <WaterDropPlaceholder />
        )}
      </div>
    </div>
  );
});

/* ==========================================================================
   3. Live2D WebGL 角色演员层（配置了 renderMode: 'live2d' 与 live2dModel 的角色）
   ========================================================================== */

interface Live2DStageActorProps {
  actor: StageActorSpec;
  cubismCoreSrc: string | null;
  /** 退场预演序号（> 0 时先演完切出表情序列，再通知父组件提交切换） */
  leaveRunSeq: number;
  onLeaveHoldComplete?: (runSeq: number) => void;
  onLeaveDone: (uid: number) => void;
}

const Live2DStageActor = memo(function Live2DStageActor({
  actor,
  cubismCoreSrc,
  leaveRunSeq,
  onLeaveHoldComplete,
  onLeaveDone,
}: Live2DStageActorProps) {
  const layerRef = useRef<HTMLDivElement>(null);
  const live2dRef = useRef<Live2DStageHandle>(null);
  const enterTlRef = useRef<gsap.core.Timeline | null>(null);
  const leaveTlRef = useRef<gsap.core.Timeline | null>(null);

  /* —— 切入 / 切出表情序列 —— */
  const [modelReady, setModelReady] = useState(false);
  const cueTimersRef = useRef<number[]>([]);
  const enterPlayedRef = useRef(false);
  const leaveRunRef = useRef(0);
  const enterSteps = useMemo(() => normalizeExpressionSteps(actor.expressionCues?.enter), [actor.expressionCues]);
  const leaveSteps = useMemo(() => normalizeExpressionSteps(actor.expressionCues?.leave), [actor.expressionCues]);

  const clearCueTimers = useCallback(() => {
    cueTimersRef.current.forEach((t) => window.clearTimeout(t));
    cueTimersRef.current = [];
  }, []);

  /** 依次切换表情，每步停留 holdMs；全部结束后执行 onDone（模型未就绪时只走计时，保证切换流程不被卡住） */
  const playSteps = useCallback(
    (steps: ExpressionStep[], onDone?: () => void) => {
      clearCueTimers();
      let at = 0;
      for (const step of steps) {
        cueTimersRef.current.push(
          window.setTimeout(() => {
            void live2dRef.current?.expression(step.name).catch(() => false);
          }, at),
        );
        at += step.holdMs;
      }
      if (onDone) cueTimersRef.current.push(window.setTimeout(onDone, at));
    },
    [clearCueTimers],
  );

  useEffect(() => clearCueTimers, [clearCueTimers]);

  // 切入：模型就绪后播放一次（例如 吃惊 -> 开心），最后回到自然待机表情
  useEffect(() => {
    if (!modelReady || actor.status !== 'active' || enterPlayedRef.current || leaveRunSeq > 0) return;
    enterPlayedRef.current = true;
    if (enterSteps.length === 0) return;
    playSteps(enterSteps, () => live2dRef.current?.resetExpression());
  }, [actor.status, enterSteps, leaveRunSeq, modelReady, playSteps]);

  // 切出预演：先演完退场表情（例如 开心 -> 委屈）再通知父组件；中途点回本角色则恢复自然表情
  useEffect(() => {
    if (actor.status !== 'active') return;
    if (leaveRunSeq > 0) {
      if (leaveRunRef.current === leaveRunSeq) return;
      leaveRunRef.current = leaveRunSeq;
      const seq = leaveRunSeq;
      const finish = () => {
        if (leaveRunRef.current === seq) onLeaveHoldComplete?.(seq);
      };
      if (leaveSteps.length === 0) {
        finish();
        return;
      }
      playSteps(leaveSteps, finish);
      return;
    }
    if (leaveRunRef.current > 0) {
      leaveRunRef.current = 0;
      clearCueTimers();
      live2dRef.current?.resetExpression();
    }
  }, [actor.status, clearCueTimers, leaveRunSeq, leaveSteps, onLeaveHoldComplete, playSteps]);

  useLayoutEffect(() => {
    const layerEl = layerRef.current;
    if (!layerEl) return undefined;

    const reduced = isReducedMotionEnabled(layerEl);
    if (actor.isInitial) {
      gsap.set(layerEl, { x: 0, y: 0, z: 0, scale: 1, opacity: 1, force3D: true });
      return undefined;
    }

    const startDelay = reduced ? 0 : ENTER_OVERLAP_SEC;
    gsap.set(layerEl, {
      x: 0,
      y: reduced ? 0 : 24,
      z: 0,
      scale: reduced ? 1 : 0.98,
      opacity: 0,
      force3D: true,
    });

    const tl = gsap.timeline();
    enterTlRef.current = tl;
    tl.to(
      layerEl,
      {
        x: 0,
        y: 0,
        scale: 1,
        opacity: 1,
        duration: reduced ? 0.2 : ENTER_RISE_SEC,
        ease: 'power3.out',
        force3D: true,
      },
      startDelay,
    );

    return () => {
      tl.kill();
      enterTlRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actor.uid]);

  useLayoutEffect(() => {
    if (actor.status !== 'leaving') return undefined;

    enterTlRef.current?.kill();
    enterTlRef.current = null;

    const layerEl = layerRef.current;
    if (!layerEl) {
      onLeaveDone(actor.uid);
      return undefined;
    }

    // 退场：配置了切出表情时保持最后一个（被打断时直接跳到最后一个），否则随机换一个告别表情；
    // 随后按 power3.out 轻柔漂移淡出并在卸载时彻底释放 WebGL 上下文
    clearCueTimers();
    const lastLeave = leaveSteps[leaveSteps.length - 1];
    void live2dRef.current?.expression(lastLeave ? lastLeave.name : undefined).catch(() => false);

    const reduced = isReducedMotionEnabled(layerEl);
    const tl = gsap.timeline({
      onComplete: () => onLeaveDone(actor.uid),
    });
    leaveTlRef.current = tl;

    tl.to(
      layerEl,
      {
        x: reduced ? 0 : 24,
        y: reduced ? 0 : 12,
        scale: reduced ? 1 : 0.985,
        opacity: 0,
        duration: reduced ? 0.22 : LEAVE_DRIFT_SEC,
        ease: 'power3.out',
        force3D: true,
      },
      0,
    );

    return () => {
      tl.kill();
      leaveTlRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actor.status, actor.uid, onLeaveDone]);

  return (
    <div
      ref={layerRef}
      className={`portrait__layer${actor.status === 'leaving' ? ' is-leaving' : ' is-active'}`}
    >
      {actor.live2dModelSrc ? (
        <Live2DStage
          ref={live2dRef}
          modelUrl={actor.live2dModelSrc}
          cubismCoreUrl={cubismCoreSrc}
          fallbackPortraitUrl={actor.src}
          alt={actor.status === 'leaving' ? '' : actor.alt}
          onModelReady={() => setModelReady(true)}
        />
      ) : (
        <WaterDropPlaceholder />
      )}
    </div>
  );
});

/* ==========================================================================
   4. 角色舞台总容器（PortraitFrame）
   ========================================================================== */

/** 脚底湖面常驻单像素周期微涟漪（仅在月光湖面主题常驻态下由 CSS 激活） */
const LakeIdleRipple = memo(function LakeIdleRipple() {
  const pixels = useMemo(() => {
    const out: { x: number; y: number; color: string }[] = [];
    const cx = 45;
    const cy = 11;
    const addEllipse = (rx: number, ry: number, color: string) => {
      const steps = Math.max(48, rx * 6);
      const seen = new Set<number>();
      for (let i = 0; i < steps; i += 1) {
        const ang = (i / steps) * Math.PI * 2;
        const ix = Math.round(cx + Math.cos(ang) * rx);
        const iy = Math.round(cy + Math.sin(ang) * ry);
        const key = iy * 128 + ix;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ x: ix, y: iy, color });
      }
    };
    addEllipse(41, 8, '#7AAAE6');
    addEllipse(42, 9, '#FFFFFF');
    return out;
  }, []);

  return (
    <div className="portrait__lake-ripple" aria-hidden="true">
      <svg viewBox="0 0 90 22" shapeRendering="crispEdges" preserveAspectRatio="none">
        {pixels.map((p, i) => (
          <rect key={i} x={p.x} y={p.y} width={1} height={1} fill={p.color} />
        ))}
      </svg>
    </div>
  );
});

export function PortraitFrame({
  src,
  enterSrc = null,
  leaveSrc = null,
  enterVideoSrc = null,
  leaveVideoSrc = null,
  renderMode,
  live2dModelSrc = null,
  cubismCoreSrc = null,
  expressionCues,
  pixelHybrid,
  blinkLayerSrc = null,
  contactShadow = false,
  alt,
  layerKey,
  playEnterOnMount = false,
  leaveVideoRunSeq = 0,
  onLeaveVideoHoldComplete,
  onPortraitTap,
  float = false,
  className = '',
  children,
}: PortraitFrameProps) {
  const nextUid = useRef(1);
  const lastCompletedVideoRunRef = useRef(0);
  const shadowNodesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const getShadowEl = useCallback((uid: number) => shadowNodesRef.current.get(uid) ?? null, []);
  const [boundsTick, setBoundsTick] = useState(0);

  const effectiveMode: CharacterRenderMode =
    renderMode ??
    (live2dModelSrc ? 'live2d' : enterVideoSrc || leaveVideoSrc ? 'video' : 'static');

  const [actors, setActors] = useState<StageActorSpec[]>(() => [
    {
      uid: 0,
      key: layerKey,
      renderMode: effectiveMode,
      src,
      enterSrc,
      leaveSrc,
      enterVideoSrc,
      leaveVideoSrc,
      live2dModelSrc,
      expressionCues,
      pixelHybrid,
      blinkLayerSrc,
      contactShadow,
      alt,
      status: 'active',
      completedVideoPreplay: false,
      isInitial: true,
    },
  ]);

  useEffect(() => subscribePortraitBounds(() => setBoundsTick((n) => n + 1)), []);

  const handleVideoHoldDone = useCallback(
    (seq: number) => {
      lastCompletedVideoRunRef.current = seq;
      onLeaveVideoHoldComplete?.(seq);
    },
    [onLeaveVideoHoldComplete],
  );

  useEffect(() => {
    setActors((prev) => {
      const currentActive = [...prev].reverse().find((a) => a.status === 'active');
      if (
        currentActive &&
        currentActive.key === layerKey &&
        currentActive.src === src &&
        currentActive.live2dModelSrc === live2dModelSrc &&
        currentActive.renderMode === effectiveMode
      ) {
        if (
          currentActive.enterSrc === enterSrc &&
          currentActive.leaveSrc === leaveSrc &&
          currentActive.enterVideoSrc === enterVideoSrc &&
          currentActive.leaveVideoSrc === leaveVideoSrc &&
          currentActive.expressionCues === expressionCues &&
          currentActive.pixelHybrid === pixelHybrid &&
          currentActive.blinkLayerSrc === blinkLayerSrc &&
          currentActive.contactShadow === contactShadow &&
          currentActive.alt === alt
        ) {
          return prev;
        }
        return prev.map((a) =>
          a.uid === currentActive.uid
            ? {
                ...a,
                enterSrc,
                leaveSrc,
                enterVideoSrc,
                leaveVideoSrc,
                expressionCues,
                pixelHybrid,
                blinkLayerSrc,
                contactShadow,
                alt,
              }
            : a,
        );
      }

      const uid = nextUid.current++;
      const finishedGracefully =
        lastCompletedVideoRunRef.current > 0 && lastCompletedVideoRunRef.current === leaveVideoRunSeq;
      lastCompletedVideoRunRef.current = 0;

      const recentLeaving = prev
        .map((a) =>
          a.status === 'active'
            ? {
                ...a,
                status: 'leaving' as const,
                completedVideoPreplay: finishedGracefully,
              }
            : a,
        )
        .slice(-2);

      return [
        ...recentLeaving,
        {
          uid,
          key: layerKey,
          renderMode: effectiveMode,
          src,
          enterSrc,
          leaveSrc,
          enterVideoSrc,
          leaveVideoSrc,
          live2dModelSrc,
          expressionCues,
          pixelHybrid,
          blinkLayerSrc,
          contactShadow,
          alt,
          status: 'active',
          completedVideoPreplay: false,
          isInitial: false,
        },
      ];
    });
  }, [
    layerKey,
    effectiveMode,
    src,
    enterSrc,
    leaveSrc,
    enterVideoSrc,
    leaveVideoSrc,
    live2dModelSrc,
    expressionCues,
    pixelHybrid,
    blinkLayerSrc,
    contactShadow,
    alt,
    leaveVideoRunSeq,
  ]);

  const handleLeaveDone = useCallback((uid: number) => {
    setActors((prev) => prev.filter((a) => a.uid !== uid));
  }, []);

  const isLive2DActor = (a: StageActorSpec) =>
    a.renderMode === 'live2d' && Boolean(a.live2dModelSrc);
  const isVideoActor = (a: StageActorSpec) =>
    !isLive2DActor(a) && Boolean(a.enterVideoSrc || a.leaveVideoSrc);
  const isStaticActor = (a: StageActorSpec) => !isLive2DActor(a) && !isVideoActor(a);

  const live2dActors = actors.filter(isLive2DActor);
  const videoActors = actors.filter(isVideoActor);
  const staticActors = actors.filter(isStaticActor);
  const shadowActors = staticActors.filter((a) => a.contactShadow);
  const isTransitioning = actors.some((a) => a.status === 'leaving') || leaveVideoRunSeq > 0;
  // 像素角色不做底部水面渐隐：半透明的像素会显得发虚，保持方块边缘锐利
  const allPixelActors =
    staticActors.length > 0 && live2dActors.length === 0 && staticActors.every((a) => Boolean(a.pixelHybrid?.enabled));

  return (
    <div className={`portrait ${className}${isTransitioning ? ' is-transitioning' : ''}`.trim()}>
      <LakeIdleRipple />
      {children}

      {/* 脚底接触阴影：位于水面渐隐遮罩外侧，紧贴脚底地平线正下方 */}
      {shadowActors.length > 0 && (
        <div className="portrait__shadows portrait__parallax" aria-hidden="true">
          {shadowActors.map((actor) => (
            <div
              key={actor.uid}
              ref={(el) => {
                if (el) {
                  shadowNodesRef.current.set(actor.uid, el);
                } else {
                  shadowNodesRef.current.delete(actor.uid);
                }
              }}
              className="portrait__contact-shadow"
            />
          ))}
        </div>
      )}

      {/* 静态立绘与透明背景 Live2D 通道：共享底部水面渐隐遮罩与容器定位 */}
      {(staticActors.length > 0 || live2dActors.length > 0) && (
        <div
          className={`portrait__mask portrait__parallax${allPixelActors ? ' portrait__mask--crisp' : ''}${
            float && !isTransitioning && live2dActors.length === 0 && staticActors.length === 0
              ? ' float'
              : ''
          }`}
        >
          {staticActors.map((actor) => (
            <StaticStageActor
              key={actor.uid}
              actor={actor}
              playEnterOnMount={playEnterOnMount}
              boundsTick={boundsTick}
              leaveRunSeq={actor.status === 'active' ? leaveVideoRunSeq : 0}
              getShadowEl={getShadowEl}
              onLeaveHoldComplete={handleVideoHoldDone}
              onPortraitTap={actor.status === 'active' ? onPortraitTap : undefined}
              onLeaveDone={handleLeaveDone}
            />
          ))}
          {live2dActors.map((actor) => (
            <Live2DStageActor
              key={actor.uid}
              actor={actor}
              cubismCoreSrc={cubismCoreSrc}
              leaveRunSeq={actor.status === 'active' ? leaveVideoRunSeq : 0}
              onLeaveHoldComplete={handleVideoHoldDone}
              onLeaveDone={handleLeaveDone}
            />
          ))}
        </div>
      )}

      {/* 视频流角色通道：动态阶段播视频（multiply 混合），静止阶段 100ms 极速切无损高清 <img> */}
      {videoActors.map((actor) => (
        <VideoStageActor
          key={actor.uid}
          actor={actor}
          playEnterOnMount={playEnterOnMount}
          leaveVideoRunSeq={actor.status === 'active' ? leaveVideoRunSeq : 0}
          onLeaveVideoHoldComplete={handleVideoHoldDone}
          onLeaveDone={handleLeaveDone}
        />
      ))}
    </div>
  );
}
