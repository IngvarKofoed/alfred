/**
 * Whether a location hash is the home route, the one pane whose top header is the sidebar's
 * (--panel) at phone width. Mirrors parseRoute in route.ts.
 *
 * The inline theme-color script in index.html runs before the bundle loads, so it carries a copy
 * of this rule; keep the two in sync.
 */
export function isHomeRoute(hash: string): boolean {
  const [p0, p1] = hash.replace(/^#\/?/, '').split('/');
  return !(p0 === 'new' || p0 === 'approvals' || p0 === 'usage' || ((p0 === 'a' || p0 === 'agents') && !!p1));
}

/** The palette variable `theme-color` takes for a hash and viewport width. */
export function themeColorVar(hash: string, narrow: boolean): '--panel' | '--bg' {
  return narrow && isHomeRoute(hash) ? '--panel' : '--bg';
}
