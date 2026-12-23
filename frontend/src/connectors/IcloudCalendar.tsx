import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Connection, type ConnectorResource } from '../api';
import type { ConnectorSettingsProps } from './index';

const KIND = 'icloud_calendar';

type Tick = { id: string; read: boolean; write: boolean };
type Config = { calendars?: Tick[] };

const ticksOf = (connection?: Connection): Tick[] => (connection?.config as Config | null | undefined)?.calendars ?? [];

export function IcloudCalendar({ agent, connection, refresh }: ConnectorSettingsProps) {
  const [reconnecting, setReconnecting] = useState(false);
  /** Bumped to load the calendar list again. */
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  if (!connection) {
    return <Credentials agentId={agent.id} refresh={refresh} />;
  }

  const disconnect = async () => {
    if (!confirm(`Disconnect ${connection.account} from ${agent.name}?`)) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.disconnect(agent.id, KIND);
      setReconnecting(false);
      await refresh();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  };

  return (
    <>
      <p>
        Connected as <strong>{connection.account}</strong>
      </p>
      {connection.status === 'reconnect' && <p className="error">Login refused — reconnect</p>}
      {connection.status === 'unreachable' && <p className="error">iCloud can't be reached right now</p>}

      <Calendars
        key={`${connection.account} ${attempt}`}
        agentId={agent.id}
        connection={connection}
        refresh={refresh}
        retry={() => setAttempt((n) => n + 1)}
      />

      {reconnecting && (
        <Credentials
          agentId={agent.id}
          account={String(connection.settings.username ?? connection.account)}
          refresh={refresh}
          onCancel={() => setReconnecting(false)}
          onConnected={() => {
            setReconnecting(false);
            setAttempt((n) => n + 1);
          }}
        />
      )}
      {error && <p className="error">{error}</p>}
      <div className="actions">
        {!reconnecting && (
          <button type="button" onClick={() => setReconnecting(true)} disabled={busy}>
            Reconnect
          </button>
        )}
        <button type="button" className="danger" onClick={disconnect} disabled={busy}>
          Disconnect
        </button>
      </div>
    </>
  );
}

type CredentialsProps = {
  agentId: string;
  /** The connected Apple ID, when reconnecting: only the password is asked for. */
  account?: string;
  refresh: () => Promise<void>;
  onConnected?: () => void;
  onCancel?: () => void;
};

function Credentials({ agentId, account, refresh, onConnected, onCancel }: CredentialsProps) {
  const [username, setUsername] = useState(account ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.connect(agentId, KIND, {
        settings: account === undefined ? { username: username.trim() } : undefined,
        credentials: { password },
      });
      setPassword('');
      await refresh();
      onConnected?.();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  };

  return (
    <form className="connector-form" onSubmit={submit}>
      <p className="notice">
        Use a separate Apple ID for Alfred and share your calendars to it: an app-specific password opens the whole
        iCloud account.
      </p>
      <label className="field">
        <span>Apple ID</span>
        <input
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          inputMode="email"
          readOnly={account !== undefined}
          required
        />
      </label>
      <label className="field">
        <span>App-specific password</span>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" required />
        <small>
          Not your Apple ID password. Create one under Sign-In and Security at{' '}
          <a href="https://appleid.apple.com" target="_blank" rel="noopener noreferrer">
            appleid.apple.com
          </a>
          .
        </small>
      </label>
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Connecting…' : 'Connect'}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

type CalendarsProps = {
  agentId: string;
  connection: Connection;
  refresh: () => Promise<void>;
  retry: () => void;
};

/** Which calendars the agent may read and write to, saved on every change. */
function Calendars({ agentId, connection, refresh, retry }: CalendarsProps) {
  const [resources, setResources] = useState<ConnectorResource[]>();
  const [loadError, setLoadError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  /** What is being saved, shown until the reloaded connection has it. */
  const [saving, setSaving] = useState<Tick[]>();
  const status = useRef(connection.status);
  status.current = connection.status;

  useEffect(() => {
    let stale = false;
    api.connectionResources(agentId, KIND).then(
      (list) => {
        if (stale) return;
        setResources(list);
        // Reaching iCloud may have cleared an earlier status.
        if (status.current !== 'ok') void refresh();
      },
      (err: Error) => {
        if (stale) return;
        setLoadError(err.message);
        // The failure may have changed the status.
        void refresh();
      },
    );
    return () => {
      stale = true;
    };
  }, [agentId, refresh]);

  if (loadError) {
    return (
      <>
        <p className="error">Couldn't load the calendars: {loadError}</p>
        <div className="actions">
          <button type="button" onClick={retry}>
            Try again
          </button>
        </div>
      </>
    );
  }
  if (!resources) return <p className="empty">Loading calendars…</p>;
  if (!resources.length) return <p className="empty">This account has no calendars.</p>;

  const ticks = saving ?? ticksOf(connection);
  const tickOf = (id: string) => ticks.find((t) => t.id === id) ?? { id, read: false, write: false };

  const save = async (changed: Tick) => {
    // Only calendars that still exist are sent.
    const calendars = resources
      .map((r) => (r.id === changed.id ? changed : tickOf(r.id)))
      .filter((t) => t.read || t.write);
    setSaving(calendars);
    setSaveError(undefined);
    try {
      await api.configureConnection(agentId, KIND, { calendars });
    } catch (err) {
      setSaveError((err as Error).message);
    }
    await refresh();
    setSaving(undefined);
  };

  return (
    <>
      <ul className="calendars">
        {resources.map((r) => {
          const tick = tickOf(r.id);
          return (
            <li key={r.id}>
              <span className="calendar-name">
                {r.color && <span className="calendar-color" style={{ backgroundColor: r.color }} />}
                {r.name}
              </span>
              <label className="checkbox">
                <input
                  type="checkbox"
                  aria-label={`Read ${r.name}`}
                  checked={tick.read || tick.write}
                  disabled={Boolean(saving)}
                  onChange={(e) => save({ id: r.id, read: e.target.checked, write: e.target.checked && tick.write })}
                />
                <span>Read</span>
              </label>
              <label className="checkbox" title={r.writable ? undefined : 'This calendar is read-only'}>
                <input
                  type="checkbox"
                  aria-label={`Write to ${r.name}`}
                  checked={tick.write}
                  disabled={Boolean(saving) || (!r.writable && !tick.write)}
                  onChange={(e) => save({ id: r.id, read: tick.read || e.target.checked, write: e.target.checked })}
                />
                <span>Write</span>
              </label>
            </li>
          );
        })}
      </ul>
      {!ticks.length && <small>Tick at least one calendar to give the agent the calendar tools.</small>}
      {saveError && <p className="error">{saveError}</p>}
    </>
  );
}
