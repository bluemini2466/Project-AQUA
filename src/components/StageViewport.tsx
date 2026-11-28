import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';

interface StageViewportProps {
  children: ReactNode;
}

const LOGICAL_WIDTH = 1920;
const LOGICAL_HEIGHT = 1080;

export function StageViewport({ children }: StageViewportProps) {
  const [scale, setScale] = useState<number>(() => {
    const w = window.innerWidth / LOGICAL_WIDTH;
    const h = window.innerHeight / LOGICAL_HEIGHT;
    return Math.min(w, h);
  });

  useEffect(() => {
    const updateScale = () => {
      const w = window.innerWidth / LOGICAL_WIDTH;
      const h = window.innerHeight / LOGICAL_HEIGHT;
      setScale(Math.min(w, h));
    };

    updateScale();
    window.addEventListener('resize', updateScale);
    return () => window.removeEventListener('resize', updateScale);
  }, []);

  return (
    <div className="stage-shell">
      <div
        className="stage-canvas"
        style={{
          width: `${LOGICAL_WIDTH}px`,
          height: `${LOGICAL_HEIGHT}px`,
          transform: `scale(${scale})`,
        }}
      >
        {children}
      </div>
    </div>
  );
}
