import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { parseRoute } from './route';

/** A fresh start: this long in the background or without input (see the open-top-agent spec). */
export const FRESH_AFTER = 5 * 60_000;
export const LAST_ACTIVE_KEY = 'alfred.lastActive';
const INPUT_THROTTLE = 5_000;
const CHECK_EVERY = 30_000;
/** A scroll counts as input only this soon after a touch, wheel or key (momentum), not the chat's own auto-scroll. */
const SCROLL_AFTER_INPUT = 3_000;

/** No stamp counts as fresh. */
export function isFresh(now: number, lastActive: number | undefined): boolean {
  return lastActive === undefined || now - lastActive >= FRESH_AFTER;
}

/** Whether a document load goes to the top agent: not a push-opened window, and not a quick reload. */
export function resetOnLoad(o: { push: boolean; navType: string | undefined; lastActive: number | undefined; now: number }): boolean {
  if (o.push) return false;
  if (o.navType === 'reload' && !isFresh(o.now, o.lastActive)) return false;
  return true;
}

/** The hash to replace the route with, or undefined when there is no agent or its chat already shows. */
export function resetTarget(agents: readonly { id: string }[] | undefined, hash: string): string | undefined {
  const first = agents?.[0];
  if (!first) return undefined;
  const route = parseRoute(hash);
  if (route.view === 'chat' && route.id === first.id) return undefined;
  return `#/a/${first.id}`;
}

/** Only the installed phone app (standalone with a coarse pointer, or iOS standalone) moves by itself. */
export function isPhoneApp(matchMedia: (query: string) => { matches: boolean }, navigatorStandalone: boolean | undefined): boolean {
  return matchMedia('(display-mode: standalone) and (pointer: coarse)').matches || navigatorStandalone === true;
}

let memoryStamp: number | undefined;
let lastInputStamp = 0;

function storedStamp(): number | undefined {
  try {
    const n = Number(localStorage.getItem(LAST_ACTIVE_KEY));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

function getLastActive(): number | undefined {
  return memoryStamp ?? storedStamp();
}

/** Stamps the "last active" clock. Input stamps are throttled; hidden and push stamps are not. */
export function markActive(throttled = false): void {
  const now = Date.now();
  if (throttled && now - lastInputStamp < INPUT_THROTTLE) return;
  lastInputStamp = now;
  memoryStamp = now;
  try {
    localStorage.setItem(LAST_ACTIVE_KEY, String(now));
  } catch {
    // Storage refused: the in-memory clock still works for this page.
  }
}

const phoneApp = () => isPhoneApp((q) => window.matchMedia(q), (navigator as { standalone?: boolean }).standalone);

let loadDecision: boolean | undefined;
function decideOnLoad(): boolean {
  if (loadDecision !== undefined) return loadDecision;
  const push = new URLSearchParams(location.search).has('push');
  if (push) history.replaceState(null, '', location.pathname + location.hash);
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  loadDecision = resetOnLoad({ push, navType: nav?.type, lastActive: getLastActive(), now: Date.now() });
  return loadDecision;
}

/**
 * In the installed phone app, moves to the first agent's chat on a fresh start. `holdSeen` is true
 * after an idle reset until the next input or return, so the chat isn't marked seen untouched.
 */
export function useFreshStart(agents: readonly { id: string }[] | undefined, replace: (hash: string) => void): { holdSeen: boolean } {
  const [holdSeen, setHoldSeen] = useState(false);
  const agentsRef = useRef(agents);
  const replaceRef = useRef(replace);
  agentsRef.current = agents;
  replaceRef.current = replace;
  const loaded = useRef(false);

  useLayoutEffect(() => {
    if (!agents || loaded.current) return;
    loaded.current = true;
    // Decided (and `?push` stripped) in every window, so a push-opened desktop window loses it too.
    const reset = decideOnLoad();
    if (!phoneApp()) return;
    if (reset) {
      const target = resetTarget(agents, location.hash);
      if (target) replaceRef.current(target);
    }
    markActive();
  }, [agents]);

  useEffect(() => {
    if (!phoneApp()) return;
    // Resets if the app has been away or idle long enough; returns whether it moved.
    const check = (): boolean => {
      if (!isFresh(Date.now(), getLastActive())) return false;
      const target = resetTarget(agentsRef.current, location.hash);
      markActive();
      if (!target) return false;
      replaceRef.current(target);
      return true;
    };
    let lastInput = 0;
    const onInput = (e: Event) => {
      if (e.type === 'scroll') {
        if (Date.now() - lastInput > SCROLL_AFTER_INPUT) return;
      } else lastInput = Date.now();
      markActive(true);
      setHoldSeen(false);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') markActive();
      else {
        check();
        setHoldSeen(false);
      }
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'scroll'] as const;
    for (const e of events) window.addEventListener(e, onInput, { capture: true, passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && check()) setHoldSeen(true);
    }, CHECK_EVERY);
    return () => {
      for (const e of events) window.removeEventListener(e, onInput, { capture: true });
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(timer);
    };
  }, []);

  return { holdSeen };
}
