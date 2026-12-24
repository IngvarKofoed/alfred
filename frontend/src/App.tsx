import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { AgentSettings } from './AgentSettings';
import { Approvals } from './Approvals';
import { AgentHeader } from './AgentHeader';
import { api, modelName, type Agent, type ChatMessage, type Compaction, type ProviderOption } from './api';
import { Chat } from './Chat';
import { EnableNotifications } from './EnableNotifications';
import { ApprovalsIcon, BackIcon, ChevronIcon, UsageIcon } from './icons';
import { Memory } from './Memory';
import { Monogram } from './Monogram';
import { useRefresh } from './refresh';
import { Tasks } from './Tasks';
import { Usage } from './Usage';
import { useTasks } from './tasks';
import { markSeen, setBadge } from './unread';

// Loaded on demand: noVNC is large and runs a codec probe (a top-level await) as it loads.
const BrowserView = lazy(() => import('./BrowserView'));

type Route = { view: 'home' } | { view: 'new' } | { view: 'approvals' } | { view: 'usage' } | { view: 'chat' | 'settings' | 'tasks' | 'memory' | 'browser'; id: string };

function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/');
  if (parts[0] === 'new') return { view: 'new' };
  if (parts[0] === 'approvals') return { view: 'approvals' };
  if (parts[0] === 'usage') return { view: 'usage' };
  // `agents/<id>` is the form in push links about a broken connection.
  if ((parts[0] === 'a' || parts[0] === 'agents') && parts[1]) {
    const sub = parts[2];
    const view = sub === 'settings' || sub === 'tasks' || sub === 'memory' || sub === 'browser' ? sub : 'chat';
    return { view, id: parts[1] };
  }
  return { view: 'home' };
}

function useRoute(): [Route, (hash: string) => void] {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const onHash = () => setRoute(parseRoute(location.hash));
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  return [route, (hash) => (location.hash = hash)];
}

/** Whether the page is showing: a chat in a hidden tab or backgrounded app isn't being read. */
function useVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

export function App() {
  const [route, go] = useRoute();
  const [agents, setAgents] = useState<Agent[]>();
  const [providers, setProviders] = useState<ProviderOption[]>([]);
  const [loadError, setLoadError] = useState<string>();

  useEffect(() => {
    Promise.all([api.agents(), api.models()])
      .then(([a, p]) => {
        setAgents(a);
        setProviders(p);
      })
      .catch((err: Error) => setLoadError(err.message));
  }, []);

  const upsert = useCallback((agent: Agent) => {
    // Saving returns the agent without lastMessageAt, so keep the fields we already have.
    setAgents((list = []) =>
      list.some((a) => a.id === agent.id) ? list.map((a) => (a.id === agent.id ? { ...a, ...agent } : a)) : [...list, agent],
    );
  }, []);

  const current = 'id' in route ? agents?.find((a) => a.id === route.id) : undefined;
  const tasks = useTasks(current?.id, route.view);

  // For the unread dots.
  const reloadAgents = useCallback(() => {
    api.agents().then(setAgents, () => undefined);
  }, []);
  useRefresh(reloadAgents);

  const { reload: reloadTasks } = tasks;
  const onAnswered = useCallback(() => {
    reloadAgents();
    void reloadTasks();
  }, [reloadAgents, reloadTasks]);

  // Seen on the server, by its clock: on open, when the chat is left (to cover what arrived while
  // it was open) and when a message arrives in it. Only while the page is visible.
  const visible = useVisible();
  const openChat = visible && route.view === 'chat' ? current?.id : undefined;
  const openLastMessageAt = openChat ? current?.lastMessageAt : undefined;
  useEffect(() => {
    if (!openChat) return;
    const mark = () => markSeen(openChat).then(reloadAgents, () => undefined);
    void mark();
    return () => void mark();
  }, [openChat, openLastMessageAt, reloadAgents]);

  // The home-screen icon number: unread agents, pending approvals and takeover requests.
  useEffect(() => {
    if (!agents) return;
    setBadge(
      agents.filter((a) => a.unread && a.id !== openChat).length +
        agents.reduce((sum, a) => sum + (a.pendingApprovals ?? 0), 0) +
        agents.filter((a) => a.takeoverRequested).length,
    );
  }, [agents, openChat]);

  if (loadError) return <div className="center error">Could not reach the backend: {loadError}</div>;
  if (!agents) return <div className="center">Loading…</div>;

  const activeTasks = tasks.list?.tasks.filter((t) => t.status === 'active').length;
  const showMain = route.view !== 'home';
  const pendingApprovals = agents.reduce((sum, a) => sum + (a.pendingApprovals ?? 0), 0);

  return (
    <div className={showMain ? 'layout show-main' : 'layout'}>
      <aside className="sidebar">
        <header>
          <div className="brand">
            <img src="/icon.svg" alt="" width={34} height={34} />
            <h1>
              Alfred <small className="version">{__APP_VERSION__}</small>
            </h1>
          </div>
          <button className="primary" onClick={() => go('#/new')}>
            New agent
          </button>
        </header>
        <nav>
          <a href="#/approvals" className="row" aria-current={route.view === 'approvals' ? 'page' : undefined}>
            <span className="glyph">
              <ApprovalsIcon />
            </span>
            <span className="row-text">
              <strong>Approvals</strong>
            </span>
            {pendingApprovals > 0 && (
              <span className="count hot" aria-label={`${pendingApprovals} pending`}>
                {pendingApprovals}
              </span>
            )}
            <ChevronIcon className="chev" />
          </a>
          <a href="#/usage" className="row" aria-current={route.view === 'usage' ? 'page' : undefined}>
            <span className="glyph">
              <UsageIcon />
            </span>
            <span className="row-text">
              <strong>Usage</strong>
            </span>
            <ChevronIcon className="chev" />
          </a>
          <div className="list-section">Agents</div>
          {agents.length === 0 && <p className="empty">No agents yet.</p>}
          {agents.map((a) => (
            <a key={a.id} href={`#/a/${a.id}`} className="row" aria-current={current?.id === a.id ? 'page' : undefined}>
              <Monogram agent={a} size="sm" />
              <span className="row-text">
                <strong>{a.name}</strong>
                <small>{modelName(providers, a.provider, a.model)}</small>
              </span>
              {a.unread && a.id !== openChat && <span className="unread" role="img" aria-label="Unread messages" />}
              <ChevronIcon className="chev" />
            </a>
          ))}
        </nav>
        <EnableNotifications />
      </aside>

      <main>
        {route.view === 'home' && <div className="center empty">Choose an agent or create a new one.</div>}

        {route.view === 'approvals' && (
          <>
            <PlainHeader title="Approvals" />
            <Approvals onRefresh={reloadAgents} />
          </>
        )}

        {route.view === 'usage' && (
          <>
            <PlainHeader title="Usage" />
            <Usage providers={providers} />
          </>
        )}

        {route.view === 'new' && (
          <>
            <PlainHeader title="New agent" />
            <AgentSettings
              providers={providers}
              onSaved={(a) => {
                upsert(a);
                go(`#/a/${a.id}`);
              }}
              onDeleted={() => go('#/')}
              onCancel={() => history.back()}
            />
          </>
        )}

        {'id' in route && !current && <div className="center error">Agent not found.</div>}

        {current && 'id' in route && (
          <>
            <AgentHeader
              key={current.id}
              agent={current}
              providers={providers}
              view={route.view}
              activeTasks={activeTasks}
            />
            {route.view === 'settings' ? (
              <AgentSettings
                key={current.id}
                agent={current}
                providers={providers}
                onSaved={(a) => {
                  upsert(a);
                  go(`#/a/${a.id}`);
                }}
                onDeleted={(id) => {
                  setAgents((list = []) => list.filter((a) => a.id !== id));
                  go('#/');
                }}
                onCancel={() => go(`#/a/${current.id}`)}
              />
            ) : route.view === 'tasks' ? (
              <Tasks
                key={current.id}
                list={tasks.list}
                error={tasks.error}
                model={providers.find((p) => p.id === current.provider)?.models.find((m) => m.id === current.model)}
                reload={tasks.reload}
              />
            ) : route.view === 'memory' ? (
              <Memory key={current.id} agentId={current.id} />
            ) : route.view === 'browser' ? (
              <Suspense key={current.id} fallback={<div className="center">Loading…</div>}>
                <BrowserView agent={current} onLeaseChanged={reloadAgents} />
              </Suspense>
            ) : (
              <ChatLoader
                key={current.id}
                agent={current}
                providers={providers}
                onAnswered={onAnswered}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}

/** The header of a pane that isn't an agent's: back on the phone, then the title. */
function PlainHeader({ title }: { title: string }) {
  return (
    <header className="main-header">
      <div className="hdr-row">
        <a href="#/" className="back" aria-label="Back to agents">
          <BackIcon />
        </a>
        <h2 className="page-title">{title}</h2>
      </div>
    </header>
  );
}

/** Loads the stored conversation before mounting Chat, since useChat takes its initial messages once. */
function ChatLoader(props: {
  agent: Agent;
  providers: ProviderOption[];
  onAnswered: () => void;
}) {
  const [loaded, setLoaded] = useState<{ messages: ChatMessage[]; compactions: Compaction[] }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    // The chat works without the dividers; the next reload tries for them again.
    const compactions = api.compactions(props.agent.id).catch(() => []);
    Promise.all([api.messages(props.agent.id), compactions]).then(
      ([messages, compactions]) => setLoaded({ messages, compactions }),
      (err: Error) => setError(err.message),
    );
  }, [props.agent.id]);

  if (error) return <div className="center error">{error}</div>;
  if (!loaded) return <div className="center">Loading…</div>;
  return <Chat {...props} initialMessages={loaded.messages} initialCompactions={loaded.compactions} />;
}
