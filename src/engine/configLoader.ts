import demoPortraitUrl from '../../characters/aqua-demo/assets/portrait.svg';
import type { BootstrapPayload, CharacterTheme } from '../types/character';

const FALLBACK_BOOTSTRAP: BootstrapPayload = {
  appName: 'Project AQUA',
  version: '0.2.0',
  allowSkip: true,
  autoEnterMainAfterSplash: false,
  hasPrivateConfig: false,
  welcomeMessage: '又见面了。',
  activeCharacterQualifiedId: 'public:aqua-demo',
  activeCharacterZone: 'public',
  activeCharacter: {
    schemaVersion: '2.0',
    id: 'aqua-demo',
    name: 'AQUA',
    displayName: 'AQUA Demo',
    badge: 'AQUA',
    statusText: 'READY',
    roleTitle: 'Public Sample Companion',
    description: 'Default public sample character for Project AQUA standalone edition.',
    edition: 'public',
    tags: ['public', 'sample', 'default'],
    theme: {
      bgDeep: '#050a18',
      bgMid: '#0d1836',
      bgRadial: '#182754',
      accentPrimary: '#c4b5fd',
      accentGlow: 'rgba(186, 162, 255, 0.42)',
      particlePrimary: '#eef2ff',
      textPrimary: '#f4f7ff',
      textSecondary: '#b7c2df',
    },
    assets: {
      portrait: 'assets/portrait.svg',
      fallbackPortrait: 'assets/portrait.svg',
      thumbnail: 'assets/portrait.svg',
      introVideo: null,
      audio: {
        startupSfx: null,
        voiceGreeting: null,
      },
    },
    anchors: {
      leftEye: { x: 0.435, y: 0.255 },
      rightEye: { x: 0.565, y: 0.255 },
      wingHalo: { x: 0.5, y: 0.43 },
    },
    animation: {
      mode: 'gsap-4stage',
      totalDurationSec: 8,
      stages: [
        { id: 'awakening', label: '初醒', startSec: 0, endSec: 2 },
        { id: 'waking-glow', label: '苏醒', startSec: 2, endSec: 4 },
        { id: 'entrance', label: '登场', startSec: 4, endSec: 6 },
        { id: 'welcome', label: '欢迎界面', startSec: 6, endSec: 8 },
      ],
    },
    extensions: {},
  },
  portraitUrl: demoPortraitUrl,
  introVideoUrl: null,
  portraitAvailable: true,
  characters: [
    {
      id: 'aqua-demo',
      qualifiedId: 'public:aqua-demo',
      zone: 'public',
      name: 'AQUA',
      displayName: 'AQUA Demo',
      badge: 'AQUA',
      statusText: 'READY',
      roleTitle: 'Public Sample Companion',
      edition: 'public',
      welcomeMessage: '又见面了。',
      renderMode: 'static',
      portraitUrl: demoPortraitUrl,
      portraitEnterUrl: null,
      portraitLeaveUrl: null,
      enterVideoUrl: null,
      leaveVideoUrl: null,
      live2dModelUrl: null,
      theme: {
        bgDeep: '#050a18',
        bgMid: '#0d1836',
        bgRadial: '#182754',
        accentPrimary: '#c4b5fd',
        accentGlow: 'rgba(186, 162, 255, 0.42)',
        particlePrimary: '#eef2ff',
        textPrimary: '#f4f7ff',
        textSecondary: '#b7c2df',
      },
    },
  ],
};

export async function loadBootstrap(): Promise<BootstrapPayload> {
  if (window.aquaAPI) {
    return window.aquaAPI.getBootstrap();
  }
  return FALLBACK_BOOTSTRAP;
}

export async function switchCharacter(characterId: string): Promise<BootstrapPayload> {
  if (window.aquaAPI) {
    return window.aquaAPI.selectCharacter(characterId);
  }
  return FALLBACK_BOOTSTRAP;
}

export function applyCharacterTheme(theme: CharacterTheme): void {
  const root = document.documentElement;
  root.style.setProperty('--aqua-bg-deep', theme.bgDeep);
  root.style.setProperty('--aqua-bg-mid', theme.bgMid);
  root.style.setProperty('--aqua-bg-radial', theme.bgRadial);
  root.style.setProperty('--aqua-accent', theme.accentPrimary);
  root.style.setProperty('--aqua-accent-glow', theme.accentGlow);
  root.style.setProperty('--aqua-particle', theme.particlePrimary);
  root.style.setProperty('--aqua-text-primary', theme.textPrimary);
  root.style.setProperty('--aqua-text-secondary', theme.textSecondary);
}
