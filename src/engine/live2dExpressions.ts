import type { CharacterExpressionCues, CharacterExpressionStep } from '../types/character';

export interface ExpressionStep {
  name: string;
  holdMs: number;
}

/** 未写 holdMs 时每一步的默认停留时长 */
export const DEFAULT_EXPRESSION_HOLD_MS = 900;
const MAX_HOLD_MS = 10_000;

/** 把配置里的表情序列规整为 { name, holdMs }[]，丢弃无效项 */
export function normalizeExpressionSteps(raw: CharacterExpressionStep[] | undefined): ExpressionStep[] {
  if (!Array.isArray(raw)) return [];
  const steps: ExpressionStep[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const name = item.trim();
      if (name) steps.push({ name, holdMs: DEFAULT_EXPRESSION_HOLD_MS });
      continue;
    }
    if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) {
      const hold = typeof item.holdMs === 'number' && Number.isFinite(item.holdMs) ? item.holdMs : DEFAULT_EXPRESSION_HOLD_MS;
      steps.push({ name: item.name.trim(), holdMs: Math.min(MAX_HOLD_MS, Math.max(0, hold)) });
    }
  }
  return steps;
}

/** 当前角色切出时是否需要先演完退场表情再离场 */
export function hasLeaveExpressions(cues: CharacterExpressionCues | undefined): boolean {
  return normalizeExpressionSteps(cues?.leave).length > 0;
}

export function totalHoldMs(steps: ExpressionStep[]): number {
  return steps.reduce((sum, s) => sum + s.holdMs, 0);
}
