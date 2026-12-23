import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Agent, type ComputerAction, type ComputerState, type LockedFile } from './api';
import { dateTime } from './format';
import { useRefresh } from './refresh';

const STATUS_NAMES: Record<ComputerState['status'], string> = {
  off: 'Off',
  creating: 'Creating…',
  running: 'Running',
  stopped: 'Stopped',
  error: 'Error',
};

const POLL_MS = 2000;
/** How long to keep polling after an action: a long one (202) is still under way when it answers. */
const SETTLE_MS = 20_000;

/** The agent's Computer section: its sandboxed container and the workspace lock. */
export function Computer({ agent }: { agent: Agent }) {
  const [state, setState] = useState<ComputerState>();
  const [loadError, setLoadError] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [settling, setSettling] = useState(0);
  const [unlocking, setUnlocking] = useState(false);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++request.current;
    try {
      const next = await api.computer(agent.id);
      if (seq !== request.current) return;
      setState(next);
      setLoadError(undefined);
    } catch (err) {
      if (seq === request.current) setLoadError((err as Error).message);
    }
  }, [agent.id]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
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

  const act = async (action: ComputerAction) => {
    setBusy(true);
    setError(undefined);
    try {
      const next = await api.computerAction(agent.id, action);
      // A poll that is still in flight may carry the state from before the action.
      request.current++;
      setState(next);
      setSettling((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
      await refresh();
    }
    setBusy(false);
  };

  const disabled = busy || state?.status === 'creating';

  return (
    <section className="computer" aria-labelledby="computer-heading">
      <h2 id="computer-heading">Computer</h2>
      {loadError && <p className="error">{loadError}</p>}
      {!state && !loadError && <p className="empty">Loading…</p>}
      {state && (
        <div className="connector">
          <small>A sandboxed Linux container where the agent writes files and runs code.</small>

          {!state.available ? (
            <div>
              <p className="error">{state.reason ?? "The computer isn't available."}</p>
              <small>
                Run <code>scripts/setup-host.sh</code>, then <code>docker compose up -d socket-proxy</code> and{' '}
                <code>docker compose build agent-image</code>; see README.
              </small>
              {/* Turning it off needs no Docker, so the agent stops getting tools that can't work. */}
              {state.enabled && (
                <label className="checkbox">
                  <input type="checkbox" role="switch" checked disabled={disabled} onChange={() => void act('disable')} />
                  <span>
                    Computer on
                    <small>Turning it off keeps the workspace.</small>
                  </span>
                </label>
              )}
            </div>
          ) : (
            <>
              <label className="checkbox">
                <input
                  type="checkbox"
                  role="switch"
                  checked={state.enabled}
                  disabled={disabled}
                  onChange={(e) => void act(e.target.checked ? 'enable' : 'disable')}
                />
                <span>
                  Computer on
                  <small>Turning it off keeps the workspace.</small>
                </span>
              </label>
              <p role="status" className={state.status === 'error' ? 'error' : undefined}>
                Status: {STATUS_NAMES[state.status]}
                {state.status === 'error' && state.error && `: ${state.error}`}
              </p>
              {state.enabled && (
                <div className="actions">
                  <button type="button" disabled={disabled} onClick={() => void act('restart')}>
                    Restart
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      if (confirm('Recreates the computer; files in the workspace are kept')) void act('reset');
                    }}
                  >
                    Reset
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={disabled}
                    onClick={() => {
                      if (confirm('Deletes every file in the workspace')) void act('delete-workspace');
                    }}
                  >
                    Delete workspace
                  </button>
                </div>
              )}
            </>
          )}

          {state.workspacePrivate && (
            <>
              <span className="badge badge-locked">Locked down — private data in the workspace</span>
              <small>Every command the agent runs needs your approval until you unlock the workspace.</small>
              <div className="actions">
                <button type="button" disabled={disabled} onClick={() => setUnlocking(true)}>
                  Unlock
                </button>
              </div>
            </>
          )}
          {error && <p className="error">{error}</p>}
        </div>
      )}
      {unlocking && (
        <UnlockDialog
          agentId={agent.id}
          onClose={() => setUnlocking(false)}
          onUnlock={(action) => {
            setUnlocking(false);
            void act(action);
          }}
        />
      )}
    </section>
  );
}

type UnlockDialogProps = {
  agentId: string;
  onClose: () => void;
  onUnlock: (action: 'unlock' | 'unlock-delete') => void;
};

/** Lists what changed since the lock, so you see what you're releasing. */
function UnlockDialog({ agentId, onClose, onUnlock }: UnlockDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [files, setFiles] = useState<LockedFile[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
    let stale = false;
    api.lockedFiles(agentId).then(
      (list) => !stale && setFiles(list),
      (err: Error) => !stale && setError(err.message),
    );
    return () => {
      stale = true;
    };
  }, [agentId]);

  return (
    <dialog ref={dialog} className="unlock-dialog" aria-labelledby="unlock-heading" onClose={onClose}>
      <h3 id="unlock-heading">Unlock the workspace</h3>
      <p>Files changed since it was locked:</p>
      {error && <p className="error">Couldn't list the files: {error}</p>}
      {!files && !error && <p className="empty">Loading…</p>}
      {files?.length === 0 && <p className="empty">No files changed</p>}
      {files && (
        <p className="hint">
          {files.length > 0 ? 'Deleting' : 'Clearing'} also restarts the computer fresh, which wipes anything outside{' '}
          <code>/workspace</code>, such as <code>/tmp</code>.
        </p>
      )}
      {files && files.length > 0 && (
        <ul>
          {files.map((f) => (
            <li key={f.path}>
              <code>{f.path}</code>
              <small>
                {fileSize(f.size)}, {dateTime(f.modifiedAt)}
              </small>
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        {files && (
          <button type="button" className="primary" onClick={() => onUnlock('unlock-delete')}>
            {files.length > 0 ? 'Delete these and unlock' : 'Clear and unlock'}
          </button>
        )}
        <button type="button" disabled={!files && !error} onClick={() => onUnlock('unlock')}>
          Unlock anyway
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}

/** 950 B, 12.8 kB, 1.3 MB. */
function fileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
