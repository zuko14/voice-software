// Light unless the person chose otherwise in Account (08 section 2).
export type Theme = 'light' | 'dark' | 'device';
const dark = matchMedia('(prefers-color-scheme: dark)');
export const getTheme = (): Theme => { const v = localStorage.getItem('theme'); return v === 'dark' || v === 'device' ? v : 'light'; };
export function applyTheme(): void { const v = getTheme(); document.documentElement.dataset.theme = v === 'device' ? (dark.matches ? 'dark' : 'light') : v; }
export function setTheme(v: Theme): void { localStorage.setItem('theme', v); applyTheme(); }
dark.addEventListener('change', applyTheme);
