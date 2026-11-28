import gsap from 'gsap';
import type { ParticleAnimState } from '../components/ParticleField';

export type StartupStageNumber = 1 | 2 | 3 | 4;

export interface TimelineCallbacks {
  onStageChange: (stage: StartupStageNumber) => void;
  onReady: () => void;
}

/**
 * Builds the 8-second 4-stage GSAP timeline:
 * - Stage 1 (0-2s): Awakening — particles gather toward character contour
 * - Stage 2 (2-4s): Waking Glow — simulated lavender eye light & ripple diffusion
 * - Stage 3 (4-6s): Entrance — formal portrait emerges & behind-character halo unfurls
 * - Stage 4 (6-8s): Welcome — GPT badge, READY status, and welcome message enter independently
 */
export function buildStartupTimeline(
  root: HTMLElement,
  animState: ParticleAnimState,
  callbacks: TimelineCallbacks,
): gsap.core.Timeline {
  const q = gsap.utils.selector(root);

  // Reset mutable particle state
  animState.ambientOpacity = 0;
  animState.gatherProgress = 0;
  animState.silhouetteGlow = 0;
  animState.eyeEnergy = 0;
  animState.releaseProgress = 0;

  // Deterministic initial visual states before t = 0
  gsap.set(q('.backdrop-ambient'), { opacity: 0.2 });
  gsap.set(q('.splash-topbar'), { opacity: 0, y: -8 });
  gsap.set(q('.silhouette-mist'), { opacity: 0, scale: 0.9 });

  gsap.set(q('.eye-slit-core'), { opacity: 0, scaleY: 0.04, scaleX: 0.6 });
  gsap.set(q('.eye-flare-h'), { opacity: 0, scaleX: 0.12 });
  gsap.set(q('.eye-ambient-wash'), { opacity: 0, scale: 0.55 });
  gsap.set(q('.eye-ripple'), { opacity: 0, scale: 0.2 });

  gsap.set(q('.halo-aura'), { opacity: 0, scale: 0.65 });
  gsap.set(q('.halo-ring-outer'), { opacity: 0, scale: 0.72, rotation: -18 });
  gsap.set(q('.halo-ring-inner'), { opacity: 0, scale: 0.78, rotation: 16 });
  gsap.set(q('.wing-light-left'), { opacity: 0, scaleX: 0.42, x: 24, transformOrigin: 'right center' });
  gsap.set(q('.wing-light-right'), { opacity: 0, scaleX: 0.42, x: -24, transformOrigin: 'left center' });
  gsap.set(q('.portrait-reveal-wrap'), {
    opacity: 0,
    y: 22,
    filter: 'brightness(1.48) blur(6px)',
  });

  gsap.set(q('.welcome-accent-line'), { opacity: 0, scaleY: 0, transformOrigin: 'top center' });
  gsap.set(q('.ai-badge'), { opacity: 0, x: -16 });
  gsap.set(q('.ready-pill'), { opacity: 0, x: -12, scale: 0.92 });
  gsap.set(q('.character-title, .character-role'), { opacity: 0, y: 16 });
  gsap.set(q('.welcome-card'), { opacity: 0, y: 14 });
  gsap.set(q('.welcome-char'), { opacity: 0, y: 7 });
  gsap.set(q('.splash-actions'), { opacity: 0, y: 12 });

  const tl = gsap.timeline({
    defaults: { ease: 'power2.out' },
  });

  // =========================================================================
  // Stage 1: 初醒 (0.0s – 2.0s)
  // =========================================================================
  tl.addLabel('stage1', 0);
  tl.call(() => callbacks.onStageChange(1), undefined, 0);

  tl.to(q('.backdrop-ambient'), { opacity: 1, duration: 1.6, ease: 'sine.out' }, 0);
  tl.to(q('.splash-topbar'), { opacity: 1, y: 0, duration: 0.7 }, 0.25);
  tl.to(animState, { ambientOpacity: 1, duration: 0.65, ease: 'sine.out' }, 0);
  tl.to(animState, { gatherProgress: 1, duration: 1.85, ease: 'power2.inOut' }, 0.15);
  tl.to(animState, { silhouetteGlow: 0.92, duration: 1.5, ease: 'power2.out' }, 0.45);
  tl.to(q('.silhouette-mist'), { opacity: 0.56, scale: 1, duration: 1.55, ease: 'sine.out' }, 0.45);

  // =========================================================================
  // Stage 2: 苏醒 (2.0s – 4.0s) — simulated lavender eye light & glow wave
  // =========================================================================
  tl.addLabel('stage2', 2.0);
  tl.call(() => callbacks.onStageChange(2), undefined, 2.0);

  tl.to(animState, { eyeEnergy: 1, silhouetteGlow: 1, duration: 1.25, ease: 'power2.out' }, 2.0);
  tl.to(
    q('.eye-slit-core'),
    { opacity: 1, scaleY: 1, scaleX: 1, duration: 0.95, ease: 'power2.out' },
    2.05,
  );
  tl.to(
    q('.eye-flare-h'),
    { opacity: 0.92, scaleX: 1, duration: 0.95, ease: 'power3.out' },
    2.2,
  );
  tl.to(
    q('.eye-ambient-wash'),
    { opacity: 0.78, scale: 1.15, duration: 1.35, ease: 'sine.out' },
    2.25,
  );

  // Expanding lavender ripples
  tl.to(q('.eye-ripple-1'), { opacity: 0.58, duration: 0.35, ease: 'sine.out' }, 2.45);
  tl.to(
    q('.eye-ripple-1'),
    { scale: 2.65, opacity: 0, duration: 1.45, ease: 'power2.out' },
    2.55,
  );
  tl.to(q('.eye-ripple-2'), { opacity: 0.45, duration: 0.35, ease: 'sine.out' }, 2.85);
  tl.to(
    q('.eye-ripple-2'),
    { scale: 2.9, opacity: 0, duration: 1.35, ease: 'power2.out' },
    2.95,
  );

  // =========================================================================
  // Stage 3: 登场 (4.0s – 6.0s) — formal portrait & behind-character halo
  // =========================================================================
  tl.addLabel('stage3', 4.0);
  tl.call(() => callbacks.onStageChange(3), undefined, 4.0);

  // Gently dissolve eye awakening simulation as portrait materializes
  tl.to(
    q('.eye-slit-core, .eye-flare-h, .eye-ambient-wash, .silhouette-mist'),
    { opacity: 0, duration: 0.85, ease: 'sine.inOut' },
    3.95,
  );
  tl.to(animState, { eyeEnergy: 0, duration: 0.8, ease: 'sine.out' }, 4.0);

  // Behind-character halo rings & wing-light expansion
  tl.to(q('.halo-aura'), { opacity: 0.9, scale: 1, duration: 1.55, ease: 'power2.out' }, 4.02);
  tl.to(
    q('.halo-ring-outer'),
    { opacity: 0.92, scale: 1, rotation: 0, duration: 1.65, ease: 'power3.out' },
    4.05,
  );
  tl.to(
    q('.halo-ring-inner'),
    { opacity: 0.86, scale: 1, rotation: 0, duration: 1.5, ease: 'power3.out' },
    4.18,
  );
  tl.to(
    q('.wing-light-left, .wing-light-right'),
    { opacity: 0.8, scaleX: 1, x: 0, duration: 1.05, ease: 'power3.out' },
    4.12,
  );
  tl.to(
    q('.wing-light-left, .wing-light-right'),
    { opacity: 0.44, duration: 0.75, ease: 'sine.inOut' },
    5.2,
  );

  // Formal portrait emerges smoothly without scaling distortion
  tl.to(
    q('.portrait-reveal-wrap'),
    {
      opacity: 1,
      y: 0,
      filter: 'brightness(1) blur(0px)',
      duration: 1.65,
      ease: 'power3.out',
    },
    4.1,
  );

  // Release gathered particles gently into tranquil ambient stardust
  tl.to(animState, { releaseProgress: 1, duration: 2.1, ease: 'power2.inOut' }, 4.45);
  tl.to(animState, { silhouetteGlow: 0.14, duration: 1.8, ease: 'sine.out' }, 4.5);

  // =========================================================================
  // Stage 4: 欢迎界面 (6.0s – 8.0s) — independent UI entrances -> Plan A wait
  // =========================================================================
  tl.addLabel('stage4', 6.0);
  tl.call(() => callbacks.onStageChange(4), undefined, 6.0);

  tl.to(q('.welcome-accent-line'), { opacity: 1, scaleY: 1, duration: 0.52, ease: 'power2.out' }, 6.0);
  tl.to(q('.ai-badge'), { opacity: 1, x: 0, duration: 0.48, ease: 'power3.out' }, 6.12);
  tl.to(q('.ready-pill'), { opacity: 1, x: 0, scale: 1, duration: 0.5, ease: 'back.out(1.4)' }, 6.32);
  tl.to(
    q('.character-title, .character-role'),
    { opacity: 1, y: 0, duration: 0.55, stagger: 0.1, ease: 'power2.out' },
    6.52,
  );
  tl.to(q('.welcome-card'), { opacity: 1, y: 0, duration: 0.55, ease: 'power2.out' }, 6.8);
  tl.to(
    q('.welcome-char'),
    { opacity: 1, y: 0, duration: 0.36, stagger: 0.032, ease: 'power2.out' },
    7.02,
  );
  tl.to(q('.splash-actions'), { opacity: 1, y: 0, duration: 0.52, ease: 'power2.out' }, 7.48);

  tl.call(() => callbacks.onReady(), undefined, 8.0);

  return tl;
}
