import { getStored, setStored } from './storage';

export type ThemeId = 'night' | 'dusk' | 'day' | 'dawn';

export interface ThemeOption { id: ThemeId; name: string; }

// aurora's themes, in its order. `night` is the :root default.
export const THEMES: ThemeOption[] = [
  { id: 'night', name: 'Night' },
  { id: 'dusk', name: 'Dusk' },
  { id: 'day', name: 'Day' },
  { id: 'dawn', name: 'Dawn' },
];

// Ids stored by earlier versions, mapped onto the aurora themes they became.
const RENAMED: Record<string, ThemeId> = {
  midnight: 'night',
  gray: 'dusk',
  light: 'day',
  evergreen: 'dawn',
};

export function isThemeId(v: string | null | undefined): v is ThemeId {
  return v === 'night' || v === 'dusk' || v === 'day' || v === 'dawn';
}

const THEME_KEY = 'autere-theme';

/** Apply a theme by stamping the documented attribute on <html>.
 *  Also remembers it per backend, so the next load paints the right theme
 *  before /auth/status answers instead of flashing another instance's. */
export function applyTheme(id: string | null | undefined) {
  const next = isThemeId(id) ? id : (id && RENAMED[id]) || null;
  if (next) setStored(THEME_KEY, next);
  // Always stamp the attribute: without one aurora follows prefers-color-scheme,
  // and autere's default must stay dark whatever the OS says.
  document.documentElement.setAttribute('data-theme', next || 'night');
}

/** Apply the theme this backend used last (call before the first render). */
export function applyCachedTheme() {
  applyTheme(getStored(THEME_KEY));
}

/** Theme currently in effect on <html>. */
export function activeTheme(): ThemeId {
  const attr = document.documentElement.getAttribute('data-theme');
  return isThemeId(attr) ? attr : 'night';
}
