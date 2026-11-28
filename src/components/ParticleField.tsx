import { useEffect, useRef } from 'react';
import { samplePortraitSilhouette, type SilhouettePoint } from '../engine/silhouetteSampler';
import type { NormalizedAnchor } from '../types/character';

export interface ParticleAnimState {
  ambientOpacity: number;
  gatherProgress: number;
  silhouetteGlow: number;
  eyeEnergy: number;
  releaseProgress: number;
}

interface ParticleFieldProps {
  portraitUrl: string | null;
  eyeCenter: NormalizedAnchor;
  portraitBoxRef: React.RefObject<HTMLDivElement | null>;
  animStateRef: React.MutableRefObject<ParticleAnimState>;
}

interface Particle {
  startX: number;
  startY: number;
  normX: number;
  normY: number;
  releaseAngle: number;
  releaseDist: number;
  driftAmpX: number;
  driftAmpY: number;
  driftSpeed: number;
  phase: number;
  size: number;
  baseAlpha: number;
  isSilhouette: boolean;
  isLavender: boolean;
}

const LOGICAL_W = 1920;
const LOGICAL_H = 1080;

function createGlowSprite(coreHex: string, midRgba: string, size = 28): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  if (ctx) {
    const r = size / 2;
    const grad = ctx.createRadialGradient(r, r, 0, r, r, r);
    grad.addColorStop(0, coreHex);
    grad.addColorStop(0.28, midRgba);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  return c;
}

function seededRand(seed: number): () => number {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

export function ParticleField({
  portraitUrl,
  eyeCenter,
  portraitBoxRef,
  animStateRef,
}: ParticleFieldProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
    canvas.width = Math.round(LOGICAL_W * dpr);
    canvas.height = Math.round(LOGICAL_H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const silverSprite = createGlowSprite('rgba(244, 247, 255, 1)', 'rgba(218, 226, 255, 0.45)');
    const lavenderSprite = createGlowSprite('rgba(232, 224, 255, 1)', 'rgba(186, 162, 255, 0.5)');

    let cancelled = false;
    let rafId = 0;
    let particles: Particle[] = [];

    const buildParticles = (silhouette: SilhouettePoint[]) => {
      const rand = seededRand(20261126);
      const list: Particle[] = [];

      // 1. Silhouette-converging particles (~240)
      for (let i = 0; i < silhouette.length; i++) {
        const pt = silhouette[i];
        const angle = rand() * Math.PI * 2;
        const radius = 380 + rand() * 580;
        list.push({
          startX: 486 + Math.cos(angle) * radius * 1.25,
          startY: 540 + Math.sin(angle) * radius * 0.85,
          normX: pt.x,
          normY: pt.y,
          releaseAngle: Math.atan2(pt.y - 0.5, pt.x - 0.5) + (rand() - 0.5) * 0.7,
          releaseDist: 90 + rand() * 340,
          driftAmpX: 6 + rand() * 14,
          driftAmpY: 8 + rand() * 16,
          driftSpeed: 0.45 + rand() * 0.85,
          phase: rand() * Math.PI * 2,
          size: pt.isEdge ? 6.5 + rand() * 6.5 : 5 + rand() * 5.5,
          baseAlpha: pt.isEdge ? 0.58 + rand() * 0.36 : 0.34 + rand() * 0.32,
          isSilhouette: true,
          isLavender: i % 5 === 0,
        });
      }

      // 2. Persistent background stardust (~75)
      for (let i = 0; i < 75; i++) {
        list.push({
          startX: rand() * LOGICAL_W,
          startY: rand() * LOGICAL_H,
          normX: 0,
          normY: 0,
          releaseAngle: rand() * Math.PI * 2,
          releaseDist: 0,
          driftAmpX: 18 + rand() * 36,
          driftAmpY: 22 + rand() * 44,
          driftSpeed: 0.22 + rand() * 0.48,
          phase: rand() * Math.PI * 2,
          size: 5 + rand() * 8.5,
          baseAlpha: 0.2 + rand() * 0.42,
          isSilhouette: false,
          isLavender: i % 3 === 0,
        });
      }

      particles = list;
    };

    const measurePortraitLogicalBox = () => {
      const box = portraitBoxRef.current;
      const stage = canvas.parentElement;
      if (box && stage) {
        const sRect = stage.getBoundingClientRect();
        const bRect = box.getBoundingClientRect();
        if (sRect.width > 0 && bRect.width > 0) {
          const scale = sRect.width / LOGICAL_W;
          return {
            x: (bRect.left - sRect.left) / scale,
            y: (bRect.top - sRect.top) / scale,
            w: bRect.width / scale,
            h: bRect.height / scale,
          };
        }
      }
      return { x: 246, y: 110, w: 480, h: 860 };
    };

    const startTime = performance.now();

    const renderFrame = (now: number) => {
      if (cancelled) return;
      rafId = requestAnimationFrame(renderFrame);
      if (document.hidden || particles.length === 0) return;

      const t = (now - startTime) * 0.001;
      const state = animStateRef.current;
      const rect = measurePortraitLogicalBox();

      ctx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);
      ctx.globalCompositeOperation = 'lighter';

      const gather = state.gatherProgress;
      const release = state.releaseProgress;
      const silGlow = state.silhouetteGlow;
      const ambOp = state.ambientOpacity;
      const eyeEnergy = state.eyeEnergy;

      const eyeX = rect.x + eyeCenter.x * rect.w;
      const eyeY = rect.y + eyeCenter.y * rect.h;

      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        const driftX = Math.sin(t * p.driftSpeed + p.phase) * p.driftAmpX;
        const driftY = Math.cos(t * p.driftSpeed * 0.85 + p.phase * 1.3) * p.driftAmpY;
        const twinkle = 0.72 + 0.28 * Math.sin(t * 2.1 + p.phase);

        let px: number;
        let py: number;
        let alpha: number;
        let sz = p.size;

        if (!p.isSilhouette) {
          px = (p.startX + driftX + t * 4 * (p.isLavender ? -1 : 1) + LOGICAL_W) % LOGICAL_W;
          py = (p.startY + driftY - t * 6 + LOGICAL_H) % LOGICAL_H;
          alpha = p.baseAlpha * ambOp * twinkle;
        } else {
          const targetX = rect.x + p.normX * rect.w;
          const targetY = rect.y + p.normY * rect.h;

          // Spiral curl during convergence
          const curl = Math.sin(gather * Math.PI) * 58 * Math.cos(p.phase);
          const curlY = Math.sin(gather * Math.PI) * 38 * Math.sin(p.phase);

          const gx = p.startX + (targetX - p.startX) * gather + curl;
          const gy = p.startY + (targetY - p.startY) * gather + curlY;

          // Release outward softly in Stage 3-4 into serene ambient stardust
          const rx = Math.cos(p.releaseAngle) * p.releaseDist * release;
          const ry = Math.sin(p.releaseAngle) * p.releaseDist * release - release * 28;

          const microDriftScale = 1 - gather * 0.78 + release * 1.25;
          px = gx + rx + driftX * microDriftScale;
          py = gy + ry + driftY * microDriftScale;

          const activeStrength = Math.max(0.28, silGlow) * (1 - release * 0.58);
          alpha = p.baseAlpha * Math.min(1, ambOp + gather * 0.8) * activeStrength * twinkle;
          sz = p.size * (0.85 + silGlow * 0.25);
        }

        if (alpha <= 0.015) continue;
        ctx.globalAlpha = Math.min(0.95, alpha);
        const sprite = p.isLavender || eyeEnergy > 0.45 && p.isSilhouette && p.normY < 0.28
          ? lavenderSprite
          : silverSprite;
        ctx.drawImage(sprite, px - sz * 0.5, py - sz * 0.5, sz, sz);
      }

      // Stage 2: subtle orbiting lavender eye-awakening micro-sparks
      if (eyeEnergy > 0.02) {
        const sparkCount = 14;
        for (let k = 0; k < sparkCount; k++) {
          const ang = t * 1.25 + (k / sparkCount) * Math.PI * 2;
          const rad = 22 + (k % 3) * 18 + Math.sin(t * 2.4 + k) * 6;
          const sx = eyeX + Math.cos(ang) * rad * 1.2;
          const sy = eyeY + Math.sin(ang) * rad * 0.75;
          const sSize = 7 + (k % 3) * 3;
          ctx.globalAlpha = eyeEnergy * (0.45 + 0.35 * Math.sin(t * 3 + k));
          ctx.drawImage(lavenderSprite, sx - sSize * 0.5, sy - sSize * 0.5, sSize, sSize);
        }
      }

      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    };

    samplePortraitSilhouette(portraitUrl, 240).then((pts) => {
      if (cancelled) return;
      buildParticles(pts);
      rafId = requestAnimationFrame(renderFrame);
    });

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [portraitUrl, eyeCenter.x, eyeCenter.y, portraitBoxRef, animStateRef]);

  return (
    <canvas
      ref={canvasRef}
      className="particle-canvas"
      width={LOGICAL_W}
      height={LOGICAL_H}
      aria-hidden="true"
    />
  );
}
