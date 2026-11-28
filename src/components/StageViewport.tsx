import type { ReactNode } from 'react';

interface StageViewportProps {
  children: ReactNode;
}

/**
 * Native 100vw × 100vh responsive viewport without CSS transform scaling,
 * ensuring pixel-sharp text rendering under Windows High-DPI scaling.
 */
export function StageViewport({ children }: StageViewportProps) {
  return <div className="stage-shell">{children}</div>;
}
