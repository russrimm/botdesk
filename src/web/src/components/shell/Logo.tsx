import { useId } from 'react';

/** The BotDesk mark: a monitor with a pointer. Same geometry as the PWA icon. */
export function Logo({ size = 30 }: { size?: number }) {
  const gradient = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#14A094" />
          <stop offset="1" stopColor="#085C55" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="112" fill={`url(#${gradient})`} />
      <rect x="121" y="129" width="270" height="186" rx="27" fill="none" stroke="#fff" strokeWidth="26" />
      <path d="M256 328v44M188 386h136" stroke="#fff" strokeWidth="26" strokeLinecap="round" fill="none" />
      <polygon fill="#fff" points="214,170 214,262 240,238 258,280 280,270 262,230 298,230" />
    </svg>
  );
}

export function Wordmark({ size = 30 }: { size?: number }) {
  return (
    <span className="wordmark">
      <Logo size={size} />
      <span className="wordmark__text">BotDesk</span>
    </span>
  );
}
