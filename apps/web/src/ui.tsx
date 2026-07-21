/**
 * Shared UI primitives — icons and small building blocks used across screens.
 *
 * Inline SVG rather than an icon dependency: a merchant dashboard should not ship a 40KB
 * icon font to render eight glyphs. Each icon is a 1.6-stroke line icon on a 24 viewbox,
 * inheriting currentColor so it themes automatically.
 */
import type { CSSProperties, ReactNode } from 'react';

export function Icon({ path, className, style }: { path: ReactNode; className?: string; style?: CSSProperties }) {
  return (
    <svg className={className} style={style} width="20" height="20" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {path}
    </svg>
  );
}

export const icons = {
  status: <><path d="M3 12h4l3 8 4-16 3 8h4" /></>,
  fichas: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9h10M7 13h6" /></>,
  knowledge: <><path d="M12 3v18M5 7h14M5 17h14" /><circle cx="12" cy="12" r="9" /></>,
  rules: <><path d="M9 11l3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></>,
  gaps: <><path d="M12 16v-4M12 8h.01" /><circle cx="12" cy="12" r="9" /></>,
  install: <><path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3" /></>,
  logout: <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" /></>,
  check: <><path d="M20 6L9 17l-5-5" /></>,
  arrow: <><path d="M5 12h14M13 6l6 6-6 6" /></>,
  spark: <><path d="M12 3l1.9 5.8L20 10l-6.1 1.2L12 17l-1.9-5.8L4 10l6.1-1.2z" /></>,
};

/** The brand mark — a simple, confident wordmark block. */
export function BrandMark({ label = 'ys' }: { label?: string }) {
  return <div className="mark">{label}</div>;
}
