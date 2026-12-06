import type { ThemePref } from '../store/state';

const COLORS = { light: '#F4EFE6', dark: '#14120E' } as const;

/** Apply the theme to <html> and keep the browser chrome color (theme-color) in sync. */
export function applyTheme(theme: ThemePref, doc: Document = document): void {
  doc.documentElement.setAttribute('data-theme', theme);
  const metas = Array.from(doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
  if (theme === 'system') {
    // Restore the media-specific pair from index.html.
    for (const meta of metas) {
      const media = meta.getAttribute('data-media') ?? meta.getAttribute('media') ?? '';
      if (media) meta.setAttribute('media', media);
      meta.setAttribute('content', media.includes('dark') ? COLORS.dark : COLORS.light);
    }
    return;
  }
  for (const meta of metas) {
    if (!meta.hasAttribute('data-media')) meta.setAttribute('data-media', meta.getAttribute('media') ?? '');
    meta.removeAttribute('media');
    meta.setAttribute('content', COLORS[theme]);
  }
}
