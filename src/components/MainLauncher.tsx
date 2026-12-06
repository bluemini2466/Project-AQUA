import gsap from 'gsap';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from 'react';
import { hasLeaveExpressions } from '../engine/live2dExpressions';
import { applyCharacterTheme, switchCharacter } from '../engine/configLoader';
import type {
  BootstrapPayload,
  CharacterPixelHybrid,
  CharacterReactions,
  CharacterRenderMode,
  CharacterStageTheme,
  CharacterSummary,
  CharacterTheme,
  CharacterZone,
} from '../types/character';
import { PortraitFrame } from './PortraitFrame';
import {
  DayIcon,
  isNightHour,
  normalizeSwitchFx,
  PixelMotes,
  PixelPlatform,
  PixelSwitchFx,
  Typewriter,
} from './PixelUI';
import { Atmosphere, Film, Glint, StageBackdropReveal } from './StageEffects';
import { resolveStageBackdropKey, type StageBackdropKey } from './StageBackdropLayer';

interface MainLauncherProps {
  bootstrap: BootstrapPayload;
  /** 片头开始淡出后为 true：工作台逐层对焦浮现 */
  revealed: boolean;
  onReplaySplash: () => void;
  onSelectCharacter: (characterId: string) => void;
  /** 角色切换或导入角色包完成后，同步最新 bootstrap */
  onBootstrapChange: (next: BootstrapPayload) => void;
  /** 将当前舞台背景主题键同步到共享底层舞台背景层 */
  onBackdropKeyChange?: (key: StageBackdropKey) => void;
}

interface ToastAction {
  label: string;
  muted?: boolean;
  onClick: () => void;
}

interface ToastState {
  message: string;
  actions?: ToastAction[];
}

interface Tap {
  id: number;
  x: number;
  y: number;
}

interface LeaveBubbleState {
  seq: number;
  speakerName: string;
  text: string;
  accent: string;
  /** true 表示正在配合 leaveVideo + 900ms 尾帧驻留持续展示；false 表示开始随角色一同漂移消散 */
  holding: boolean;
}

interface ArrivedContext {
  targetQualifiedId: string;
  prevId: string;
  prevName: string;
}

interface StageActorSnapshot {
  id: string;
  qualifiedId: string;
  name: string;
  displayName: string;
  welcomeMessage: string;
  renderMode?: CharacterRenderMode;
  portraitUrl: string | null;
  portraitEnterUrl: string | null;
  portraitLeaveUrl: string | null;
  enterVideoUrl: string | null;
  leaveVideoUrl: string | null;
  live2dModelUrl: string | null;
  theme: CharacterTheme;
  stageTheme?: CharacterStageTheme;
  pixelHybrid?: CharacterPixelHybrid;
  pixelHybridBlinkUrl?: string | null;
  reactions?: CharacterReactions;
}

interface PendingVideoLeave {
  seq: number;
  targetKey: string;
  targetSnap: StageActorSnapshot | null;
  isSlotTarget: boolean;
  prevId: string;
  prevName: string;
}

const SLOT_KEY = '__aqua-slot__';

const DEFAULT_ON_LEAVE_LINES = [
  '那我先退到水雾旁等你，随时叫我。',
  '先去窗边歇一会儿…忙完记得回来看我。',
];

const PIXEL_POKE_LINES = [
  '喵？被你戳到啦！',
  '别戳啦，尾巴要炸毛咯～',
  '{name}随时待命！',
] as const;

const LITERARY_POKE_LINES = [
  '嗯？唤我吗，刚好读完这一段。',
  '怎么啦，有想一起推敲的新念头了吗？',
  '{name}一直都在认真听你说哦。',
] as const;

const TSUNDERE_POKE_LINES = [
  '喂！别随便戳本小姐的双马尾啊！',
  '哼，手痒的话就去修 Bug，少来招惹我！',
  '才、才不是因为你叫我才理你的，{name}只是刚好有空！',
] as const;

const FOODIE_POKE_LINES = [
  '呜哇！被你抓包啦！这碗大米饭才、才不是偷吃的，是在帮大脑充能！',
  '唔噗！先别抢饭碗呀，{name}把最后两口嚼完就帮你认真干活！',
  '被吓得气泡都要冒出来啦…好啦好啦，分你一半米饭总行了吧！',
] as const;

const DEFAULT_POKE_LINES = [
  '哎呀，被你戳到啦！',
  '嗯？叫我吗，我一直都在哦～',
  '{name}随时待命！',
] as const;

const ZONE_LABEL: Record<CharacterZone, string> = {
  public: '公开',
  private: '私有',
  local: '本地',
};

/** 与主进程短 ID 解析一致：LOCAL > PRIVATE > PUBLIC */
const ZONE_RANK: Record<CharacterZone, number> = {
  local: 0,
  private: 1,
  public: 2,
};

const summaryKey = (c: CharacterSummary) => c.qualifiedId ?? c.id;

/**
 * 同一个角色 ID 在多个分区各有一份时（例如同一角色包分别导入了 PRIVATE 与 LOCAL），
 * 列表只展示一项：优先当前激活的那份，其次按分区优先级。只影响展示，不改动任何分区数据。
 */
function dedupeCharacters(list: CharacterSummary[], activeKey: string): CharacterSummary[] {
  const byId = new Map<string, CharacterSummary>();
  for (const char of list) {
    const prev = byId.get(char.id);
    if (!prev) {
      byId.set(char.id, char);
      continue;
    }
    if (summaryKey(prev) === activeKey) continue;
    if (summaryKey(char) === activeKey || ZONE_RANK[char.zone] < ZONE_RANK[prev.zone]) {
      byId.set(char.id, char);
    }
  }
  return Array.from(byId.values());
}

function pickLeaveLine(reactions: CharacterReactions | undefined, seed: number): string {
  const raw = reactions?.onLeave;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  if (Array.isArray(raw)) {
    const valid = raw.map((s) => s.trim()).filter(Boolean);
    if (valid.length > 0) {
      return valid[seed % valid.length];
    }
  }
  return DEFAULT_ON_LEAVE_LINES[seed % DEFAULT_ON_LEAVE_LINES.length];
}

function greetingByTime(): string {
  const h = new Date().getHours();
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

const pad = (n: number) => String(n).padStart(2, '0');

const reveal = (delay: number): CSSProperties => ({ '--d': `${delay}ms` }) as CSSProperties;

function toActorSnapshot(s: CharacterSummary): StageActorSnapshot {
  return {
    id: s.id,
    qualifiedId: summaryKey(s),
    name: s.name,
    displayName: s.displayName,
    welcomeMessage: s.welcomeMessage,
    renderMode: s.renderMode,
    portraitUrl: s.portraitUrl,
    portraitEnterUrl: s.portraitEnterUrl ?? null,
    portraitLeaveUrl: s.portraitLeaveUrl ?? null,
    enterVideoUrl: s.enterVideoUrl ?? null,
    leaveVideoUrl: s.leaveVideoUrl ?? null,
    live2dModelUrl: s.live2dModelUrl ?? null,
    theme: s.theme,
    stageTheme: s.stageTheme,
    pixelHybrid: s.pixelHybrid,
    pixelHybridBlinkUrl: s.pixelHybridBlinkUrl ?? null,
    reactions: s.reactions,
  };
}

/**
 * 退场水雾吃醋气泡：
 * - 若 `holding === true`（配合退场视频 + 900ms 尾帧驻留），平滑浮现后稳定停留，确保用户从容看完视频表情与台词；
 * - 当 `holding` 转为 `false`（或静态角色即时退场）时，以 GSAP `power3.out` 向右下方轻柔漂移消散。
 */
function LeaveBubbleView({
  bubble,
  onDone,
}: {
  bubble: LeaveBubbleState;
  onDone: (seq: number) => void;
}) {
  const bubbleRef = useRef<HTMLElement>(null);
  const tlRef = useRef<gsap.core.Timeline | null>(null);

  useLayoutEffect(() => {
    const el = bubbleRef.current;
    if (!el) return undefined;
    const reduced = Boolean(el.closest('.aqua-reduce'));

    gsap.set(el, {
      x: reduced ? 0 : -6,
      y: reduced ? 0 : 4,
      z: 0,
      scale: reduced ? 1 : 0.97,
      opacity: 0,
      force3D: true,
    });

    const tl = gsap.timeline();
    tlRef.current = tl;
    tl.to(
      el,
      {
        x: 0,
        y: 0,
        scale: 1,
        opacity: 1,
        duration: 0.22,
        ease: 'power3.out',
        force3D: true,
      },
      0,
    );

    if (!bubble.holding) {
      tl.to(
        el,
        {
          x: reduced ? 0 : 22,
          y: reduced ? 0 : 12,
          opacity: 0,
          duration: 0.48,
          ease: 'power3.out',
          force3D: true,
          onComplete: () => onDone(bubble.seq),
        },
        0.26,
      );
    }

    return () => {
      tl.kill();
      tlRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bubble.seq]);

  useLayoutEffect(() => {
    if (bubble.holding) return undefined;
    const el = bubbleRef.current;
    if (!el) return undefined;
    const reduced = Boolean(el.closest('.aqua-reduce'));

    const fadeTl = gsap.timeline({
      onComplete: () => onDone(bubble.seq),
    });
    fadeTl.to(
      el,
      {
        x: reduced ? 0 : 22,
        y: reduced ? 0 : 12,
        opacity: 0,
        duration: reduced ? 0.2 : 0.48,
        ease: 'power3.out',
        force3D: true,
        overwrite: 'auto',
      },
      0.04,
    );

    return () => {
      fadeTl.kill();
    };
  }, [bubble.holding, bubble.seq, onDone]);

  return (
    <aside
      ref={bubbleRef}
      className="leave-bubble"
      style={{ '--leave-accent': bubble.accent } as CSSProperties}
      role="status"
      aria-live="polite"
    >
      <span className="leave-bubble__speaker">{bubble.speakerName}</span>
      <p className="leave-bubble__text">{bubble.text}</p>
    </aside>
  );
}

export function MainLauncher({
  bootstrap,
  revealed,
  onReplaySplash,
  onBootstrapChange,
  onBackdropKeyChange,
}: MainLauncherProps) {
  const {
    activeCharacter,
    activeCharacterQualifiedId,
    renderMode,
    portraitUrl,
    portraitEnterUrl,
    portraitLeaveUrl,
    enterVideoUrl,
    leaveVideoUrl,
    live2dModelUrl,
    cubismCoreUrl,
    pixelHybridBlinkUrl,
    welcomeMessage,
    characters,
  } = bootstrap;

  const [slotSelected, setSlotSelected] = useState(false);
  const [optimisticTarget, setOptimisticTarget] = useState<StageActorSnapshot | null>(null);
  /** 当前正在播放 leaveVideo + 900ms 尾帧驻留的退场事务；快速连点时可立即打断并跳至最新目标 */
  const [pendingVideoLeave, setPendingVideoLeave] = useState<PendingVideoLeave | null>(null);
  const [leaveBubble, setLeaveBubble] = useState<LeaveBubbleState | null>(null);
  const [arrivedContext, setArrivedContext] = useState<ArrivedContext | null>(null);

  const [importing, setImporting] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [taps, setTaps] = useState<Tap[]>([]);
  const [pokeCaption, setPokeCaption] = useState<{ key: string; seq: number; text: string } | null>(null);

  const toastTimer = useRef<number | undefined>(undefined);
  const pokeTimerRef = useRef<number | undefined>(undefined);
  const pokeSeqRef = useRef(0);
  const switchSeqRef = useRef(0);
  const pendingVideoLeaveRef = useRef<PendingVideoLeave | null>(null);
  pendingVideoLeaveRef.current = pendingVideoLeave;

  const lastToast = useRef<ToastState>({ message: ' ' });
  const tapId = useRef(0);
  if (toast) lastToast.current = toast;

  const bootstrapSnapshot: StageActorSnapshot = useMemo(
    () => ({
      id: activeCharacter.id,
      qualifiedId: activeCharacterQualifiedId ?? activeCharacter.id,
      name: activeCharacter.name,
      displayName: activeCharacter.displayName,
      welcomeMessage,
      renderMode,
      portraitUrl,
      portraitEnterUrl: portraitEnterUrl ?? null,
      portraitLeaveUrl: portraitLeaveUrl ?? null,
      enterVideoUrl: enterVideoUrl ?? null,
      leaveVideoUrl: leaveVideoUrl ?? null,
      live2dModelUrl: live2dModelUrl ?? null,
      theme: activeCharacter.theme,
      stageTheme: activeCharacter.stageTheme,
      pixelHybrid: activeCharacter.pixelHybrid,
      pixelHybridBlinkUrl: pixelHybridBlinkUrl ?? null,
      reactions: activeCharacter.reactions,
    }),
    [
      activeCharacter,
      activeCharacterQualifiedId,
      enterVideoUrl,
      leaveVideoUrl,
      live2dModelUrl,
      pixelHybridBlinkUrl,
      portraitEnterUrl,
      portraitLeaveUrl,
      portraitUrl,
      renderMode,
      welcomeMessage,
    ],
  );

  const visualActor = optimisticTarget ?? bootstrapSnapshot;
  const activeKey = visualActor.qualifiedId;
  // 左侧角色列表高亮：点击瞬间立即响应目标项（即使旧角色正在播放退场视频）
  const effectiveSelectedKey = pendingVideoLeave
    ? pendingVideoLeave.isSlotTarget
      ? SLOT_KEY
      : pendingVideoLeave.targetKey
    : slotSelected
      ? SLOT_KEY
      : activeKey;

  const roster = useMemo(
    () => dedupeCharacters(characters, bootstrapSnapshot.qualifiedId),
    [characters, bootstrapSnapshot.qualifiedId],
  );
  const rosterKeys = useMemo(() => [...roster.map(summaryKey), SLOT_KEY], [roster]);
  const selectedIndex = Math.max(0, rosterKeys.indexOf(effectiveSelectedKey));

  const summaryByKey = useMemo(() => {
    const map = new Map<string, CharacterSummary>();
    for (const c of characters) {
      map.set(summaryKey(c), c);
      if (!map.has(c.id)) map.set(c.id, c);
    }
    return map;
  }, [characters]);

  /* ---------- 提示条 ---------- */
  const hideToast = useCallback(() => {
    window.clearTimeout(toastTimer.current);
    setToast(null);
  }, []);

  const showToast = useCallback((message: string, actions?: ToastAction[]) => {
    window.clearTimeout(toastTimer.current);
    setToast({ message, actions });
    toastTimer.current = window.setTimeout(() => setToast(null), actions ? 12000 : 2800);
  }, []);

  const clearPokeCaption = useCallback(() => {
    window.clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = undefined;
    setPokeCaption(null);
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(toastTimer.current);
      window.clearTimeout(pokeTimerRef.current);
    },
    [],
  );

  const handleBubbleDone = useCallback((seq: number) => {
    setLeaveBubble((cur) => (cur && cur.seq === seq ? null : cur));
  }, []);

  /** 提交目标角色登台并持久化主进程配置 */
  const commitStageSwitch = useCallback(
    (
      seq: number,
      targetKey: string,
      targetSnap: StageActorSnapshot | null,
      isSlotTarget: boolean,
      prevId: string,
      prevName: string,
    ) => {
      setPendingVideoLeave(null);
      setLeaveBubble((cur) => (cur ? { ...cur, holding: false } : null));
      clearPokeCaption();

      if (isSlotTarget) {
        setSlotSelected(true);
        return;
      }

      setSlotSelected(false);
      if (targetSnap) {
        applyCharacterTheme(targetSnap.theme);
        setArrivedContext({
          targetQualifiedId: targetSnap.qualifiedId,
          prevId,
          prevName,
        });
        setOptimisticTarget(targetSnap);
      }

      switchCharacter(targetKey)
        .then((nextPayload) => {
          if (switchSeqRef.current !== seq) return;
          setArrivedContext({
            targetQualifiedId: nextPayload.activeCharacterQualifiedId,
            prevId,
            prevName,
          });
          setOptimisticTarget(null);
          onBootstrapChange(nextPayload);
        })
        .catch((err: unknown) => {
          if (switchSeqRef.current !== seq) return;
          console.error('[aqua] Failed to switch character:', err);
          setOptimisticTarget(null);
          applyCharacterTheme(bootstrapSnapshot.theme);
        });
    },
    [bootstrapSnapshot.theme, onBootstrapChange],
  );

  /** 当退场视频播放完毕并完成 900ms 委屈尾帧驻留后，自动衔接淡出与新角色进场 */
  const handleLeaveVideoHoldComplete = useCallback(
    (completedSeq: number) => {
      const pending = pendingVideoLeaveRef.current;
      if (!pending || pending.seq !== completedSeq || switchSeqRef.current !== completedSeq) {
        return;
      }
      commitStageSwitch(
        pending.seq,
        pending.targetKey,
        pending.targetSnap,
        pending.isSlotTarget,
        pending.prevId,
        pending.prevName,
      );
    },
    [commitStageSwitch],
  );

  /* ---------- 角色切换状态机（支持视频流退场 900ms 驻留 + 快速连点零排队打断） ---------- */
  const selectKey = useCallback(
    (key: string) => {
      const inFlight = pendingVideoLeaveRef.current;

      // 若用户点击当前已在场且未处于退场中的同一角色，忽略无意义重入
      if (!inFlight) {
        if (key === SLOT_KEY && slotSelected) return;
        if (key !== SLOT_KEY && !slotSelected && key === activeKey) return;
      } else {
        // 快速连点打断：若用户在退场视频中途再次点击，若点回原角色则直接取消退场并重播进场；若点其他角色则立即跳过等待直达最新目标！
        const seq = ++switchSeqRef.current;
        setPendingVideoLeave(null);
        setLeaveBubble((cur) => (cur ? { ...cur, holding: false } : null));

        if (key === SLOT_KEY) {
          setSlotSelected(true);
          return;
        }

        const nextSummary = summaryByKey.get(key);
        const nextSnap = nextSummary ? toActorSnapshot(nextSummary) : null;

        if (!slotSelected && key === activeKey) {
          // 用户在退场视频中途反悔点回当前角色：恢复满状态留在舞台
          setLeaveBubble(null);
          return;
        }

        commitStageSwitch(seq, key, nextSnap, false, inFlight.prevId, inFlight.prevName);
        return;
      }

      const seq = ++switchSeqRef.current;
      clearPokeCaption();
      const isSlotTarget = key === SLOT_KEY;
      const nextSummary = isSlotTarget ? undefined : summaryByKey.get(key);
      const nextSnap = nextSummary ? toActorSnapshot(nextSummary) : null;

      // 从空槽位切回角色：无需退场气泡或退场等待，直接登台
      if (slotSelected) {
        commitStageSwitch(seq, key, nextSnap, isSlotTarget, visualActor.id, visualActor.name);
        return;
      }

      const prevActor = visualActor;
      const hasLeaveVideo = Boolean(prevActor.leaveVideoUrl);
      const hasLive2DLeaveCue =
        prevActor.renderMode === 'live2d' &&
        Boolean(prevActor.live2dModelUrl) &&
        hasLeaveExpressions(prevActor.reactions?.expressions);
      const hasStaticLeavePose =
        prevActor.renderMode !== 'live2d' &&
        !hasLeaveVideo &&
        Boolean(prevActor.portraitLeaveUrl);

      // 分支 A：当前角色配置了退场视频（leaveVideo）、Live2D 切出表情序列、或静态切出差分立绘
      // -> 先播放退场视频 / 情绪差分动效并同步浮现告别气泡 -> 驻留结束后淡出并衔接新角色进场
      if (hasLeaveVideo || hasLive2DLeaveCue || hasStaticLeavePose) {
        setLeaveBubble({
          seq,
          speakerName: prevActor.name,
          text: pickLeaveLine(prevActor.reactions, seq),
          accent: prevActor.theme.accentPrimary,
          holding: true,
        });
        setPendingVideoLeave({
          seq,
          targetKey: key,
          targetSnap: nextSnap,
          isSlotTarget,
          prevId: prevActor.id,
          prevName: prevActor.name,
        });
        return;
      }

      // 分支 B：未配置视频的角色 -> 保持原有 0ms 同步切换 + GSAP Overlap 过渡逻辑不变
      setLeaveBubble({
        seq,
        speakerName: prevActor.name,
        text: pickLeaveLine(prevActor.reactions, seq),
        accent: prevActor.theme.accentPrimary,
        holding: false,
      });
      commitStageSwitch(seq, key, nextSnap, isSlotTarget, prevActor.id, prevActor.name);
    },
    [activeKey, clearPokeCaption, commitStageSwitch, slotSelected, summaryByKey, visualActor],
  );

  // ↑ / ↓ 在角色列表中切换（支持快速连续按键打断）
  useEffect(() => {
    if (!revealed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      selectKey(rosterKeys[(selectedIndex + step + rosterKeys.length) % rosterKeys.length]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [revealed, rosterKeys, selectedIndex, selectKey]);

  const handleReplay = useCallback(() => {
    switchSeqRef.current += 1;
    setSlotSelected(false);
    setPendingVideoLeave(null);
    setOptimisticTarget(null);
    setLeaveBubble(null);
    clearPokeCaption();
    onReplaySplash();
  }, [clearPokeCaption, onReplaySplash]);

  /* ---------- 导入角色包（主进程弹出文件选择框，沿用现有 IPC） ---------- */
  const runImport = useCallback(
    async (confirmOverwriteToken?: string) => {
      const api = window.aquaAPI;
      if (!api) {
        showToast('导入角色包仅在桌面应用中可用');
        return;
      }
      if (importing) return;
      setImporting(true);
      try {
        const res = await api.importCharacterZip(confirmOverwriteToken ? { confirmOverwriteToken } : undefined);
        if (res.ok) {
          if (res.bootstrap) {
            setPendingVideoLeave(null);
            setOptimisticTarget(null);
            onBootstrapChange(res.bootstrap);
          }
          const name = res.character?.displayName ?? res.charId ?? '新角色';
          showToast(`已导入「${name}」，可以在左下角的列表里切换`);
          return;
        }
        if (res.code === 'CANCELLED') return;
        if (res.code === 'CONFLICT_LOCAL_EXISTS' && res.confirmOverwriteToken) {
          const token = res.confirmOverwriteToken;
          const name = res.existingCharacter?.displayName ?? res.charId ?? '同名角色';
          showToast(`本地已经有「${name}」了，要覆盖吗？`, [
            { label: '覆盖导入', onClick: () => void runImport(token) },
            { label: '取消', muted: true, onClick: hideToast },
          ]);
          return;
        }
        showToast(`没能导入：${res.message}`);
      } catch {
        showToast('导入失败，请稍后再试');
      } finally {
        setImporting(false);
      }
    },
    [hideToast, importing, onBootstrapChange, showToast],
  );

  /* ---------- 点击空白处：荡开一圈水波 ---------- */
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!revealed) return;
    if ((event.target as HTMLElement).closest('button, a, input, nav, .toast, .portrait__actor-box--interactive')) return;
    const id = ++tapId.current;
    setTaps((list) => [...list.slice(-4), { id, x: event.clientX, y: event.clientY }]);
    window.setTimeout(() => setTaps((list) => list.filter((t) => t.id !== id)), 1800);
  };

  /* ---------- 点击角色立绘：轻跳冒像素符号 + 临时随机互动台词（3s 后复原） ---------- */
  const handlePortraitTap = useCallback(() => {
    if (slotSelected || pendingVideoLeaveRef.current) return;
    const motionStyle = visualActor.pixelHybrid?.motionStyle;
    const pool =
      motionStyle === 'literary'
        ? LITERARY_POKE_LINES
        : motionStyle === 'tsundere'
          ? TSUNDERE_POKE_LINES
          : motionStyle === 'foodie'
            ? FOODIE_POKE_LINES
            : visualActor.pixelHybrid?.enabled
              ? PIXEL_POKE_LINES
              : DEFAULT_POKE_LINES;
    const prevText = pokeCaption?.key === visualActor.qualifiedId ? pokeCaption.text : null;
    const candidates = pool
      .map((tpl) => tpl.replace(/\{name\}/g, visualActor.name))
      .filter((line) => line !== prevText);
    const chosen =
      candidates.length > 0
        ? candidates[Math.floor(Math.random() * candidates.length)]
        : pool[0].replace(/\{name\}/g, visualActor.name);

    window.clearTimeout(pokeTimerRef.current);
    const seq = ++pokeSeqRef.current;
    setPokeCaption({ key: visualActor.qualifiedId, seq, text: chosen });
    pokeTimerRef.current = window.setTimeout(() => {
      if (pokeSeqRef.current === seq) {
        setPokeCaption(null);
      }
    }, 3000);
  }, [pokeCaption, slotSelected, visualActor.name, visualActor.pixelHybrid?.enabled, visualActor.pixelHybrid?.motionStyle, visualActor.qualifiedId]);

  const linkedGreeting = useMemo(() => {
    if (!arrivedContext || arrivedContext.targetQualifiedId !== visualActor.qualifiedId) {
      return null;
    }
    const fromMap = visualActor.reactions?.from;
    if (!fromMap) return null;
    const matched = fromMap[arrivedContext.prevId];
    return typeof matched === 'string' && matched.trim().length > 0 ? matched.trim() : null;
  }, [arrivedContext, visualActor.qualifiedId, visualActor.reactions?.from]);

  const stageKey = slotSelected ? SLOT_KEY : visualActor.qualifiedId;
  const stageName = slotSelected ? '新角色' : visualActor.name;
  const activePokeLine =
    !slotSelected && pokeCaption?.key === visualActor.qualifiedId ? pokeCaption.text : null;
  const stageStatus = slotSelected
    ? '这里还空着。导入一个角色包，给它一张面孔。'
    : (activePokeLine ?? linkedGreeting ?? visualActor.welcomeMessage);
  const isLeavingMood =
    Boolean(pendingVideoLeave) &&
    !slotSelected &&
    Boolean(visualActor.portraitLeaveUrl) &&
    Boolean(visualActor.stageTheme);

  const night = isNightHour();
  const activeSummary = slotSelected ? undefined : summaryByKey.get(visualActor.qualifiedId);
  const rawBadge = activeSummary?.badge?.trim();
  // 徽章与名字相同（大小写不敏感）时不重复显示
  const stageBadge = rawBadge && rawBadge.toLowerCase() !== visualActor.name.trim().toLowerCase() ? rawBadge : null;
  // 每个 AI 角色可在 character.json 的 stageTheme.switchFx 里指定专属过场；
  // 未指定时：已有专属入场幕布（entrySweep）的角色不叠加，其余默认像素方块波
  const switchFxPreset =
    normalizeSwitchFx(visualActor.stageTheme?.switchFx) ??
    (visualActor.stageTheme?.entrySweep && visualActor.stageTheme.entrySweep !== 'none' ? 'none' : 'pixel-wipe');
  const switchFxKey = revealed && !slotSelected && !pendingVideoLeave ? visualActor.qualifiedId : null;

  const activeBackdropKey: StageBackdropKey = slotSelected
    ? 'default'
    : resolveStageBackdropKey(visualActor.stageTheme);
  const isMoonlitLake = activeBackdropKey === 'moonlit-lake';
  const isWarmReading = activeBackdropKey === 'warm-reading';
  const isTwilightGothic = activeBackdropKey === 'twilight-gothic';
  const isSeaSaltKitchen = activeBackdropKey === 'sea-salt-kitchen';

  useEffect(() => {
    onBackdropKeyChange?.(activeBackdropKey);
  }, [activeBackdropKey, onBackdropKeyChange]);

  return (
    <div
      className={`launcher${revealed ? ' is-revealed' : ''}${isMoonlitLake ? ' launcher--moonlit-lake' : ''}${
        isWarmReading ? ' launcher--warm-reading' : ''
      }${isTwilightGothic ? ' launcher--twilight-gothic' : ''}${
        isSeaSaltKitchen ? ' launcher--sea-salt-kitchen' : ''
      }`}
      data-aqua-view="main"
      onPointerDown={onPointerDown}
    >
      {/* —— 氛围 —— */}
      <div className="launcher__atmo">
        <StageBackdropReveal
          stageTheme={slotSelected ? undefined : visualActor.stageTheme}
          revealed={revealed}
          leavingMood={isLeavingMood}
        />
        <Atmosphere
          stageTheme={slotSelected ? undefined : visualActor.stageTheme}
          leavingMood={isLeavingMood}
        />
        <PixelMotes night={night} />
      </div>
      <Glint />
      <Film />
      <PixelSwitchFx
        playKey={switchFxKey}
        preset={switchFxPreset}
        accent={visualActor.stageTheme?.accentColor ?? visualActor.theme.accentPrimary}
      />

      {/* —— 顶栏 —— */}
      <header className="launcher__header reveal" style={reveal(0)}>
        <div className="brand">
          <span className="brand__mark">AQUA</span>
          <span className="brand__greet">
            <DayIcon night={night} />
            {greetingByTime()}，今天也辛苦啦
          </span>
        </div>
        <div className="launcher__actions">
          <button type="button" className="px-btn px-btn--small" disabled={importing} onClick={() => void runImport()}>
            {importing ? '正在导入…' : '+ 导入角色'}
          </button>
          <button type="button" className="px-btn px-btn--small" data-testid="replay-splash-btn" onClick={handleReplay}>
            重播片头
          </button>
        </div>
      </header>

      {/* —— 舞台 —— */}
      <main className="launcher__stage">
        <div className="launcher__center reveal" style={reveal(80)}>
          {/* 注意：stage-figure-anchor 不设 transform/filter 隔离属性，保证内部视频 mix-blend-mode: multiply 直通底层水光 */}
          <div className="stage-figure-anchor">
            <PortraitFrame
              src={slotSelected ? null : visualActor.portraitUrl}
              enterSrc={slotSelected ? null : visualActor.portraitEnterUrl}
              leaveSrc={slotSelected ? null : visualActor.portraitLeaveUrl}
              enterVideoSrc={slotSelected ? null : visualActor.enterVideoUrl}
              leaveVideoSrc={slotSelected ? null : visualActor.leaveVideoUrl}
              renderMode={slotSelected ? 'static' : visualActor.renderMode}
              live2dModelSrc={slotSelected ? null : visualActor.live2dModelUrl}
              expressionCues={slotSelected ? undefined : visualActor.reactions?.expressions}
              cubismCoreSrc={cubismCoreUrl ?? null}
              pixelHybrid={slotSelected ? undefined : visualActor.pixelHybrid}
              blinkLayerSrc={slotSelected ? null : visualActor.pixelHybridBlinkUrl ?? null}
              contactShadow={slotSelected ? false : Boolean(visualActor.stageTheme?.contactShadow)}
              alt={slotSelected ? '' : visualActor.displayName}
              layerKey={stageKey}
              leaveVideoRunSeq={pendingVideoLeave?.seq ?? 0}
              onLeaveVideoHoldComplete={handleLeaveVideoHoldComplete}
              onPortraitTap={slotSelected || Boolean(pendingVideoLeave) ? undefined : handlePortraitTap}
              float={false}
            >
              <PixelPlatform />
            </PortraitFrame>

            {/* —— 退场半透明水雾感吃醋气泡 —— */}
            {leaveBubble && !slotSelected && (
              <LeaveBubbleView
                key={leaveBubble.seq}
                bubble={leaveBubble}
                onDone={handleBubbleDone}
              />
            )}
          </div>

          <div className="launcher__caption parallax-caption">
            <div key={stageKey} className="launcher__caption-inner">
              <section
                className={`dialog soft-in${slotSelected ? ' is-muted' : ''}${
                  activePokeLine ? ' is-poke-reaction' : linkedGreeting ? ' is-linked-reaction' : ''
                }`}
                aria-live="polite"
              >
                <h1 className="dialog__name" aria-label={stageName}>
                  {[...stageName].map((ch, i) => (
                    <span key={i} aria-hidden="true" className="letter" style={{ animationDelay: `${20 + i * 36}ms` }}>
                      {ch}
                    </span>
                  ))}
                  {stageBadge && <span className="dialog__badge">{stageBadge}</span>}
                </h1>
                <p className="dialog__text">
                  <Typewriter
                    key={`${stageKey}-${activePokeLine ? `poke-${pokeCaption?.seq}` : linkedGreeting ? 'linked' : 'default'}`}
                    text={stageStatus}
                  />
                </p>
              </section>
              <div className="launcher__cta soft-in" style={{ animationDelay: '170ms' }}>
                {slotSelected ? (
                  <button type="button" className="px-btn px-btn--ghost" disabled={importing} onClick={() => void runImport()}>
                    导入角色包
                  </button>
                ) : (
                  <button
                    type="button"
                    className="px-btn px-btn--primary"
                    onClick={() => showToast(`对话功能即将开放，${visualActor.name} 会在这里等你`)}
                  >
                    开始对话
                    <span className="px-btn__arrow" aria-hidden="true">
                      ▶
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* —— AI 伙伴栏：每张卡片是一个 AI 启动入口 —— */}
      <nav className="roster reveal" style={reveal(220)} aria-label="AI 伙伴">
        <div className="roster__head">
          <span>AI 伙伴</span>
          <span className="roster__count">
            {pad(selectedIndex + 1)}/{pad(rosterKeys.length)}
          </span>
        </div>
        <ul className="roster__list">
          {roster.map((char) => {
            const key = summaryKey(char);
            const zone = ZONE_LABEL[char.zone ?? char.edition ?? 'public'];
            return (
              <li key={key}>
                <RosterItem
                  label={char.displayName}
                  note={`${zone} · ${char.roleTitle}`}
                  badge={char.badge}
                  accent={char.theme.accentPrimary}
                  avatarUrl={char.thumbnailUrl ?? char.portraitUrl}
                  avatarIsThumbnail={Boolean(char.thumbnailUrl)}
                  avatarFocus={char.avatarFocus}
                  pixelAvatar={Boolean(char.pixelHybrid?.enabled)}
                  active={key === effectiveSelectedKey}
                  onSelect={() => selectKey(key)}
                />
              </li>
            );
          })}
          <li>
            <RosterItem
              label="空位 · 添加新伙伴"
              note="导入 .zip 角色包后出现在这里"
              active={effectiveSelectedKey === SLOT_KEY}
              onSelect={() => selectKey(SLOT_KEY)}
            />
          </li>
        </ul>
        <div className="roster__hint" aria-hidden="true">
          ↑ ↓ 切换伙伴
        </div>
      </nav>

      {/* —— 右下署名 —— */}
      <div className="credits reveal" style={reveal(300)}>
        <div>Give every AI a face.</div>
        <div>Give every encounter a little warmth.</div>
      </div>

      {/* —— 点击水波 —— */}
      {taps.map((t) => (
        <span key={t.id} className="tap" style={{ left: t.x, top: t.y }} aria-hidden="true">
          {TAP_SPARKS.map(([dx, dy], i) => (
            <span key={i} className="tap__spark" style={{ '--dx': `${dx}px`, '--dy': `${dy}px` } as CSSProperties} />
          ))}
        </span>
      ))}

      {/* —— 提示条 —— */}
      <div className="toast-dock" role="status" aria-live="polite">
        <div className={`toast${toast ? ' is-visible' : ''}`}>
          <span>{lastToast.current.message}</span>
          {lastToast.current.actions?.map((action) => (
            <button
              key={action.label}
              type="button"
              className={`toast__action${action.muted ? ' is-muted' : ''}`}
              tabIndex={toast ? 0 : -1}
              onClick={() => {
                hideToast();
                action.onClick();
              }}
            >
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** 点击空白处迸出的 8 颗像素火花（方向 × 距离） */
const TAP_SPARKS: readonly (readonly [number, number])[] = [
  [0, -34], [24, -24], [34, 0], [24, 24], [0, 34], [-24, 24], [-34, 0], [-24, -24],
];

function RosterItem({
  label,
  note,
  badge,
  accent,
  avatarUrl,
  avatarIsThumbnail = false,
  avatarFocus,
  pixelAvatar = false,
  active,
  onSelect,
}: {
  label: string;
  note: string;
  badge?: string;
  accent?: string;
  avatarUrl?: string | null;
  /** true：作者提供了独立头像，直接铺满；false：从立绘按脸部锚点放大裁切 */
  avatarIsThumbnail?: boolean;
  avatarFocus?: { x: number; y: number };
  pixelAvatar?: boolean;
  active: boolean;
  onSelect: () => void;
}) {
  const [avatarFailed, setAvatarFailed] = useState(false);
  const isSlot = accent === undefined;
  const initial = [...label.replace(/^[^\p{L}\p{N}]+/u, '')][0] ?? '?';
  // 立绘裁头像：以脸部锚点为中心放大，再平移到头像框正中
  const avatarStyle: CSSProperties | undefined =
    avatarIsThumbnail || pixelAvatar || !avatarFocus
      ? undefined
      : {
          objectPosition: `${avatarFocus.x * 100}% ${avatarFocus.y * 100}%`,
          transformOrigin: `${avatarFocus.x * 100}% ${avatarFocus.y * 100}%`,
          transform: `translate(${(0.5 - avatarFocus.x) * 100}%, ${(0.5 - avatarFocus.y) * 100}%) scale(2.6)`,
        };
  return (
    <button
      type="button"
      className={`roster__item${active ? ' is-active' : ''}${isSlot ? ' is-slot' : ''}`}
      style={accent ? ({ '--item-accent': accent } as CSSProperties) : undefined}
      aria-pressed={active}
      title={label}
      onClick={onSelect}
    >
      <span className="roster__cursor" aria-hidden="true">
        ▶
      </span>
      <span
        className={`roster__avatar${pixelAvatar ? ' is-pixel' : ''}${avatarIsThumbnail ? ' is-thumb' : ''}`}
        aria-hidden="true"
      >
        {isSlot ? (
          <span className="roster__avatar-plus">+</span>
        ) : avatarUrl && !avatarFailed ? (
          <img src={avatarUrl} alt="" draggable={false} style={avatarStyle} onError={() => setAvatarFailed(true)} />
        ) : (
          <span className="roster__avatar-initial">{initial}</span>
        )}
      </span>
      <span className="roster__text">
        <span className="roster__label">{label}</span>
        <span className="roster__note">
          {badge && <span className="roster__badge">{badge}</span>}
          <span className="roster__note-text">{note}</span>
        </span>
      </span>
    </button>
  );
}
