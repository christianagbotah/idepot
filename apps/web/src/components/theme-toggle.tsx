'use client';

/**
 * Directive 010 Priority 6 — light/dark theme toggle.
 * Persists the choice in localStorage ('idp-theme'), defaults to the
 * system preference, and flips the `data-theme` attribute that drives
 * the token overrides in packages/ui/tokens.css. Client-only: rendered
 * after mount so SSR HTML stays stable.
 */

import { useEffect, useState } from 'react';

const STORAGE_KEY = 'idp-theme';

export default function ThemeToggle() {
  const [theme, setTheme] = useState<'light' | 'dark' | null>(null);

  useEffect(() => {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    const initial =
      stored === 'dark' || stored === 'light'
        ? (stored as 'light' | 'dark')
        : window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    setTheme(initial);
    document.documentElement.dataset.theme = initial;
  }, []);

  function toggle() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    document.documentElement.dataset.theme = next;
    window.localStorage.setItem(STORAGE_KEY, next);
  }

  if (theme === null) return <button className="btn theme-toggle" type="button" aria-label="Toggle theme" style={{ visibility: 'hidden' }}>◐</button>;

  return (
    <button
      className="btn theme-toggle"
      type="button"
      onClick={toggle}
      aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
      title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
    >
      {theme === 'dark' ? '☀' : '☾'}
    </button>
  );
}
