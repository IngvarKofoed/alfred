import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { AgentSettings } from './AgentSettings';
import { Approvals } from './Approvals';
import { api, modelName, type Agent, type ChatMessage, type Compaction, type ProviderOption } from './api';
import { useBrowserState } from './browserState';
import { Chat } from './Chat';
import { EnableNotifications } from './EnableNotifications';
import { Memory } from './Memory';
import { levelLabel } from './ModelPicker';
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
          <h1>
            Alfred <small className="version">{__APP_VERSION__}</small>
          </h1>
          <button className="primary" onClick={() => go('#/new')}>
            New agent
          </button>
        </header>
        <nav>
          <a href="#/approvals" className={route.view === 'approvals' ? 'active approvals-link' : 'approvals-link'}>
            Approvals
            {pendingApprovals > 0 && (
              <span className="count pending-count" aria-label={`${pendingApprovals} pending`}>
                {pendingApprovals}
              </span>
            )}
          </a>
          <a href="#/usage" className={route.view === 'usage' ? 'active usage-link' : 'usage-link'}>
            Usage
          </a>
          {agents.length === 0 && <p className="empty">No agents yet.</p>}
          {agents.map((a) => (
            <a key={a.id} href={`#/a/${a.id}`} className={current?.id === a.id ? 'active' : undefined}>
              <strong>{a.name}</strong>
              {a.unread && a.id !== openChat && (
                <span className="unread" role="img" aria-label="Unread messages" />
              )}
              <small>{modelName(providers, a.provider, a.model)}</small>
            </a>
          ))}
        </nav>
        <EnableNotifications />
      </aside>

      <main>
        {route.view === 'home' && <div className="center empty">Choose an agent or create a new one.</div>}

        {route.view === 'approvals' && (
          <>
            <div className="main-header">
              <a href="#/" className="back" aria-label="Back to agents">
                ‹
              </a>
              <h2>Approvals</h2>
            </div>
            <Approvals onRefresh={reloadAgents} />
          </>
        )}

        {route.view === 'usage' && (
          <>
            <div className="main-header">
              <a href="#/" className="back" aria-label="Back to agents">
                ‹
              </a>
              <h2>Usage</h2>
            </div>
            <Usage providers={providers} />
          </>
        )}

        {route.view === 'new' && (
          <>
            <div className="main-header">
              <a href="#/" className="back" aria-label="Back to agents">
                ‹
              </a>
              <h2>New agent</h2>
            </div>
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

        {current && (
          <>
            <div className="main-header">
              <a href="#/" className="back" aria-label="Back to agents">
                ‹
              </a>
              <h2>
                {current.name}
                {route.view === 'chat' && <ModelLabel agent={current} providers={providers} />}
              </h2>
              {route.view !== 'chat' && <a href={`#/a/${current.id}`}>Chat</a>}
              <a href={`#/a/${current.id}/tasks`} aria-current={route.view === 'tasks' ? 'page' : undefined}>
                Tasks{activeTasks ? <span className="count">{activeTasks}</span> : null}
              </a>
              <a href={`#/a/${current.id}/memory`} aria-current={route.view === 'memory' ? 'page' : undefined}>
                Memory
              </a>
              <BrowserLink key={current.id} agentId={current.id} view={route.view} />
              <a href={`#/a/${current.id}/settings`} aria-current={route.view === 'settings' ? 'page' : undefined}>
                Settings
              </a>
            </div>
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

/** The header link to the Browser view, shown while the browser is on. */
function BrowserLink({ agentId, view }: { agentId: string; view: Route['view'] }) {
  const { state, refresh } = useBrowserState(agentId);
  // It may have been turned on or off in Settings since.
  useEffect(() => {
    void refresh();
  }, [view, refresh]);
  if (!state?.enabled && view !== 'browser') return null;
  return (
    <a href={`#/a/${agentId}/browser`} aria-current={view === 'browser' ? 'page' : undefined}>
      Browser
    </a>
  );
}

/** The active model and level, read-only; they're changed in Settings. */
function ModelLabel({ agent, providers }: { agent: Agent; providers: ProviderOption[] }) {
  const levels =
    providers.find((p) => p.id === agent.provider)?.models.find((m) => m.id === agent.model)?.levels ?? [];
  // The stored level falls back to default when the model doesn't offer it, as answers do.
  const level = levelLabel(levels.includes(agent.level) ? agent.level : 'default');
  const name = modelName(providers, agent.provider, agent.model);
  const text = [name, level].filter(Boolean).join(' · ');
  const description = `Model: ${[name, level].filter(Boolean).join(', ')}. Change in Settings`;
  return (
    <a className="model-label" href={`#/a/${agent.id}/settings`} title={description} aria-label={description}>
      {text}
    </a>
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
