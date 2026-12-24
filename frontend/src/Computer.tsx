import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  workspaceFileUrl,
  type Agent,
  type ComputerAction,
  type ComputerState,
  type LockedFile,
  type WorkspaceEntry,
  type WorkspaceListing,
  type WorkspaceText,
} from './api';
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
  const [browsing, setBrowsing] = useState(false);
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
                  {state.status === 'running' && (
                    <button type="button" onClick={() => setBrowsing(true)}>
                      Files
                    </button>
                  )}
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
              <span className="badge badge-locked">{agent.screening ? 'Locked · ignored while screening is on' : 'Locked down — private data in the workspace'}</span>
              <small>
                {agent.screening
                  ? "Private data was written to the workspace. While screening is on, commands run without asking; if you turn screening off, every command needs your approval until you unlock it."
                  : 'Every command the agent runs needs your approval until you unlock the workspace.'}
              </small>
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
      {browsing && <FilesDialog agentId={agent.id} onClose={() => setBrowsing(false)} />}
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

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
/** The backend's text allowlist (backend/src/computer/files.ts `TEXT_EXTENSIONS`); keep them the same. */
const TEXT_EXTENSIONS = new Set(
  (
    'txt md markdown rst csv tsv json jsonl ndjson geojson py pyi js mjs cjs jsx ts mts cts tsx sh bash zsh ' +
    'log yaml yml toml ini cfg conf env properties html htm css scss xml sql r rb php pl lua go rs ' +
    'java kt swift c h cc cpp hpp cs diff patch tex gitignore'
  ).split(' '),
);

/** How a file opens. One without an extension (Makefile, .gitignore) is tried as text. */
function fileKind(name: string): 'image' | 'text' | 'other' {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return 'text';
  const extension = name.slice(dot + 1).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  return TEXT_EXTENSIONS.has(extension) ? 'text' : 'other';
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function download(agentId: string, path: string) {
  const link = document.createElement('a');
  link.href = workspaceFileUrl(agentId, path, true);
  link.download = baseName(path);
  document.body.append(link);
  link.click();
  link.remove();
}

/** Where the Files dialog is; paths are relative to /workspace, which is ''. */
type Place = { type: 'dir' | 'file'; path: string };

/** A read-only browser of the running computer's workspace. */
function FilesDialog({ agentId, onClose }: { agentId: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [place, setPlace] = useState<Place>({ type: 'dir', path: '' });

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  const segments = place.path ? place.path.split('/') : [];
  const parent = segments.slice(0, -1).join('/');

  const open = async (entry: WorkspaceEntry) => {
    const path = place.path ? `${place.path}/${entry.name}` : entry.name;
    if (entry.type === 'dir') return setPlace({ type: 'dir', path });
    // The listing doesn't say what a link points to: a folder if it lists as one.
    if (entry.type === 'symlink') {
      const isDir = await api.workspaceFiles(agentId, path).then(
        () => true,
        () => false,
      );
      if (isDir) return setPlace({ type: 'dir', path });
    }
    if (fileKind(entry.name) === 'other') download(agentId, path);
    else setPlace({ type: 'file', path });
  };

  return (
    <dialog ref={dialog} className="files-dialog" aria-label="Workspace files" onClose={onClose}>
      <div className="files-head">
        <nav className="breadcrumb" aria-label="Path">
          {['/workspace', ...segments].map((name, i) => (
            <Fragment key={i}>
              {i > 0 && <span>/</span>}
              <button
                type="button"
                aria-current={i === segments.length ? 'page' : undefined}
                disabled={i === segments.length && (i > 0 || place.type === 'dir')}
                onClick={() => setPlace({ type: 'dir', path: segments.slice(0, i).join('/') })}
              >
                {name}
              </button>
            </Fragment>
          ))}
        </nav>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
      {place.type === 'dir' ? (
        <Folder key={place.path} agentId={agentId} path={place.path} onOpen={(entry) => void open(entry)} />
      ) : (
        <>
          <div className="actions">
            <button type="button" onClick={() => setPlace({ type: 'dir', path: parent })}>
              Back
            </button>
            <button type="button" onClick={() => download(agentId, place.path)}>
              Download
            </button>
          </div>
          <FileView key={place.path} agentId={agentId} path={place.path} />
        </>
      )}
    </dialog>
  );
}

function Folder({ agentId, path, onOpen }: { agentId: string; path: string; onOpen: (entry: WorkspaceEntry) => void }) {
  const [listing, setListing] = useState<WorkspaceListing>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let stale = false;
    api.workspaceFiles(agentId, path).then(
      (next) => !stale && setListing(next),
      (err: Error) => !stale && setError(err.message),
    );
    return () => {
      stale = true;
    };
  }, [agentId, path]);

  if (error) return <p className="error">{error}</p>;
  if (!listing) return <p className="empty">Loading…</p>;
  if (!listing.entries.length) return <p className="empty">This folder is empty.</p>;
  // Folders first; the backend's order within each.
  const entries = [...listing.entries].sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir'));
  return (
    <>
      {listing.truncated && <p className="hint">Showing the first 1,000 entries</p>}
      <ul className="files-list">
        {entries.map((entry) => (
          <li key={entry.name}>
            <button type="button" disabled={entry.type === 'other'} onClick={() => onOpen(entry)}>
              <span>{entry.type === 'dir' ? `${entry.name}/` : entry.name}</span>
              <small>
                {entry.type === 'file' && `${fileSize(entry.size)}, `}
                {entry.type === 'symlink' && 'link, '}
                {dateTime(entry.modifiedAt)}
              </small>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** An image or a text preview. */
function FileView({ agentId, path }: { agentId: string; path: string }) {
  const image = fileKind(baseName(path)) === 'image';
  const [text, setText] = useState<WorkspaceText>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (image) return;
    let stale = false;
    api.workspaceText(agentId, path).then(
      (next) => {
        if (stale) return;
        setText(next);
        if (next.binary) download(agentId, path);
      },
      (err: Error) => !stale && setError(err.message),
    );
    return () => {
      stale = true;
    };
  }, [agentId, path, image]);

  if (error) return <p className="error">{error}</p>;
  if (image) {
    return (
      <div className="file-preview">
        <img src={workspaceFileUrl(agentId, path)} alt={baseName(path)} onError={() => setError("Couldn't load the image.")} />
      </div>
    );
  }
  if (!text) return <p className="empty">Loading…</p>;
  if (text.binary) return <p className="empty">Not a text file, so it was downloaded.</p>;
  return (
    <>
      {text.truncated && <p className="hint">Showing the first 200,000 characters; download for the rest</p>}
      <pre className="file-preview">{text.content}</pre>
    </>
  );
}

/** 950 B, 12.8 kB, 1.3 MB. */
function fileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
