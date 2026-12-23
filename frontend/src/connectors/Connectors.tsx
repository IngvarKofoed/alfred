import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Agent, type Connection, type ConnectorInfo } from '../api';
import { useRefresh } from '../refresh';
import { connectorSettings } from './index';

type Props = { agent: Agent; connectors?: ConnectorInfo[]; error?: string };

/** The agent's Connectors section: every connector Alfred has, connected or not. */
export function Connectors({ agent, connectors, error }: Props) {
  const [connections, setConnections] = useState<Connection[]>();
  const [loadError, setLoadError] = useState<string>();
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++request.current;
    try {
      const list = await api.connections(agent.id);
      if (seq !== request.current) return;
      setConnections(list);
      setLoadError(undefined);
    } catch (err) {
      if (seq === request.current) setLoadError((err as Error).message);
    }
  }, [agent.id]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useRefresh(refresh);

  const failure = error ?? loadError;

  return (
    <section className="connectors" aria-labelledby="connectors-heading">
      <h2 id="connectors-heading">Connectors</h2>
      {failure && <p className="error">{failure}</p>}
      {(!connectors || !connections) && !failure && <p className="empty">Loading…</p>}
      {/* Not before the connections are known, or a connected account would look unconnected. */}
      {connections &&
        connectors?.map((c) => {
          const Settings = connectorSettings[c.kind];
          return (
            <section className="connector" key={c.kind}>
              <div>
                <h3>{c.name}</h3>
                <small>{c.description}</small>
              </div>
              {Settings ? (
                <Settings agent={agent} connection={connections.find((x) => x.kind === c.kind)} refresh={refresh} />
              ) : (
                <p className="empty">No settings available for this connector.</p>
              )}
            </section>
          );
        })}
    </section>
  );
}
