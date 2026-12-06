import { memo, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { StageThemeSwitchFx } from '../types/character';

/* ==========================================================================
   v0.4「暖光像素」组件集：
   - PixelSwitchFx   切换 AI 角色时的专属像素过场（stageTheme.switchFx 可配置）
   - PixelPlatform   角色脚下的像素软垫
   - PixelMotes      缓慢上浮的暖色光尘（夜间变萤火）
   - Typewriter      RPG 对话框逐字打出
   - DayIcon         按时段切换的像素太阳 / 月亮
   ========================================================================== */

/** 每个画布像素放大为 4 个 CSS 像素，配合 image-rendering: pixelated 得到真正的方块颗粒 */
const FX_SCALE = 4;

export const SWITCH_FX_PRESETS: readonly StageThemeSwitchFx[] = [
  'pixel-wipe',
  'bubbles',
  'code-rain',
  'starlight',
  'petals',
  'moonlight-ripple',
  'terracotta-petals',
  'x-crimson-slash',
  'caught-bubbles',
  'none',
];

export function normalizeSwitchFx(raw: string | undefined | null): StageThemeSwitchFx | null {
  if (!raw) return null;
  return (SWITCH_FX_PRESETS as readonly string[]).includes(raw) ? (raw as StageThemeSwitchFx) : null;
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.replace(/./g, (c) => c + c);
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function mixRgb(a: [number, number, number], b: [number, number, number], t: number): string {
  const c = a.map((v, i) => Math.round(v + (b[i] - v) * t));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

/** 由角色主题色派生一组 4 色像素调色板：主色 / 浅色 / 奶白 / 暖杏 */
function buildPalette(accent: string): string[] {
  const base = hexToRgb(accent) ?? [196, 181, 253];
  return [mixRgb(base, [0, 0, 0], 0.08), mixRgb(base, [255, 255, 255], 0.45), '#fffaf0', '#ffd8a8'];
}

/** 可复现的伪随机数，保证同一预设每次播放的“编排”一致 */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const easeOut = (t: number) => 1 - (1 - t) * (1 - t) * (1 - t);

type Drawer = (ctx: CanvasRenderingContext2D, t: number, w: number, h: number, origin?: FxOrigin) => void;

interface FxOrigin {
  x: number;
  y: number;
}

function createDrawer(
  preset: StageThemeSwitchFx,
  palette: string[],
  seed: number,
  initialOrigin?: FxOrigin,
): { draw: Drawer; duration: number } {
  const rand = rng(seed);
  const px = (ctx: CanvasRenderingContext2D, x: number, y: number, s = 1) => ctx.fillRect(Math.round(x), Math.round(y), s, s);

  switch (preset) {
    case 'bubbles': {
      // 水泡：从底部升起的像素气泡，带一格高光，左右轻摆
      const bubbles = Array.from({ length: 46 }, () => ({
        x: rand(),
        r: 2 + Math.floor(rand() * 4),
        delay: rand() * 0.45,
        speed: 0.75 + rand() * 0.6,
        sway: 2 + rand() * 4,
        phase: rand() * Math.PI * 2,
        color: palette[Math.floor(rand() * 2)],
      }));
      return {
        duration: 1500,
        draw: (ctx, t, w, h) => {
          for (const b of bubbles) {
            const p = clamp01((t - b.delay) / (1 - b.delay));
            if (p <= 0) continue;
            const y = h + b.r * 2 - easeOut(p) * (h * 0.95) * b.speed;
            const x = b.x * w + Math.sin(p * 9 + b.phase) * b.sway;
            ctx.globalAlpha = p > 0.7 ? (1 - p) / 0.3 : 0.9;
            ctx.fillStyle = b.color;
            // 像素圆环：按半径逐格画外圈
            const steps = Math.max(12, b.r * 8);
            for (let a = 0; a < steps; a += 1) {
              const ang = (a / steps) * Math.PI * 2;
              px(ctx, x + Math.cos(ang) * b.r, y + Math.sin(ang) * b.r);
            }
            ctx.fillStyle = '#ffffff';
            px(ctx, x - b.r * 0.4, y - b.r * 0.5);
          }
        },
      };
    }

    case 'code-rain': {
      // 代码雨：一列列 3×5 的像素“字形”自上而下落下，头部发亮、尾部渐隐
      const cols = Array.from({ length: 34 }, () => ({
        x: rand(),
        delay: rand() * 0.4,
        speed: 0.9 + rand() * 0.8,
        len: 4 + Math.floor(rand() * 6),
        glyphs: Array.from({ length: 12 }, () => Math.floor(rand() * 32767)),
      }));
      const drawGlyph = (ctx: CanvasRenderingContext2D, x: number, y: number, bits: number) => {
        for (let i = 0; i < 15; i += 1) {
          if (bits & (1 << i)) px(ctx, x + (i % 3), y + Math.floor(i / 3));
        }
      };
      return {
        duration: 1500,
        draw: (ctx, t, w, h) => {
          for (const c of cols) {
            const p = clamp01((t - c.delay) / (1 - c.delay));
            if (p <= 0) continue;
            const headY = -10 + p * (h + 60) * c.speed;
            const x = Math.round(c.x * (w - 4));
            const fade = p > 0.75 ? (1 - p) / 0.25 : 1;
            for (let k = 0; k < c.len; k += 1) {
              const gy = headY - k * 7;
              if (gy < -6 || gy > h) continue;
              ctx.globalAlpha = fade * (k === 0 ? 1 : 0.75 * (1 - k / c.len));
              ctx.fillStyle = k === 0 ? '#ffffff' : palette[k % 2];
              drawGlyph(ctx, x, Math.round(gy), c.glyphs[(k + Math.floor(p * 20)) % c.glyphs.length]);
            }
          }
        },
      };
    }

    case 'starlight': {
      // 星光：像素十字星从舞台中心向外迸散并闪烁
      const stars = Array.from({ length: 30 }, () => ({
        ang: rand() * Math.PI * 2,
        dist: 0.18 + rand() * 0.42,
        size: 1 + Math.floor(rand() * 3),
        delay: rand() * 0.25,
        color: palette[Math.floor(rand() * palette.length)],
      }));
      return {
        duration: 1300,
        draw: (ctx, t, w, h) => {
          const cx = w / 2;
          const cy = h * 0.42;
          for (const s of stars) {
            const p = clamp01((t - s.delay) / (1 - s.delay));
            if (p <= 0) continue;
            const d = easeOut(p) * s.dist * Math.min(w, h * 1.6);
            const x = cx + Math.cos(s.ang) * d;
            const y = cy + Math.sin(s.ang) * d * 0.7;
            const twinkle = Math.floor(p * 10) % 2 === 0 ? 1 : 0.55;
            ctx.globalAlpha = (p > 0.6 ? (1 - p) / 0.4 : 1) * twinkle;
            ctx.fillStyle = s.color;
            const arm = s.size + 1;
            px(ctx, x, y);
            for (let k = 1; k <= arm; k += 1) {
              px(ctx, x + k, y);
              px(ctx, x - k, y);
              px(ctx, x, y + k);
              px(ctx, x, y - k);
            }
          }
        },
      };
    }

    case 'petals': {
      // 花瓣：暖粉像素花瓣从上方斜斜飘落，左右摇摆
      const petalColors = ['#ffb7c9', '#ffd1dc', palette[1], '#fff0f3'];
      const petals = Array.from({ length: 40 }, () => ({
        x: rand() * 1.3 - 0.15,
        delay: rand() * 0.45,
        speed: 0.7 + rand() * 0.5,
        sway: 3 + rand() * 6,
        phase: rand() * Math.PI * 2,
        color: petalColors[Math.floor(rand() * petalColors.length)],
      }));
      return {
        duration: 1800,
        draw: (ctx, t, w, h) => {
          for (const pt of petals) {
            const p = clamp01((t - pt.delay) / (1 - pt.delay));
            if (p <= 0) continue;
            const y = -6 + p * (h + 12) * pt.speed;
            const x = pt.x * w + p * w * 0.12 + Math.sin(p * 8 + pt.phase) * pt.sway;
            ctx.globalAlpha = p > 0.75 ? (1 - p) / 0.25 : 0.95;
            ctx.fillStyle = pt.color;
            // 3×2 的小花瓣，随摆动翻面
            const flip = Math.sin(p * 8 + pt.phase) > 0;
            ctx.fillRect(Math.round(x), Math.round(y), flip ? 3 : 2, 2);
            px(ctx, x + (flip ? 1 : 0), y - 1);
          }
        },
      };
    }

    case 'moonlight-ripple': {
      // 月光涟漪：以角色脚底软垫为中心荡开 4 圈 16-bit 像素椭圆水波（外圈银白、内圈冰月蓝），伴随 7 颗水光星点闪烁消散
      const ringDelays = [0, 0.14, 0.28, 0.42] as const;
      const ringLife = 0.58;
      const glints = Array.from({ length: 7 }, (_, idx) => {
        const side = idx % 2 === 0 ? 1 : -1;
        return {
          dx: side * (22 + rand() * 83),
          dy: (rand() - 0.46) * 44,
          delay: 0.1 + idx * 0.055 + rand() * 0.03,
          life: 0.48 + rand() * 0.12,
          phase: rand() * Math.PI * 2,
          cross: idx % 2 === 0,
        };
      });

      const drawPixelEllipse = (
        ctx: CanvasRenderingContext2D,
        cx: number,
        cy: number,
        rx: number,
        ry: number,
      ) => {
        if (rx < 2 || ry < 1) return;
        const steps = Math.max(24, Math.ceil(rx * 6));
        const seen = new Set<number>();
        for (let i = 0; i < steps; i += 1) {
          const ang = (i / steps) * Math.PI * 2;
          const ix = Math.round(cx + Math.cos(ang) * rx);
          const iy = Math.round(cy + Math.sin(ang) * ry);
          const key = (iy + 2048) * 8192 + (ix + 2048);
          if (seen.has(key)) continue;
          seen.add(key);
          ctx.fillRect(ix, iy, 1, 1);
        }
      };

      return {
        duration: 1400,
        draw: (ctx, t, w, h, liveOrigin) => {
          const resolvedOrigin = liveOrigin ?? initialOrigin;
          const cx = resolvedOrigin ? resolvedOrigin.x : w * 0.5;
          const cy = resolvedOrigin ? resolvedOrigin.y : h * 0.58;
          const maxRx = Math.max(48, Math.min(w * 0.34, 128));

          ringDelays.forEach((delay, idx) => {
            const p = clamp01((t - delay) / ringLife);
            if (p <= 0 || p >= 1) return;

            const rx = 18 + easeOut(p) * (maxRx * (1 - idx * 0.08) - 18);
            const ry = rx * 0.26;
            const fadeIn = Math.min(1, p / 0.16);
            const fadeOut = 1 - Math.pow(p, 1.35);
            const ringScale = 1 - idx * 0.08;

            // 暗面轻描边：确保银白高光与冰月蓝波纹在浅银白湖面上依然轮廓清晰
            if (rx > 5 && ry > 2.5) {
              ctx.globalAlpha = fadeIn * fadeOut * (0.48 * ringScale);
              ctx.fillStyle = '#8FB2DC';
              drawPixelEllipse(ctx, cx, cy, rx - 2, ry - 1);
            }

            if (rx > 4 && ry > 2) {
              ctx.globalAlpha = fadeIn * fadeOut * (0.88 * ringScale);
              ctx.fillStyle = '#B8D4F2';
              drawPixelEllipse(ctx, cx, cy, rx - 1, ry - 0.5);
            }

            ctx.globalAlpha = fadeIn * fadeOut * (0.95 * ringScale);
            ctx.fillStyle = '#FFFFFF';
            drawPixelEllipse(ctx, cx, cy, rx, ry);
          });

          for (const g of glints) {
            const p = clamp01((t - g.delay) / g.life);
            if (p <= 0 || p >= 1) continue;
            const gx = Math.round(cx + g.dx);
            const gy = Math.round(cy + g.dy);
            const env = Math.sin(p * Math.PI);
            const twinkle = Math.floor(p * 6 + g.phase) % 2 === 0;

            ctx.globalAlpha = env * (twinkle ? 0.96 : 0.52);
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(gx, gy, 1, 1);

            if (g.cross && twinkle) {
              ctx.globalAlpha = env * 0.72;
              ctx.fillStyle = '#9BB8E0';
              ctx.fillRect(gx - 1, gy, 1, 1);
              ctx.fillRect(gx + 1, gy, 1, 1);
              ctx.fillRect(gx, gy - 1, 1, 1);
              ctx.fillRect(gx, gy + 1, 1, 1);
            }
          }
        },
      };
    }

    case 'terracotta-petals': {
      // 赤陶花瓣：从右上角随斜风拂入 11 片 16-bit 像素花瓣（赤陶橙 #D97742 与暖杏金 #F2C17D 交错），轻柔打旋飘散
      const petalColors = ['#D97742', '#F2C17D'] as const;
      const petals = Array.from({ length: 11 }, (_, idx) => ({
        startX: 0.58 + rand() * 0.48,
        startY: -0.06 + rand() * 0.34,
        driftX: -(0.34 + rand() * 0.36),
        driftY: 0.48 + rand() * 0.38,
        delay: idx * 0.032 + rand() * 0.04,
        life: 0.62 + rand() * 0.24,
        swirlFreq: 5.5 + rand() * 3.5,
        swirlAmp: 3 + rand() * 5,
        phase: rand() * Math.PI * 2,
        color: petalColors[idx % 2],
      }));
      return {
        duration: 1400,
        draw: (ctx, t, w, h) => {
          for (const pt of petals) {
            const p = clamp01((t - pt.delay) / pt.life);
            if (p <= 0 || p >= 1) continue;
            const eased = easeOut(p);
            const swirl = Math.sin(p * pt.swirlFreq + pt.phase) * pt.swirlAmp;
            const lift = Math.cos(p * pt.swirlFreq * 0.8 + pt.phase) * 2.2;
            const x = Math.round(pt.startX * w + eased * pt.driftX * w + swirl);
            const y = Math.round(pt.startY * h + p * pt.driftY * h + lift);
            const fadeIn = Math.min(1, p / 0.16);
            const fadeOut = p > 0.68 ? Math.max(0, (1 - p) / 0.32) : 1;
            ctx.globalAlpha = fadeIn * fadeOut * 0.92;

            const flip = Math.sin(p * pt.swirlFreq + pt.phase) > 0;
            ctx.fillStyle = pt.color;
            if (flip) {
              ctx.fillRect(x, y, 3, 2);
              px(ctx, x + 1, y - 1);
              ctx.fillStyle = '#FAF3E3';
              px(ctx, x, y);
            } else {
              ctx.fillRect(x, y, 2, 3);
              px(ctx, x + 1, y + 1);
              ctx.fillStyle = '#FAF3E3';
              px(ctx, x, y + 1);
            }
          }
        },
      };
    }

    case 'x-crimson-slash': {
      // X 绯红斩光：舞台中央快速划过一道 16-bit 像素「X」字交错斩光（绯红 #C83E62 核心 + 香槟金 #E6C27A 边缘高光），并迸出 9 颗暗金与绯红火星渐隐消散
      const sparks = Array.from({ length: 9 }, (_, idx) => {
        const baseAng = (idx / 9) * Math.PI * 2 + (rand() - 0.5) * 0.35;
        return {
          ang: baseAng,
          dist: 18 + rand() * 34,
          delay: 0.18 + rand() * 0.14,
          life: 0.52 + rand() * 0.24,
          size: idx % 3 === 0 ? 2 : 1,
          color: idx % 2 === 0 ? '#C83E62' : '#D9B26F',
          highlight: idx % 2 === 0 ? '#E6C27A' : '#FFF3D1',
        };
      });

      const drawPixelSlash = (
        ctx: CanvasRenderingContext2D,
        x0: number,
        y0: number,
        x1: number,
        y1: number,
        progress: number,
        alpha: number,
      ) => {
        if (progress <= 0 || alpha <= 0.02) return;
        const steps = Math.max(16, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
        const maxStep = Math.floor(steps * clamp01(progress));
        const trailStart = Math.max(0, Math.floor(steps * Math.max(0, progress - 0.85)));

        // 香槟金边缘高光
        ctx.globalAlpha = alpha * 0.88;
        ctx.fillStyle = '#E6C27A';
        for (let i = trailStart; i <= maxStep; i += 1) {
          const u = i / steps;
          const ix = Math.round(x0 + (x1 - x0) * u);
          const iy = Math.round(y0 + (y1 - y0) * u);
          ctx.fillRect(ix, iy - 1, 1, 1);
          ctx.fillRect(ix, iy + 1, 1, 1);
        }

        // 绯红斩光核心
        ctx.globalAlpha = alpha;
        ctx.fillStyle = '#C83E62';
        for (let i = trailStart; i <= maxStep; i += 1) {
          const u = i / steps;
          const ix = Math.round(x0 + (x1 - x0) * u);
          const iy = Math.round(y0 + (y1 - y0) * u);
          ctx.fillRect(ix, iy, 1, 1);
          ctx.fillRect(ix + 1, iy, 1, 1);
        }
      };

      return {
        duration: 1200,
        draw: (ctx, t, w, h) => {
          const cx = Math.round(w * 0.5);
          const cy = Math.round(h * 0.44);
          const span = Math.max(36, Math.round(Math.min(w, h) * 0.28));

          // 第一斩：左上 -> 右下
          const p1 = clamp01(t / 0.28);
          const a1 = t < 0.42 ? 1 : clamp01(1 - (t - 0.42) / 0.38);
          drawPixelSlash(ctx, cx - span, cy - span * 0.72, cx + span, cy + span * 0.72, p1, a1);

          // 第二斩：右上 -> 左下
          const p2 = clamp01((t - 0.1) / 0.28);
          const a2 = t < 0.5 ? 1 : clamp01(1 - (t - 0.5) / 0.38);
          drawPixelSlash(ctx, cx + span, cy - span * 0.72, cx - span, cy + span * 0.72, p2, a2);

          // 交汇十字闪光
          if (t >= 0.22 && t <= 0.48) {
            const flashP = (t - 0.22) / 0.26;
            const flashAlpha = Math.sin(flashP * Math.PI);
            ctx.globalAlpha = flashAlpha * 0.92;
            ctx.fillStyle = '#E6C27A';
            ctx.fillRect(cx - 2, cy, 5, 1);
            ctx.fillRect(cx, cy - 2, 1, 5);
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(cx, cy, 1, 1);
          }

          // 迸发暗金与绯红像素火星
          for (const sp of sparks) {
            const p = clamp01((t - sp.delay) / sp.life);
            if (p <= 0 || p >= 1) continue;
            const d = easeOut(p) * sp.dist;
            const sx = Math.round(cx + Math.cos(sp.ang) * d);
            const sy = Math.round(cy + Math.sin(sp.ang) * d * 0.8);
            const fade = p > 0.58 ? (1 - p) / 0.42 : 1;
            ctx.globalAlpha = fade * 0.95;
            ctx.fillStyle = sp.color;
            ctx.fillRect(sx, sy, sp.size, sp.size);
            ctx.fillStyle = sp.highlight;
            ctx.fillRect(sx, sy, 1, 1);
          }
        },
      };
    }

    case 'caught-bubbles': {
      // 抓包惊叹号喷泡泡：角色头顶上方弹出 16-bit 像素「！」惊叹号与 2 颗慌张浅蓝汗滴，身侧迸出 9 颗空心海盐蓝像素大泡泡
      const bubbles = Array.from({ length: 9 }, (_, idx) => {
        const side = idx % 2 === 0 ? -1 : 1;
        return {
          side,
          startDx: side * (16 + rand() * 14),
          driftDx: side * (12 + rand() * 24),
          startDy: -10 - rand() * 26,
          rise: 26 + rand() * 34,
          r: 3 + (idx % 3),
          delay: 0.06 + idx * 0.035 + rand() * 0.03,
          life: 0.68 + rand() * 0.24,
          sway: 1.5 + rand() * 2.5,
          phase: rand() * Math.PI * 2,
        };
      });

      const drawHollowBubble = (
        ctx: CanvasRenderingContext2D,
        bx: number,
        by: number,
        r: number,
        alpha: number,
      ) => {
        if (alpha <= 0.03) return;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = '#62A8E5';
        const steps = Math.max(16, r * 8);
        const seen = new Set<number>();
        for (let i = 0; i < steps; i += 1) {
          const ang = (i / steps) * Math.PI * 2;
          const ix = Math.round(bx + Math.cos(ang) * r);
          const iy = Math.round(by + Math.sin(ang) * r);
          const key = (iy + 1024) * 4096 + (ix + 1024);
          if (seen.has(key)) continue;
          seen.add(key);
          ctx.fillRect(ix, iy, 1, 1);
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(Math.round(bx - r * 0.45), Math.round(by - r * 0.45), 1, 1);
      };

      const drawSweatDrop = (ctx: CanvasRenderingContext2D, sx: number, sy: number, alpha: number) => {
        if (alpha <= 0.03) return;
        const ix = Math.round(sx);
        const iy = Math.round(sy);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = '#2B334E';
        ctx.fillRect(ix, iy - 1, 1, 1);
        ctx.fillRect(ix - 1, iy + 3, 3, 1);
        ctx.fillStyle = '#7CC4FA';
        ctx.fillRect(ix, iy, 1, 1);
        ctx.fillRect(ix - 1, iy + 1, 3, 2);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(ix, iy + 1, 1, 1);
      };

      return {
        duration: 1300,
        draw: (ctx, t, w, h, liveOrigin) => {
          const resolvedOrigin = liveOrigin ?? initialOrigin;
          const cx = Math.round(resolvedOrigin ? resolvedOrigin.x : w * 0.5);
          const cy = Math.round(resolvedOrigin ? resolvedOrigin.y : h * 0.58);
          const hy = Math.max(14, Math.round(cy - Math.min(h * 0.34, 62)));

          // 1. 头顶上方 16-bit 像素「！」惊叹号（弹出后短驻并淡出）
          if (t <= 0.78) {
            const bangP = clamp01(t / 0.18);
            const popY = Math.round((1 - easeOut(bangP)) * 4 - Math.sin(Math.min(1, t / 0.3) * Math.PI) * 2);
            const bangAlpha = t < 0.54 ? Math.min(1, t / 0.08) : clamp01(1 - (t - 0.54) / 0.24);
            const bx = cx;
            const by = hy - 12 + popY;

            ctx.globalAlpha = bangAlpha;
            // 深海蓝棕像素外轮廓/底影
            ctx.fillStyle = '#2B334E';
            ctx.fillRect(bx - 2, by - 1, 5, 8);
            ctx.fillRect(bx - 2, by + 8, 5, 4);
            // 醒目珊瑚红叹号本体
            ctx.fillStyle = '#FF6B5B';
            ctx.fillRect(bx - 1, by, 3, 6);
            ctx.fillRect(bx - 1, by + 9, 3, 2);
            // 顶部高光点
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(bx - 1, by, 1, 2);
          }

          // 2. 2 颗慌张飞出的浅蓝像素汗滴
          for (const dir of [-1, 1] as const) {
            const sp = clamp01((t - 0.06) / 0.52);
            if (sp > 0 && sp < 1) {
              const eased = easeOut(sp);
              const sx = cx + dir * (12 + eased * 13);
              const sy = hy - 2 - Math.sin(sp * Math.PI) * 7 + eased * 4;
              const sAlpha = sp > 0.65 ? (1 - sp) / 0.35 : 1;
              drawSweatDrop(ctx, sx, sy, sAlpha * 0.95);
            }
          }

          // 3. 身侧咕噜噜迸出的空心海盐蓝像素大泡泡
          for (const b of bubbles) {
            const bp = clamp01((t - b.delay) / b.life);
            if (bp <= 0 || bp >= 1) continue;
            const eased = easeOut(bp);
            const bx = cx + b.startDx + eased * b.driftDx + Math.sin(bp * 8 + b.phase) * b.sway;
            const by = cy + b.startDy - eased * b.rise;
            const fadeIn = Math.min(1, bp / 0.14);
            const fadeOut = bp > 0.68 ? (1 - bp) / 0.32 : 1;
            drawHollowBubble(ctx, bx, by, b.r, fadeIn * fadeOut * 0.94);
          }
        },
      };
    }

    case 'pixel-wipe':
    default: {
      // 像素方块对角波：从左上到右下，方块“鼓起再缩回”，像翻开新的一页
      const cell = 6;
      return {
        duration: 1100,
        draw: (ctx, t, w, h) => {
          const cols = Math.ceil(w / cell);
          const rows = Math.ceil(h / cell);
          const span = cols + rows;
          for (let i = 0; i < cols; i += 1) {
            for (let j = 0; j < rows; j += 1) {
              const d = ((i + j) / span) * 0.6;
              const p = clamp01((t - d) / 0.4);
              if (p <= 0 || p >= 1) continue;
              const s = Math.round(Math.sin(p * Math.PI) * cell);
              if (s <= 0) continue;
              const o = Math.floor((cell - s) / 2);
              ctx.globalAlpha = 0.55;
              ctx.fillStyle = palette[(i * 7 + j * 3) % 3 === 0 ? 1 : 0];
              ctx.fillRect(i * cell + o, j * cell + o, s, s);
            }
          }
        },
      };
    }
  }
}

/**
 * 切换 AI 角色时的像素过场：每次 playKey 变化播放一次。
 * 画布以 1/4 分辨率绘制再放大，既有真正的像素颗粒，又足够省电。
 */
export const PixelSwitchFx = memo(function PixelSwitchFx({
  playKey,
  preset,
  accent,
}: {
  /** 变化即触发；为 null 时不播放 */
  playKey: string | null;
  preset: StageThemeSwitchFx;
  accent: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !playKey || preset === 'none') return undefined;
    if (canvas.closest('.aqua-reduce')) return undefined;

    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const w = Math.ceil(window.innerWidth / FX_SCALE);
    const h = Math.ceil(window.innerHeight / FX_SCALE);
    canvas.width = w;
    canvas.height = h;

    seqRef.current += 1;
    const measureOrigin = (): FxOrigin | undefined => {
      const platformEl =
        canvas.parentElement?.querySelector('.pixel-platform') ?? document.querySelector('.pixel-platform');
      if (!platformEl) return undefined;
      const canvasRect = canvas.getBoundingClientRect();
      const platRect = platformEl.getBoundingClientRect();
      if (canvasRect.width <= 0 || canvasRect.height <= 0 || platRect.width <= 0) return undefined;
      return {
        x: ((platRect.left + platRect.width * 0.5 - canvasRect.left) / canvasRect.width) * w,
        y: ((platRect.top + platRect.height * 0.5 - canvasRect.top) / canvasRect.height) * h,
      };
    };

    let origin = measureOrigin();
    const { draw, duration } = createDrawer(preset, buildPalette(accent), seqRef.current * 7919, origin);
    const start = performance.now();
    let raf = 0;

    const frame = (now: number) => {
      if (!origin) origin = measureOrigin();
      const t = Math.min(1, (now - start) / duration);
      ctx.clearRect(0, 0, w, h);
      ctx.save();
      draw(ctx, t, w, h, origin);
      ctx.restore();
      if (t < 1) {
        raf = requestAnimationFrame(frame);
      } else {
        ctx.clearRect(0, 0, w, h);
      }
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      ctx.clearRect(0, 0, w, h);
    };
  }, [playKey, preset, accent]);

  return <canvas ref={canvasRef} className="pixel-fx" aria-hidden="true" />;
});

/** 角色脚下的像素软垫：两层阶梯椭圆，用 currentColor 跟随角色主题色 */
export const PixelPlatform = memo(function PixelPlatform() {
  const rects = useMemo(() => {
    const out: { x: number; y: number; w: number; tone: 0 | 1 }[] = [];
    const rx = 30;
    const ry = 5;
    for (let row = -ry; row <= ry; row += 1) {
      const half = Math.round(rx * Math.sqrt(1 - (row / (ry + 0.5)) ** 2));
      const inner = Math.round((rx - 7) * Math.sqrt(Math.max(0, 1 - (row / (ry - 1.2)) ** 2)));
      out.push({ x: rx - half, y: row + ry, w: half * 2, tone: 0 });
      if (inner > 0 && Math.abs(row) < ry - 1) out.push({ x: rx - inner, y: row + ry, w: inner * 2, tone: 1 });
    }
    return out;
  }, []);

  return (
    <div className="pixel-platform" aria-hidden="true">
      <svg viewBox="0 0 60 11" shapeRendering="crispEdges" preserveAspectRatio="none">
        {rects.map((r, i) => (
          <rect
            key={i}
            x={r.x}
            y={r.y}
            width={r.w}
            height={1}
            fill="currentColor"
            opacity={r.tone === 0 ? 0.16 : 0.2}
          />
        ))}
      </svg>
    </div>
  );
});

interface MoteSeed {
  x: number;
  y: number;
  size: number;
  dur: number;
  delay: number;
  drift: number;
}

const MOTE_SEEDS: readonly MoteSeed[] = (() => {
  const r = rng(20261204);
  return Array.from({ length: 18 }, () => ({
    x: 4 + r() * 92,
    y: 30 + r() * 64,
    size: r() > 0.7 ? 6 : r() > 0.4 ? 4 : 3,
    dur: 9 + r() * 9,
    delay: -r() * 18,
    drift: (r() - 0.5) * 60,
  }));
})();

/** 缓慢上浮的暖色光尘；夜间（19 点后 / 5 点前）变成一闪一闪的萤火 */
export const PixelMotes = memo(function PixelMotes({ night }: { night: boolean }) {
  return (
    <div className={`pixel-motes${night ? ' is-night' : ''}`} aria-hidden="true">
      {MOTE_SEEDS.map((m, i) => (
        <span
          key={i}
          className="pixel-mote"
          style={
            {
              left: `${m.x}%`,
              top: `${m.y}%`,
              width: m.size,
              height: m.size,
              animationDuration: `${m.dur}s, ${2.4 + (i % 4) * 0.7}s`,
              animationDelay: `${m.delay}s, ${m.delay}s`,
              '--drift': `${m.drift}px`,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
});

/**
 * RPG 对话框逐字打出。text 变化时重新开始；减弱动效时直接整句显示。
 * 打完后显示一枚闪烁的 ▼ 提示符。
 */
export function Typewriter({ text, speedMs = 42 }: { text: string; speedMs?: number }) {
  const chars = useMemo(() => [...text], [text]);
  const [count, setCount] = useState(0);
  const hostRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const reduced = Boolean(hostRef.current?.closest('.aqua-reduce'));
    if (reduced) {
      setCount(chars.length);
      return undefined;
    }
    setCount(0);
    let n = 0;
    const timer = window.setInterval(() => {
      n += 1;
      setCount(n);
      if (n >= chars.length) window.clearInterval(timer);
    }, speedMs);
    return () => window.clearInterval(timer);
  }, [chars, speedMs]);

  const done = count >= chars.length;
  return (
    <span ref={hostRef} className="typewriter" aria-label={text}>
      <span aria-hidden="true">{chars.slice(0, count).join('')}</span>
      {/* 预留整句占位，避免逐字打出时对话框高度跳动 */}
      <span aria-hidden="true" className="typewriter__ghost">
        {chars.slice(count).join('')}
      </span>
      <span aria-hidden="true" className={`typewriter__caret${done ? ' is-done' : ''}`}>
        ▼
      </span>
    </span>
  );
}

export function isNightHour(h = new Date().getHours()): boolean {
  return h >= 19 || h < 5;
}

/** 12×12 像素太阳 / 月亮 */
export function DayIcon({ night }: { night: boolean }) {
  const sun = [
    [5, 0, 2, 1], [5, 11, 2, 1], [0, 5, 1, 2], [11, 5, 1, 2],
    [2, 2, 1, 1], [9, 2, 1, 1], [2, 9, 1, 1], [9, 9, 1, 1],
    [4, 3, 4, 1], [3, 4, 6, 4], [4, 8, 4, 1],
  ];
  const moon = [
    [5, 1, 4, 1], [3, 2, 3, 1], [2, 3, 3, 1], [2, 4, 2, 4], [2, 8, 3, 1], [3, 9, 3, 1], [5, 10, 4, 1],
    [9, 9, 1, 1], [10, 3, 1, 1],
  ];
  const rects = night ? moon : sun;
  return (
    <svg className={`day-icon${night ? ' is-night' : ''}`} viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden="true">
      {rects.map(([x, y, w, h], i) => (
        <rect key={i} x={x} y={y} width={w} height={h} fill="currentColor" />
      ))}
    </svg>
  );
}
