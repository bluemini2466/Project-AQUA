import type { CharacterAnchors, CharacterManifest } from '../types/character';

interface CharacterRigProps {
  character: CharacterManifest;
  portraitUrl: string | null;
  anchors: CharacterAnchors;
  isIdle: boolean;
}

export function CharacterRig({
  character,
  portraitUrl,
  anchors,
  isIdle,
}: CharacterRigProps) {
  const haloLeft = `${anchors.wingHalo.x * 100}%`;
  const haloTop = `${anchors.wingHalo.y * 100}%`;

  return (
    <>
      {/* Behind-character celestial halo & restrained lavender wing-light arcs */}
      <div
        className="halo-rig"
        style={{ left: haloLeft, top: haloTop }}
        aria-hidden="true"
      >
        <div className="halo-aura" />

        <svg
          className={`halo-ring-outer ${isIdle ? 'is-idle' : ''}`}
          viewBox="0 0 640 640"
          fill="none"
        >
          <circle
            cx="320"
            cy="320"
            r="286"
            stroke="rgba(196, 181, 253, 0.34)"
            strokeWidth="1.5"
            strokeDasharray="10 8 36 10"
          />
          <circle
            cx="320"
            cy="320"
            r="264"
            stroke="rgba(238, 242, 255, 0.16)"
            strokeWidth="1"
          />
        </svg>

        <svg
          className={`halo-ring-inner ${isIdle ? 'is-idle' : ''}`}
          viewBox="0 0 520 520"
          fill="none"
        >
          <circle
            cx="260"
            cy="260"
            r="218"
            stroke="rgba(196, 181, 253, 0.42)"
            strokeWidth="1.4"
            strokeDasharray="60 18 14 18"
          />
          <path
            d="M 96 156 A 196 196 0 0 1 424 156"
            stroke="rgba(238, 242, 255, 0.28)"
            strokeWidth="1.5"
          />
        </svg>

        {/* Wing-light arcs expanding behind her translucent dragon wings */}
        <svg className="wing-light-left" viewBox="0 0 380 260" fill="none">
          <path
            d="M 355 152 C 265 78, 128 66, 26 154 C 110 120, 232 130, 344 176 Z"
            fill="url(#wingGradL)"
          />
          <path
            d="M 350 156 C 260 88, 134 78, 34 152"
            stroke="rgba(221, 214, 254, 0.7)"
            strokeWidth="1.8"
          />
          <defs>
            <linearGradient id="wingGradL" x1="355" y1="150" x2="26" y2="154" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="rgba(196, 181, 253, 0.34)" />
              <stop offset="100%" stopColor="rgba(196, 181, 253, 0)" />
            </linearGradient>
          </defs>
        </svg>

        <svg className="wing-light-right" viewBox="0 0 380 260" fill="none">
          <path
            d="M 25 152 C 115 78, 252 66, 354 154 C 270 120, 148 130, 36 176 Z"
            fill="url(#wingGradR)"
          />
          <path
            d="M 30 156 C 120 88, 246 78, 346 152"
            stroke="rgba(221, 214, 254, 0.7)"
            strokeWidth="1.8"
          />
          <defs>
            <linearGradient id="wingGradR" x1="25" y1="150" x2="354" y2="154" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="rgba(196, 181, 253, 0.34)" />
              <stop offset="100%" stopColor="rgba(196, 181, 253, 0)" />
            </linearGradient>
          </defs>
        </svg>
      </div>

      {/* Formal Reference 02 transparent portrait (never stretched or cropped) */}
      <div className={`portrait-idle-float ${isIdle ? 'is-idle' : ''}`}>
        <div className="portrait-reveal-wrap">
          {portraitUrl ? (
            <img
              src={portraitUrl}
              alt={character.displayName}
              className="portrait-img"
            />
          ) : (
            <div className="portrait-placeholder">
              <div className="placeholder-crest">
                <span className="placeholder-badge">{character.badge}</span>
              </div>
              <p className="placeholder-title">{character.displayName}</p>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
