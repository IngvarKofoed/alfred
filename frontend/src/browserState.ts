import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { api, type BrowserState } from './api';

const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/** Why control went back to the agent by itself, for the Browser view; undefined if it didn't. */
export function leaseEndedNotice(ended: BrowserState['lease']['ended'], formatTime: (iso: string) => string = clock) {
  if (!ended) return undefined;
  const why = ended.reason === 'left' ? 'the Browser view was away for 30 seconds' : '10 minutes without input';
  return `Control went back to the agent at ${formatTime(ended.at)}: ${why}`;
}

type Snapshot = { state?: BrowserState; loadError?: string };

/** One agent's browser state, shared by every hook instance for that agent. */
type Store = {
  snapshot: Snapshot;
  /** Bumped by every refresh and post: a reply older than the last one applied is dropped. */
  seq: number;
  listeners: Set<() => void>;
};

const stores = new Map<string, Store>();

function storeFor(agentId: string): Store {
  let store = stores.get(agentId);
  if (!store) {
    store = { snapshot: {}, seq: 0, listeners: new Set() };
    stores.set(agentId, store);
  }
  return store;
}

function set(store: Store, snapshot: Snapshot) {
  store.snapshot = snapshot;
  for (const l of store.listeners) l();
}

export function subscribe(agentId: string, listener: () => void): () => void {
  const store = storeFor(agentId);
  store.listeners.add(listener);
  return () => store.listeners.delete(listener);
}

export function getSnapshot(agentId: string): Snapshot {
  return storeFor(agentId).snapshot;
}

/** Loads the state. Replies are applied only if nothing newer has started or been applied since. */
export async function refreshBrowserState(agentId: string, load: (id: string) => Promise<BrowserState> = api.browser) {
  const store = storeFor(agentId);
  const seq = ++store.seq;
  try {
    const next = await load(agentId);
    if (seq !== store.seq) return;
    set(store, { state: next, loadError: undefined });
  } catch (err) {
    if (seq === store.seq) set(store, { ...store.snapshot, loadError: (err as Error).message });
  }
}

/** Runs a POST that answers with the new state. */
export async function postBrowserState(agentId: string, call: Promise<BrowserState>) {
  const next = await call;
  const store = storeFor(agentId);
  // A poll that is still in flight, in any hook instance, may carry the state from before the call.
  store.seq++;
  set(store, { ...store.snapshot, state: next });
}

/**
 * The agent's browser state, loaded on mount. Every instance for one agent (the header, the
 * Settings Browser section, the Browser view) shares one state, so a toggle shows everywhere at once.
 */
export function useBrowserState(agentId: string) {
  const snapshot = useSyncExternalStore(
    useCallback((l: () => void) => subscribe(agentId, l), [agentId]),
    () => getSnapshot(agentId),
  );
  const refresh = useCallback(() => refreshBrowserState(agentId), [agentId]);
  const post = useCallback((call: Promise<BrowserState>) => postBrowserState(agentId, call), [agentId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { state: snapshot.state, loadError: snapshot.loadError, refresh, post };
}
