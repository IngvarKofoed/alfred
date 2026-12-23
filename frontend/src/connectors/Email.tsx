import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Connection, type ConnectorResource, type SpecialUse } from '../api';
import type { ConnectorSettingsProps } from './index';

const KIND = 'email';

type Security = 'tls' | 'starttls';

type Settings = {
  imapHost: string;
  imapPort: number;
  imapSecurity: Security;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: Security;
  username: string;
  fromAddress: string;
  fromName: string;
};

type Tick = { id: string; read: boolean; organize: boolean };
type Config = {
  folders: Tick[];
  send: boolean;
  serverSavesSent: boolean;
  trashFolder: string | null;
  sentFolder: string | null;
};

const SECURITY_NAMES: Record<Security, string> = { tls: 'TLS', starttls: 'STARTTLS' };

const SPECIAL_NAMES: Record<SpecialUse, string> = {
  '\\Inbox': 'Inbox',
  '\\Sent': 'Sent',
  '\\Trash': 'Trash',
  '\\Drafts': 'Drafts',
  '\\Junk': 'Junk',
  '\\Archive': 'Archive',
};

const settingsOf = (connection: Connection) => connection.settings as Partial<Settings>;

const configOf = (connection: Connection): Config => {
  const config = connection.config as Partial<Config> | null | undefined;
  return {
    folders: config?.folders ?? [],
    send: config?.send ?? false,
    serverSavesSent: config?.serverSavesSent ?? false,
    trashFolder: config?.trashFolder ?? null,
    sentFolder: config?.sentFolder ?? null,
  };
};

/** `edit`: any field, the password only if it changes. `reconnect`: a new password is needed. */
type Mode = 'edit' | 'reconnect';

export function Email({ agent, connection, refresh }: ConnectorSettingsProps) {
  const [mode, setMode] = useState<Mode>();
  /** Bumped to load the folder list again. */
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  if (!connection) {
    return <ServerForm agentId={agent.id} refresh={refresh} />;
  }

  const disconnect = async () => {
    if (!confirm(`Disconnect ${connection.account} from ${agent.name}?`)) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.disconnect(agent.id, KIND);
      setMode(undefined);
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
      {connection.status !== 'ok' && (
        <p className="error">
          {connection.status === 'reconnect' ? 'Login refused — reconnect' : "The mail server can't be reached right now"}
          {connection.error && <small className="error-detail">{connection.error}</small>}
        </p>
      )}

      {mode ? (
        <ServerForm
          key={mode}
          agentId={agent.id}
          connection={connection}
          mode={mode}
          refresh={refresh}
          onCancel={() => setMode(undefined)}
          onConnected={() => {
            setMode(undefined);
            setAttempt((n) => n + 1);
          }}
        />
      ) : (
        <ServerSettings settings={settingsOf(connection)} />
      )}

      <Folders
        key={`${connection.account} ${attempt}`}
        agentId={agent.id}
        connection={connection}
        refresh={refresh}
        retry={() => setAttempt((n) => n + 1)}
      />

      {error && <p className="error">{error}</p>}
      <div className="actions">
        {!mode && connection.status !== 'ok' && (
          <button type="button" className="primary" onClick={() => setMode('reconnect')} disabled={busy}>
            Reconnect
          </button>
        )}
        {!mode && (
          <button type="button" onClick={() => setMode('edit')} disabled={busy}>
            Edit settings
          </button>
        )}
        <button type="button" className="danger" onClick={disconnect} disabled={busy}>
          Disconnect
        </button>
      </div>
    </>
  );
}

/** The stored server settings, read-only. The password is never sent to the browser. */
function ServerSettings({ settings }: { settings: Partial<Settings> }) {
  const server = (host?: string, port?: number, security?: Security) =>
    `${host}:${port} (${security && SECURITY_NAMES[security]})`;
  return (
    <dl className="connector-details">
      <dt>IMAP</dt>
      <dd>{server(settings.imapHost, settings.imapPort, settings.imapSecurity)}</dd>
      <dt>SMTP</dt>
      <dd>{server(settings.smtpHost, settings.smtpPort, settings.smtpSecurity)}</dd>
      <dt>Username</dt>
      <dd>{settings.username}</dd>
      <dt>From</dt>
      <dd>{settings.fromName ? `${settings.fromName} <${settings.fromAddress}>` : settings.fromAddress}</dd>
    </dl>
  );
}

type ServerFormProps = {
  agentId: string;
  refresh: () => Promise<void>;
  /** The connection being changed; missing when connecting for the first time. */
  connection?: Connection;
  mode?: Mode;
  onConnected?: () => void;
  onCancel?: () => void;
};

/** The settings as the form holds them: ports are text so they can be emptied while typing. */
type Fields = Omit<Settings, 'imapPort' | 'smtpPort'> & { imapPort: string; smtpPort: string };

function fieldsOf(settings: Partial<Settings>): Fields {
  return {
    imapHost: settings.imapHost ?? '',
    imapPort: String(settings.imapPort ?? 993),
    imapSecurity: settings.imapSecurity ?? 'tls',
    smtpHost: settings.smtpHost ?? '',
    smtpPort: String(settings.smtpPort ?? 465),
    smtpSecurity: settings.smtpSecurity ?? 'tls',
    username: settings.username ?? '',
    // Left empty when it is the username, so it keeps following it.
    fromAddress: settings.fromAddress === settings.username ? '' : (settings.fromAddress ?? ''),
    fromName: settings.fromName ?? '',
  };
}

function toSettings(fields: Fields): Settings {
  const username = fields.username.trim();
  return {
    imapHost: fields.imapHost.trim(),
    imapPort: Number(fields.imapPort),
    imapSecurity: fields.imapSecurity,
    smtpHost: fields.smtpHost.trim(),
    smtpPort: Number(fields.smtpPort),
    smtpSecurity: fields.smtpSecurity,
    username,
    fromAddress: fields.fromAddress.trim() || username,
    fromName: fields.fromName.trim(),
  };
}

const plainText = { autoComplete: 'off', autoCapitalize: 'none', spellCheck: false } as const;

function ServerForm({ agentId, refresh, connection, mode, onConnected, onCancel }: ServerFormProps) {
  const [initial] = useState(() => fieldsOf(connection ? settingsOf(connection) : {}));
  const [fields, setFields] = useState(initial);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const set = (patch: Partial<Fields>) => setFields((f) => ({ ...f, ...patch }));

  /** Swaps the usual port along with the security; a port of your own is left alone. */
  const setSmtpSecurity = (smtpSecurity: Security) => {
    const [from, to] = smtpSecurity === 'starttls' ? ['465', '587'] : ['587', '465'];
    setFields((f) => ({ ...f, smtpSecurity, smtpPort: f.smtpPort === from || !f.smtpPort ? to : f.smtpPort }));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    const settings = toSettings(fields);
    // A part that isn't sent keeps what is stored.
    const unchanged = mode === 'reconnect' && JSON.stringify(settings) === JSON.stringify(toSettings(initial));
    try {
      await api.connect(agentId, KIND, {
        settings: unchanged ? undefined : settings,
        credentials: password ? { password } : undefined,
      });
      setPassword('');
      await refresh();
      onConnected?.();
    } catch (err) {
      setError((err as Error).message);
      // With a stored connection, the failed test may have changed its status.
      if (connection) void refresh();
    }
    setBusy(false);
  };

  const passwordField = (
    <label className="field">
      <span>App password</span>
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        autoComplete="off"
        required={mode !== 'edit'}
        autoFocus={mode === 'reconnect'}
      />
      <small>
        {mode === 'edit'
          ? 'Leave empty to keep the stored password.'
          : 'Use an app password from your mail provider, if it has them, not your main password.'}
      </small>
    </label>
  );

  return (
    <form className="connector-form" onSubmit={submit}>
      {mode === 'reconnect' && passwordField}

      <div className="server-row">
        <label className="field">
          <span>IMAP server</span>
          <input {...plainText} value={fields.imapHost} onChange={(e) => set({ imapHost: e.target.value })} required />
        </label>
        <label className="field">
          <span>Port</span>
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={65535}
            value={fields.imapPort}
            onChange={(e) => set({ imapPort: e.target.value })}
            aria-label="IMAP port"
            required
          />
        </label>
        <label className="field">
          <span>Security</span>
          <select
            value={fields.imapSecurity}
            onChange={(e) => set({ imapSecurity: e.target.value as Security })}
            aria-label="IMAP security"
          >
            <option value="tls">TLS</option>
            <option value="starttls">STARTTLS</option>
          </select>
        </label>
      </div>

      <div className="server-row">
        <label className="field">
          <span>SMTP server</span>
          <input {...plainText} value={fields.smtpHost} onChange={(e) => set({ smtpHost: e.target.value })} required />
        </label>
        <label className="field">
          <span>Port</span>
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={65535}
            value={fields.smtpPort}
            onChange={(e) => set({ smtpPort: e.target.value })}
            aria-label="SMTP port"
            required
          />
        </label>
        <label className="field">
          <span>Security</span>
          <select
            value={fields.smtpSecurity}
            onChange={(e) => setSmtpSecurity(e.target.value as Security)}
            aria-label="SMTP security"
          >
            <option value="tls">TLS</option>
            <option value="starttls">STARTTLS</option>
          </select>
        </label>
      </div>

      <label className="field">
        <span>Username</span>
        <input
          {...plainText}
          inputMode="email"
          value={fields.username}
          onChange={(e) => set({ username: e.target.value })}
          required
        />
      </label>
      {mode !== 'reconnect' && passwordField}
      <label className="field">
        <span>From address</span>
        <input
          {...plainText}
          inputMode="email"
          value={fields.fromAddress}
          onChange={(e) => set({ fromAddress: e.target.value })}
          placeholder={fields.username.trim() || 'Same as the username'}
        />
      </label>
      <label className="field">
        <span>Display name</span>
        <input value={fields.fromName} onChange={(e) => set({ fromName: e.target.value })} autoComplete="off" />
      </label>

      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Connecting…' : mode === 'edit' ? 'Save' : 'Connect'}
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

type FoldersProps = {
  agentId: string;
  connection: Connection;
  refresh: () => Promise<void>;
  retry: () => void;
};

/** What the agent may do with the mailbox, saved on every change. */
function Folders({ agentId, connection, refresh, retry }: FoldersProps) {
  const [resources, setResources] = useState<ConnectorResource[]>();
  const [loadError, setLoadError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  /** What is being saved, shown until the reloaded connection has it. */
  const [saving, setSaving] = useState<Config>();
  const status = useRef(connection.status);
  status.current = connection.status;

  useEffect(() => {
    let stale = false;
    api.connectionResources(agentId, KIND).then(
      (list) => {
        if (stale) return;
        setResources(list);
        // Reaching the server may have cleared an earlier status.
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
        <p className="error">Couldn't load the folders: {loadError}</p>
        <div className="actions">
          <button type="button" onClick={retry}>
            Try again
          </button>
        </div>
      </>
    );
  }
  if (!resources) return <p className="empty">Loading folders…</p>;

  const config = saving ?? configOf(connection);
  const tickOf = (id: string) => config.folders.find((t) => t.id === id) ?? { id, read: false, organize: false };
  /** A chosen folder that is gone counts as none. */
  const existing = (id: string | null) => (resources.some((r) => r.id === id) ? id : null);
  const trashFolder = existing(config.trashFolder);
  const sentFolder = existing(config.sentFolder);

  const save = async (patch: Partial<Config>) => {
    const merged = { ...config, trashFolder, sentFolder, ...patch };
    // Only folders that still exist are sent.
    const folders = resources
      .map((r) => merged.folders.find((t) => t.id === r.id))
      .filter((t): t is Tick => Boolean(t && (t.read || t.organize)));
    const next = { ...merged, folders };
    setSaving(next);
    setSaveError(undefined);
    try {
      await api.configureConnection(agentId, KIND, next);
    } catch (err) {
      setSaveError((err as Error).message);
    }
    await refresh();
    setSaving(undefined);
  };

  const saveTick = (changed: Tick) => save({ folders: [...config.folders.filter((t) => t.id !== changed.id), changed] });

  const folderSelect = (label: string, value: string | null, onChange: (id: string | null) => void) => (
    <label className="field">
      <span>{label}</span>
      <select value={value ?? ''} disabled={Boolean(saving)} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">None</option>
        {resources.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <>
      {!resources.length && <p className="empty">This mailbox has no folders.</p>}
      <ul className="resource-list">
        {resources.map((r) => {
          const tick = tickOf(r.id);
          return (
            <li key={r.id}>
              <span className="resource-name">
                {r.name}
                {r.specialUse && <span className="badge">{SPECIAL_NAMES[r.specialUse]}</span>}
              </span>
              <label className="checkbox">
                <input
                  type="checkbox"
                  aria-label={`Read ${r.name}`}
                  checked={tick.read || tick.organize}
                  disabled={Boolean(saving)}
                  onChange={(e) =>
                    saveTick({ id: r.id, read: e.target.checked, organize: e.target.checked && tick.organize })
                  }
                />
                <span>Read</span>
              </label>
              <label className="checkbox" title={r.writable ? undefined : 'This folder is read-only'}>
                <input
                  type="checkbox"
                  aria-label={`Organize ${r.name}`}
                  checked={tick.organize}
                  disabled={Boolean(saving) || (!r.writable && !tick.organize)}
                  onChange={(e) => saveTick({ id: r.id, read: tick.read || e.target.checked, organize: e.target.checked })}
                />
                <span>Organize</span>
              </label>
            </li>
          );
        })}
      </ul>

      <label className="checkbox">
        <input
          type="checkbox"
          role="switch"
          checked={config.send}
          disabled={Boolean(saving)}
          onChange={(e) => save({ send: e.target.checked })}
        />
        <span>
          May send mail
          <small>Every message still needs your approval.</small>
        </span>
      </label>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={config.serverSavesSent}
          disabled={Boolean(saving)}
          onChange={(e) => save({ serverSavesSent: e.target.checked })}
        />
        <span>
          Server saves sent mail
          <small>Tick if your provider puts sent mail in Sent itself, as Gmail does.</small>
        </span>
      </label>

      <div>
        {folderSelect('Trash', trashFolder, (id) => save({ trashFolder: id }))}
        {!trashFolder && <small>Delete is off</small>}
      </div>
      <div>
        {folderSelect('Sent', sentFolder, (id) => save({ sentFolder: id }))}
        {!sentFolder && !config.serverSavesSent && <small>No copy of sent mail is saved</small>}
      </div>

      {!config.send && !config.folders.some((t) => t.read || t.organize) && (
        <small>Tick a folder to read, or let the agent send, to give it the email tools.</small>
      )}
      {saveError && <p className="error">{saveError}</p>}
    </>
  );
}
