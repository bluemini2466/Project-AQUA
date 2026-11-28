export type CharacterZone = 'public' | 'private' | 'local';

export interface AnimationStageSpec {
  id: string;
  label: string;
  startSec: number;
  endSec: number;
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
  portrait: string;
  fallbackPortrait?: string;
  thumbnail?: string | null;
  introVideo?: string | null;
  audio?: CharacterAudioAssets;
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
  description?: string;
  edition?: CharacterZone;
  tags?: string[];
  theme: CharacterTheme;
  assets: CharacterAssets;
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
  portraitUrl: string | null;
  introVideoUrl?: string | null;
  portraitAvailable: boolean;
  characters: CharacterSummary[];
}
