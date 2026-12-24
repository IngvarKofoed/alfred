import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, MEMORY_EVENTS_PAGE, type MemoryEvent, type MemoryFile } from './api';
import { dateTime, fileName } from './format';
import { useRefresh } from './refresh';

const CORE = '/memories/MEMORY.md';

const limitFor = (path: string) => (path === CORE ? 4_000 : 20_000);

/** Unsaved text for a file, and the content it was edited from. */
type Draft = { text: string; base: string };

const SOURCE_LABELS: Record<MemoryEvent['source'], string> = {
  chat: 'Agent in chat',
  flush: 'Memory flush',
  user: 'You',
};

const ACTION_LABELS: Record<MemoryEvent['action'], string> = {
  view: 'viewed',
  create: 'created',
  str_replace: 'edited',
  insert: 'added to',
  delete: 'deleted',
  rename: 'renamed',
};

/** The agent's memory files and the log of changes to them. Mount with key={agentId}. */
export function Memory({ agentId }: { agentId: string }) {
  const [files, setFiles] = useState<MemoryFile[]>();
  const [events, setEvents] = useState<MemoryEvent[]>();
  const [more, setMore] = useState(false);
  const [selected, setSelected] = useState(CORE);
  // A file that exists only as a draft is a new one.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [error, setError] = useState<string>();
  const [newError, setNewError] = useState<string>();
  // Shown by the change log, which is where Restore is.
  const [restoreError, setRestoreError] = useState<string>();
  const request = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++request.current;
    try {
      const [list, page] = await Promise.all([api.memory(agentId), api.memoryEvents(agentId)]);
      if (seq !== request.current) return;
      setFiles(list);
      setEvents((old) => {
        if (!old) setMore(page.length === MEMORY_EVENTS_PAGE);
        return mergeEvents(old ?? [], page);
      });
      setLoadError(undefined);
    } catch (err) {
      if (seq === request.current) setLoadError((err as Error).message);
    }
  }, [agentId]);

  useEffect(() => {
    void reload();
  }, [reload]);
  // The agent can change its memory while this is open. Unsaved drafts are kept.
  useRefresh(reload);

  if (!files) {
    return loadError ? <div className="center error">{loadError}</div> : <div className="center">Loading…</div>;
  }

  const stored = new Map(files.map((f) => [f.path, f]));
  const paths = [...new Set([...stored.keys(), ...Object.keys(drafts)])].sort(
    (a, b) => Number(b === CORE) - Number(a === CORE) || a.localeCompare(b),
  );
  const path = paths.includes(selected) ? selected : paths[0];
  const file = path ? stored.get(path) : undefined;
  const draft = path ? drafts[path] : undefined;
  const text = draft?.text ?? file?.content ?? '';
  const over = path !== undefined && text.length > limitFor(path);

  const select = (next: string) => {
    setSelected(next);
    setError(undefined);
  };

  const dropDraft = (p: string) =>
    setDrafts((all) => {
      const { [p]: _, ...rest } = all;
      return rest;
    });

  const edit = (p: string, value: string) => {
    const f = stored.get(p);
    const base = drafts[p]?.base ?? f?.content ?? '';
    if (f && value === base) dropDraft(p);
    else setDrafts((all) => ({ ...all, [p]: { text: value, base } }));
  };

  /** Runs a change, reporting its failure; then loads what the server now has. */
  const act = async (action: () => Promise<unknown>, report = setError) => {
    setBusy(true);
    report(undefined);
    try {
      await action();
    } catch (err) {
      report((err as Error).message);
    }
    await reload();
    setBusy(false);
  };

  const save = (p: string, content: string) =>
    act(async () => {
      await api.saveMemory(agentId, p, content);
      await reload();
      // Keep what was typed while saving.
      setDrafts((all) => {
        const current = all[p];
        if (!current) return all;
        const { [p]: _, ...rest } = all;
        return current.text === content ? rest : { ...all, [p]: { text: current.text, base: content } };
      });
    });

  const remove = (p: string) => {
    if (!stored.has(p)) return dropDraft(p);
    if (!confirm(`Delete ${fileName(p)} from the agent's memory?`)) return;
    void act(async () => {
      await api.deleteMemory(agentId, p);
      dropDraft(p);
    });
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    const base = name.trim().replace(/\.md$/i, '');
    if (!base) return;
    if (/[/\\]/.test(base) || base.startsWith('.')) {
      setNewError("A name can't contain slashes or start with a dot.");
      return;
    }
    const next = `/memories/${base}.md`;
    if (paths.includes(next)) {
      setNewError(`${base}.md already exists.`);
      return;
    }
    setDrafts((all) => ({ ...all, [next]: { text: '', base: '' } }));
    setName('');
    setNewError(undefined);
    select(next);
  };

  const restore = (event: MemoryEvent, content: string) => {
    if (!confirm(`Replace ${fileName(event.path)} with the version from before this change?`)) return;
    select(event.path);
    void act(async () => {
      await api.saveMemory(agentId, event.path, content);
      dropDraft(event.path);
    }, setRestoreError);
  };

  return (
    <div className="tasks">
      {loadError && <p className="error">{loadError}</p>}

      <div className="memory-files">
        {paths.map((p) => (
          <button type="button" key={p} aria-pressed={p === path} onClick={() => select(p)}>
            <span>{fileName(p)}</span>
            <small>
              {!stored.has(p) ? 'not saved yet' : drafts[p] ? 'unsaved changes' : dateTime(stored.get(p)!.updatedAt)}
            </small>
          </button>
        ))}
      </div>

      <form className="memory-new" onSubmit={create}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New file name" aria-label="New file name" />
        <button type="submit" disabled={!name.trim()}>
          Create
        </button>
      </form>
      {newError && <p className="error">{newError}</p>}

      {path && (
        <section className="task memory-editor">
          <div className="task-head">
            <h3>{fileName(path)}</h3>
            {path === CORE && <span className="badge">always in the prompt</span>}
          </div>
          <textarea value={text} onChange={(e) => edit(path, e.target.value)} aria-label={`Content of ${fileName(path)}`} />
          {draft && file && file.content !== draft.base && (
            <p className="notice">This file has changed since you started editing. Saving replaces the newer version.</p>
          )}
          {error && <p className="error">{error}</p>}
          <div className="task-actions">
            <button type="button" className="primary" disabled={busy || !draft || over} onClick={() => save(path, text)}>
              Save
            </button>
            {draft && file && (
              <button type="button" disabled={busy} onClick={() => dropDraft(path)}>
                Discard edits
              </button>
            )}
            <span className={over ? 'char-count over' : 'char-count'}>
              {text.length.toLocaleString()} / {limitFor(path).toLocaleString()} characters
            </span>
            {path !== CORE && (
              <button type="button" className="danger" disabled={busy} onClick={() => remove(path)}>
                Delete
              </button>
            )}
          </div>
        </section>
      )}

      <Summarize agentId={agentId} onDone={reload} />

      <h3 className="memory-heading">Changes</h3>
      {restoreError && <p className="error">{restoreError}</p>}
      <Changes
        agentId={agentId}
        events={events ?? []}
        more={more}
        busy={busy}
        onPage={(page) => {
          setEvents((old) => mergeEvents(old ?? [], page));
          setMore(page.length === MEMORY_EVENTS_PAGE);
        }}
        onRestore={restore}
      />
    </div>
  );
}

function Summarize({ agentId, onDone }: { agentId: string; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string>();

  const run = async () => {
    const question =
      'Summarize the conversation now? This costs one model call over the whole conversation, and changes what the model sees from then on. You keep seeing every message.';
    if (!confirm(question)) return;
    setBusy(true);
    setDone(false);
    setError(undefined);
    try {
      await api.compact(agentId);
      setDone(true);
    } catch (err) {
      setError((err as Error).message);
    }
    // The memory flush may have saved something, even if the summary failed.
    await onDone();
    setBusy(false);
  };

  return (
    <section className="task memory-summarize">
      <button type="button" disabled={busy} onClick={run}>
        {busy ? 'Summarizing…' : 'Summarize now'}
      </button>
      {done && (
        <p>
          Summarized. <a href={`#/a/${agentId}`}>The chat</a> shows where.
        </p>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

type ChangesProps = {
  agentId: string;
  events: MemoryEvent[];
  more: boolean;
  busy: boolean;
  onPage: (page: MemoryEvent[]) => void;
  onRestore: (event: MemoryEvent, content: string) => void;
};

function Changes({ agentId, events, more, busy, onPage, onRestore }: ChangesProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const loadMore = async () => {
    setLoading(true);
    setError(undefined);
    try {
      onPage(await api.memoryEvents(agentId, events.length));
    } catch (err) {
      setError((err as Error).message);
    }
    setLoading(false);
  };

  return (
    <>
      {events.length === 0 && <p className="empty">No changes yet.</p>}
      {events.map((event) => (
        <Change key={event.id} event={event} busy={busy} onRestore={onRestore} />
      ))}
      {error && <p className="error">{error}</p>}
      {more && (
        <button type="button" onClick={loadMore} disabled={loading}>
          Show older changes
        </button>
      )}
    </>
  );
}

function Change({ event, busy, onRestore }: { event: MemoryEvent } & Pick<ChangesProps, 'busy' | 'onRestore'>) {
  const { before, after } = event;
  return (
    <details className="task change">
      <summary>
        {dateTime(event.createdAt)} · {SOURCE_LABELS[event.source]} {ACTION_LABELS[event.action]}{' '}
        <strong>{fileName(event.path)}</strong>
        {event.afterWeb && <span className="badge badge-locked"> written after web content</span>}
      </summary>
      <div>
        <h4>Before</h4>
        {before ? <pre>{before}</pre> : <p className="empty">{before === null ? 'No file' : 'Empty'}</p>}
        <h4>After</h4>
        {after ? <pre>{after}</pre> : <p className="empty">{after === null ? 'No file' : 'Empty'}</p>}
        {before !== null && (
          <button type="button" disabled={busy} onClick={() => onRestore(event, before)}>
            Restore this version
          </button>
        )}
      </div>
    </details>
  );
}

/** Newest first, without the duplicates that paging by offset gives when new changes arrive. */
function mergeEvents(old: MemoryEvent[], page: MemoryEvent[]): MemoryEvent[] {
  const byId = new Map([...old, ...page].map((e) => [e.id, e]));
  return [...byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
