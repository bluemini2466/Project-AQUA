export type CharacterZone = 'public' | 'private' | 'local';
export type CharacterRenderMode = 'static' | 'video' | 'live2d';

export interface AnimationStageSpec {
  id: string;
  label: string;
  startSec: number;
  endSec: number;
}

export type StageThemePattern = 'pixel-grid' | 'none';
export type StageThemeRevealOrigin = 'top-left' | 'none';
export type StageThemeStarfield = 'gemini-4point' | 'none';
export type StageThemeEntrySweep = 'purple-starlight' | 'none';
/** 切换到该角色时播放的像素过场特效（每个 AI 可配置不同预设） */
export type StageThemeSwitchFx =
  | 'pixel-wipe'
  | 'bubbles'
  | 'code-rain'
  | 'starlight'
  | 'petals'
  | 'moonlight-ripple'
  | 'terracotta-petals'
  | 'x-crimson-slash'
  | 'caught-bubbles'
  | 'none';

/** 舞台背景预设（每个 AI 可按需启用专属自然氛围背景） */
export type StageThemeBackdrop =
  | 'moonlit-lake'
  | 'warm-reading'
  | 'twilight-gothic'
  | 'sea-salt-kitchen'
  | 'none';

export interface CharacterStageTheme {
  glowPrimary?: string;
  glowSecondary?: string;
  pattern?: StageThemePattern | string;
  auroraCorners?: boolean;
  revealOrigin?: StageThemeRevealOrigin | string;
  starfield?: StageThemeStarfield | string;
  entrySweep?: StageThemeEntrySweep | string;
  switchFx?: StageThemeSwitchFx | string;
  backdrop?: StageThemeBackdrop | string;
  accentColor?: string;
  contactShadow?: boolean;
}

export type PixelHybridMotionStyle = 'lively' | 'restrained' | 'literary' | 'tsundere' | 'foodie';
export type PixelHybridAmbientFx =
  | 'star-twinkle'
  | 'moon-dew'
  | 'autumn-petals'
  | 'gothic-diamonds'
  | 'whale-bubbles';

export interface CharacterPixelHybrid {
  enabled: boolean;
  gridSize?: number;
  pixelSnap?: boolean;
  sparkleOverlay?: boolean;
  ambientFx?: PixelHybridAmbientFx;
  blinkLayer?: string | null;
  motionStyle?: PixelHybridMotionStyle;
}

export interface CharacterTheme {
  bgDeep: string;
  bgMid: string;
  bgRadial: string;
  accentPrimary: string;
  accentGlow: string;
  particlePrimary: string;
  textPrimary: string;
  textSecondary: string;
}

export interface CharacterAudioAssets {
  startupSfx?: string | null;
  voiceGreeting?: string | null;
}

export interface CharacterAssets {
  portrait?: string | null;
  /** 可选进场瞬间过渡帧（如惊讶挥手/打招呼神态）；存在时在新角色登台瞬间短暂亮相后丝滑过渡至常态主立绘 */
  portraitEnter?: string | null;
  /** 可选退场差分立绘（如委屈/不舍神态）；存在时在角色被切走阶段自动交叉淡化显示 */
  portraitLeave?: string | null;
  /** 可选进场过渡视频（如 1440p/4K 纯白底吃惊挥手 -> 元气眨眼 MP4） */
  enterVideo?: string | null;
  /** 可选退场过渡视频（如 1440p/4K 纯白底元气眨眼 -> 鼓脸委屈 MP4） */
  leaveVideo?: string | null;
  /** 可选 Live2D 模型入口文件相对路径（指向 .model3.json） */
  live2dModel?: string | null;
  fallbackPortrait?: string;
  thumbnail?: string | null;
  introVideo?: string | null;
  audio?: CharacterAudioAssets;
}

export interface CharacterReactions {
  /** 被切走退场时的水雾气泡台词（支持单条或多条随机抽取） */
  onLeave?: string | string[];
  /** 从指定前序角色（按短 ID 匹配）切入时的专属联动欢迎台词 */
  from?: Record<string, string>;
  /** Live2D 角色切入 / 切出时依次播放的表情（名称对应 model3.json 的 Expressions[].Name） */
  expressions?: CharacterExpressionCues;
}

/** 表情序列中的一步：表情名，或带停留时长（毫秒）的对象 */
export type CharacterExpressionStep = string | { name: string; holdMs?: number };

export interface CharacterExpressionCues {
  /** 切入：按顺序播放，最后一步停留结束后回到自然待机表情 */
  enter?: CharacterExpressionStep[];
  /** 切出：按顺序播放并停留完，再淡出离场（最后一个表情保持到离场结束） */
  leave?: CharacterExpressionStep[];
}

export interface CharacterReferences {
  turnaround: string;
  formalPortrait: string;
  expressionRef: string;
}

export interface NormalizedAnchor {
  x: number;
  y: number;
}

export interface CharacterAnchors {
  leftEye: NormalizedAnchor;
  rightEye: NormalizedAnchor;
  wingHalo: NormalizedAnchor;
}

export interface CharacterManifest {
  schemaVersion?: string;
  id: string;
  name: string;
  displayName: string;
  badge: string;
  statusText: string;
  roleTitle: string;
  welcomeMessage?: string;
  description?: string;
  edition?: CharacterZone;
  tags?: string[];
  /** 舞台渲染通道模式：默认按资产自动推断或静态立绘，设为 'live2d' 时启用 PIXI Live2D 舞台 */
  renderMode?: CharacterRenderMode;
  /** 指向角色目录下 .model3.json 的相对路径 */
  live2dModel?: string | null;
  theme: CharacterTheme;
  stageTheme?: CharacterStageTheme;
  pixelHybrid?: CharacterPixelHybrid;
  assets: CharacterAssets;
  /** 兼容顶层直接声明可选进退场视频路径 */
  enterVideo?: string | null;
  leaveVideo?: string | null;
  reactions?: CharacterReactions;
  references?: CharacterReferences;
  anchors?: CharacterAnchors;
  animation: {
    mode?: 'gsap-4stage' | 'video-intro' | 'hybrid';
    totalDurationSec: number;
    stages: AnimationStageSpec[];
  };
  extensions?: Record<string, unknown>;
}

export interface LauncherPublicConfig {
  appName: string;
  version: string;
  activeCharacterId: string;
  defaultWelcomeMessage: string;
  splash: {
    allowSkip: boolean;
    autoEnterMainAfterSplash: boolean;
  };
}

export interface CharacterOverride {
  portraitPath?: string;
}

export interface LauncherPrivateConfig {
  activeCharacterId?: string;
  welcomeMessage?: string;
  characterOverrides?: Record<string, CharacterOverride>;
}

export interface CharacterSummary {
  id: string;
  qualifiedId: string;
  zone: CharacterZone;
  name: string;
  displayName: string;
  badge: string;
  statusText: string;
  roleTitle: string;
  edition?: CharacterZone;
  welcomeMessage: string;
  renderMode?: CharacterRenderMode;
  portraitUrl: string | null;
  portraitEnterUrl?: string | null;
  portraitLeaveUrl?: string | null;
  enterVideoUrl?: string | null;
  leaveVideoUrl?: string | null;
  live2dModelUrl?: string | null;
  theme: CharacterTheme;
  stageTheme?: CharacterStageTheme;
  pixelHybrid?: CharacterPixelHybrid;
  pixelHybridBlinkUrl?: string | null;
  /** 独立头像（assets.thumbnail 与主立绘不同时才有） */
  thumbnailUrl?: string | null;
  /** 列表头像裁切中心（由 anchors 两眼中点推算，0~1 归一化） */
  avatarFocus?: NormalizedAnchor;
  reactions?: CharacterReactions;
}

export interface BootstrapPayload {
  appName: string;
  version: string;
  allowSkip: boolean;
  autoEnterMainAfterSplash: boolean;
  hasPrivateConfig: boolean;
  welcomeMessage: string;
  activeCharacterQualifiedId: string;
  activeCharacterZone: CharacterZone;
  activeCharacter: CharacterManifest;
  renderMode?: CharacterRenderMode;
  portraitUrl: string | null;
  portraitEnterUrl?: string | null;
  portraitLeaveUrl?: string | null;
  enterVideoUrl?: string | null;
  leaveVideoUrl?: string | null;
  live2dModelUrl?: string | null;
  cubismCoreUrl?: string | null;
  introVideoUrl?: string | null;
  pixelHybrid?: CharacterPixelHybrid;
  pixelHybridBlinkUrl?: string | null;
  portraitAvailable: boolean;
  characters: CharacterSummary[];
}
