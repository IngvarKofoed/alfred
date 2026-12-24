import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { agentViews, type AgentView, type AgentViewItem } from './agentViews';
import { api, modelName, type Agent, type ProviderOption } from './api';
import { useBrowserState } from './browserState';
import {
  BackIcon,
  BrowserIcon,
  ChatIcon,
  ChevronDownIcon,
  ChevronIcon,
  MemoryIcon,
  ApprovalsIcon,
  SettingsIcon,
  TasksIcon,
} from './icons';
import { levelLabel } from './ModelPicker';
import { Monogram } from './Monogram';
import { useRefresh } from './refresh';

/** The phone layout; the same breakpoint as @media (max-width: 720px) in styles.css. */
const NARROW = '(max-width: 720px)';

const ICONS: Record<AgentView, ComponentType<{ className?: string }>> = {
  chat: ChatIcon,
  tasks: TasksIcon,
  memory: MemoryIcon,
  browser: BrowserIcon,
  screening: ApprovalsIcon,
  settings: SettingsIcon,
};

function Count({ n, label, hot }: { n?: number; label?: string; hot?: boolean }) {
  return n ? (
    <span className={hot ? 'count hot' : 'count'} aria-label={label ?? `${n} active`}>
      {n}
    </span>
  ) : null;
}

/**
 * An agent's header: back (phone), monogram and name (to Chat), the model line (to Settings), and
 * its views as tabs on desktop or a view menu on the phone.
 */
export function AgentHeader({
  agent,
  providers,
  view,
  activeTasks,
}: {
  agent: Agent;
  providers: ProviderOption[];
  view: AgentView;
  activeTasks?: number;
}) {
  const { state, refresh } = useBrowserState(agent.id);
  // The browser may have been turned on or off elsewhere since; the Settings toggle updates the
  // shared state itself.
  useEffect(() => {
    void refresh();
  }, [view, refresh]);
  // Flags waiting for a decision, for the Screening tab's badge.
  const [pendingFlags, setPendingFlags] = useState(0);
  const watching = agent.screening || view === 'screening';
  const loadFlags = useCallback(() => {
    if (!watching) return setPendingFlags(0);
    api.screenings(agent.id, 'today', 'flagged').then(
      (r) => setPendingFlags(r.pendingFlags),
      () => undefined,
    );
  }, [agent.id, watching]);
  useEffect(loadFlags, [loadFlags, view]);
  useRefresh(loadFlags);
  const views = agentViews(agent, activeTasks, !!state?.enabled, view, { on: agent.screening, pendingFlags });
  const current = views.find((v) => v.current);
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <header className="main-header with-tabs">
      <div className="hdr-row">
        <a href="#/" className="back" aria-label="Back to agents">
          <BackIcon />
        </a>
        <div className="who">
          <a href={`#/a/${agent.id}`} tabIndex={-1} aria-hidden="true">
            <Monogram agent={agent} />
          </a>
          <div className="who-text">
            <h2>
              <a className="who-name" href={`#/a/${agent.id}`} title={`Chat with ${agent.name}`}>
                {agent.name}
              </a>
            </h2>
            <ModelLabel agent={agent} providers={providers} />
          </div>
        </div>
        {current && (
          <button
            type="button"
            className="viewbtn"
            aria-haspopup="dialog"
            aria-expanded={menuOpen}
            aria-label={`View: ${current.label}${current.count ? `, ${current.countLabel ?? `${current.count} active`}` : ''}. Choose another view`}
            onClick={() => setMenuOpen(true)}
          >
            {current.label}
            <Count n={current.count} label={current.countLabel} hot={current.view === 'screening'} />
            <ChevronDownIcon />
          </button>
        )}
      </div>
      <nav className="tabs" aria-label={agent.name}>
        {views.map((v) => (
          <a key={v.view} href={v.href} aria-current={v.current ? 'page' : undefined}>
            {v.label}
            <Count n={v.count} label={v.countLabel} hot={v.view === 'screening'} />
          </a>
        ))}
      </nav>
      {menuOpen && <ViewMenu agent={agent} views={views} onClose={() => setMenuOpen(false)} />}
    </header>
  );
}

/**
 * The phone's view menu: a bottom sheet in a modal <dialog> (Escape, focus trap and backdrop come
 * with showModal). It closes on a backdrop tap, any item tap, any hashchange, and when the phone
 * layout ends, since its button is hidden on desktop.
 */
function ViewMenu({ agent, views, onClose }: { agent: Agent; views: AgentViewItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  // The latest onClose, so the effect below runs once per opening.
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const narrow = matchMedia(NARROW);
    const onHash = () => close.current();
    const onMedia = () => {
      if (!narrow.matches) close.current();
    };
    addEventListener('hashchange', onHash);
    narrow.addEventListener('change', onMedia);
    return () => {
      removeEventListener('hashchange', onHash);
      narrow.removeEventListener('change', onMedia);
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="view-sheet"
      aria-label={`${agent.name}: go to`}
      // Escape closes the dialog natively; keep React's state in step.
      onClose={onClose}
      onClick={(e) => {
        // The sheet's content fills the dialog box, so a click on the dialog itself is the backdrop.
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="sheet-body">
        <div className="grab" aria-hidden="true" />
        <div className="sheet-who">
          <Monogram agent={agent} size="sm" />
          <span className="who-name">{agent.name}</span>
        </div>
        <nav aria-label={agent.name}>
          {views.map((v) => {
            const Icon = ICONS[v.view];
            return (
              <a key={v.view} href={v.href} aria-current={v.current ? 'page' : undefined} onClick={onClose}>
                <Icon />
                {v.label}
                <Count n={v.count} label={v.countLabel} hot={v.view === 'screening'} />
              </a>
            );
          })}
        </nav>
      </div>
    </dialog>
  );
}

/** The active model and level, read-only; they're changed in Settings. */
export function ModelLabel({ agent, providers }: { agent: Agent; providers: ProviderOption[] }) {
  const levels =
    providers.find((p) => p.id === agent.provider)?.models.find((m) => m.id === agent.model)?.levels ?? [];
  // The stored level falls back to default when the model doesn't offer it, as answers do.
  const level = levelLabel(levels.includes(agent.level) ? agent.level : 'default');
  const name = modelName(providers, agent.provider, agent.model);
  const text = [name, level].filter(Boolean).join(' · ');
  const description = `Model: ${[name, level].filter(Boolean).join(', ')}. Change in Settings`;
  return (
    <a className="model-label" href={`#/a/${agent.id}/settings`} title={description} aria-label={description}>
      <span>{text}</span>
      <ChevronIcon />
    </a>
  );
}
