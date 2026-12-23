import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type BrowserState } from './api';

/** The agent's browser state, loaded on mount. A reply older than the last one applied is dropped. */
export function useBrowserState(agentId: string) {
  const [state, setState] = useState<BrowserState>();
  const [loadError, setLoadError] = useState<string>();
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++request.current;
    try {
      const next = await api.browser(agentId);
      if (seq !== request.current) return;
      setState(next);
      setLoadError(undefined);
    } catch (err) {
      if (seq === request.current) setLoadError((err as Error).message);
    }
  }, [agentId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Runs a POST that answers with the new state. */
  const post = useCallback(async (call: Promise<BrowserState>) => {
    const next = await call;
    // A poll that is still in flight may carry the state from before the call.
    request.current++;
    setState(next);
  }, []);

  return { state, loadError, refresh, post };
}
