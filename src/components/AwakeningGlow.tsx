import type { CharacterAnchors } from '../types/character';

interface AwakeningGlowProps {
  anchors: CharacterAnchors;
}

export function AwakeningGlow({ anchors }: AwakeningGlowProps) {
  const midX = (anchors.leftEye.x + anchors.rightEye.x) * 50;
  const midY = (anchors.leftEye.y + anchors.rightEye.y) * 50;

  return (
    <div className="awakening-layer" aria-hidden="true">
      <div className="silhouette-mist" />

      <div
        className="eye-ambient-wash"
        style={{ left: `${midX}%`, top: `${midY}%` }}
      />
      <div
        className="eye-ripple eye-ripple-1"
        style={{ left: `${midX}%`, top: `${midY}%` }}
      />
      <div
        className="eye-ripple eye-ripple-2"
        style={{ left: `${midX}%`, top: `${midY}%` }}
      />

      <div
        className="eye-awakening-node"
        style={{
          left: `${anchors.leftEye.x * 100}%`,
          top: `${anchors.leftEye.y * 100}%`,
        }}
      >
        <div className="eye-slit-core" />
        <div className="eye-flare-h" />
      </div>

      <div
        className="eye-awakening-node"
        style={{
          left: `${anchors.rightEye.x * 100}%`,
          top: `${anchors.rightEye.y * 100}%`,
        }}
      >
        <div className="eye-slit-core" />
        <div className="eye-flare-h" />
      </div>
    </div>
  );
}
