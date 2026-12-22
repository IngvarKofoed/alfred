import { useCallback, useEffect, useState } from 'react';
import { AgentSettings } from './AgentSettings';
import { api, modelName, type Agent, type ChatMessage, type ProviderOption } from './api';
import { Chat } from './Chat';

type Route = { view: 'home' } | { view: 'new' } | { view: 'chat' | 'settings'; id: string };

function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/');
  if (parts[0] === 'new') return { view: 'new' };
  if (parts[0] === 'a' && parts[1]) return { view: parts[2] === 'settings' ? 'settings' : 'chat', id: parts[1] };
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
    setAgents((list = []) => (list.some((a) => a.id === agent.id) ? list.map((a) => (a.id === agent.id ? agent : a)) : [...list, agent]));
  }, []);

  if (loadError) return <div className="center error">Could not reach the backend: {loadError}</div>;
  if (!agents) return <div className="center">Loading…</div>;

  const current = 'id' in route ? agents.find((a) => a.id === route.id) : undefined;
  const showMain = route.view !== 'home';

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
          {agents.length === 0 && <p className="empty">No agents yet.</p>}
          {agents.map((a) => (
            <a key={a.id} href={`#/a/${a.id}`} className={current?.id === a.id ? 'active' : undefined}>
              <strong>{a.name}</strong>
              <small>{modelName(providers, a.provider, a.model)}</small>
            </a>
          ))}
        </nav>
      </aside>

      <main>
        {route.view === 'home' && <div className="center empty">Choose an agent or create a new one.</div>}

        {route.view === 'new' && (
          <AgentSettings
            providers={providers}
            onSaved={(a) => {
              upsert(a);
              go(`#/a/${a.id}`);
            }}
            onDeleted={() => go('#/')}
            onCancel={() => history.back()}
          />
        )}

        {'id' in route && !current && <div className="center error">Agent not found.</div>}

        {current && (
          <>
            <div className="main-header">
              <a href="#/" className="back" aria-label="Back to agents">
                ‹
              </a>
              <h2>{current.name}</h2>
              {route.view === 'chat' ? (
                <a href={`#/a/${current.id}/settings`}>Settings</a>
              ) : (
                <a href={`#/a/${current.id}`}>Chat</a>
              )}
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
            ) : (
              <ChatLoader key={current.id} agent={current} providers={providers} onAgentChange={upsert} />
            )}
          </>
        )}
      </main>
    </div>
  );
}

/** Loads the stored conversation before mounting Chat, since useChat takes its initial messages once. */
function ChatLoader(props: { agent: Agent; providers: ProviderOption[]; onAgentChange: (a: Agent) => void }) {
  const [messages, setMessages] = useState<ChatMessage[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    api.messages(props.agent.id).then(setMessages, (err: Error) => setError(err.message));
  }, [props.agent.id]);

  if (error) return <div className="center error">{error}</div>;
  if (!messages) return <div className="center">Loading…</div>;
  return <Chat {...props} initialMessages={messages} />;
}
