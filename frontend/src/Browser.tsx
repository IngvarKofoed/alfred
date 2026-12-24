import { useCallback, useEffect, useState } from 'react';
import { api, type Agent, type BrowserAction, type BrowserState } from './api';
import { useBrowserState } from './browserState';
import { useRefresh } from './refresh';

export const BROWSER_STATUS_NAMES: Record<BrowserState['status'], string> = {
  off: 'Off',
  creating: 'Creating…',
  running: 'Running',
  stopped: 'Stopped',
  error: 'Error',
};

const POLL_MS = 2000;
/** How long to keep polling after an action: a long one (202) is still under way when it answers. */
const SETTLE_MS = 20_000;

/** The agent's Browser section: its own container with a persistent profile. */
export function Browser({ agent }: { agent: Agent }) {
  const { state, loadError, refresh, post } = useBrowserState(agent.id);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [settling, setSettling] = useState(0);

  useRefresh(refresh);

  const polling = state?.status === 'creating' || settling > 0;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [polling, refresh]);

  useEffect(() => {
    if (!settling) return;
    const timer = setTimeout(() => setSettling(0), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settling]);

  const act = useCallback(
    async (action: BrowserAction) => {
      setBusy(true);
      setError(undefined);
      try {
        await post(api.browserAction(agent.id, action));
        setSettling((n) => n + 1);
      } catch (err) {
        setError((err as Error).message);
        await refresh();
      }
      setBusy(false);
    },
    [agent.id, post, refresh],
  );

  const disabled = busy || state?.status === 'creating';
  // A screened agent searches through the browser, so it stays on while screening is.
  const keepOn = agent.screening && Boolean(state?.enabled);

  return (
    <section className="browser-settings" aria-labelledby="browser-heading">
      <h2 id="browser-heading">Browser</h2>
      {loadError && <p className="error">{loadError}</p>}
      {!state && !loadError && <p className="empty">Loading…</p>}
      {state && (
        <div className="connector">
          <small>A web browser of the agent's own. Sign-ins and tabs are kept, and you can take control of it.</small>
          {!state.available && <p className="error">{state.reason ?? "The browser isn't available."}</p>}
          {/* Shown when on even if unavailable, so a broken one can be turned off. */}
          {(state.available || state.enabled) && (
            <label className="checkbox">
              <input
                type="checkbox"
                role="switch"
                checked={state.enabled}
                disabled={disabled || keepOn}
                onChange={(e) => void act(e.target.checked ? 'enable' : 'disable')}
              />
              <span>
                Browser on
                <small>{keepOn ? 'Turn screening off first' : 'Turning it off keeps the profile.'}</small>
              </span>
            </label>
          )}
          {state.available && (
            <p role="status" className={state.status === 'error' ? 'error' : undefined}>
              Status: {BROWSER_STATUS_NAMES[state.status]}
              {state.status === 'error' && state.error && `: ${state.error}`}
            </p>
          )}
          {state.available && state.enabled && (
            <div className="actions">
              <a href={`#/a/${agent.id}/browser`}>Open</a>
              <button type="button" disabled={disabled} onClick={() => void act('restart')}>
                Restart
              </button>
              <button
                type="button"
                className="danger"
                disabled={disabled}
                onClick={() => {
                  if (confirm('This signs you out of every site in this browser.')) void act('delete-profile');
                }}
              >
                Delete profile
              </button>
            </div>
          )}
          {error && <p className="error">{error}</p>}
        </div>
      )}
    </section>
  );
}
