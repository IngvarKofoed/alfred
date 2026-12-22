import { useEffect, useRef } from 'react';

/**
 * Calls `reload` when a push arrives (the service worker posts `refresh`), when the window
 * regains focus, and every `interval` ms while the page is visible.
 */
export function useRefresh(reload: () => void, interval = 60_000) {
  const latest = useRef(reload);
  latest.current = reload;

  useEffect(() => {
    const run = () => latest.current();
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === 'refresh') run();
    };
    const timer = setInterval(() => {
      if (!document.hidden) run();
    }, interval);
    addEventListener('focus', run);
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => {
      clearInterval(timer);
      removeEventListener('focus', run);
      navigator.serviceWorker?.removeEventListener('message', onMessage);
    };
  }, [interval]);
}
