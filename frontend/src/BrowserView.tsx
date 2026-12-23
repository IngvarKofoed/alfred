import RFB from '@novnc/novnc';
import { useEffect, useRef, useState } from 'react';
import { api, browserVncUrl, type Agent, type BrowserState } from './api';
import { BROWSER_STATUS_NAMES } from './Browser';
import { MobileKeyboard } from './MobileKeyboard';
import { useBrowserState } from './browserState';

const POLL_MS = 2000;
/** While you have control, input is reported at most this often. */
const ACTIVITY_MS = 30_000;
/** How long before control returns by itself the countdown shows. */
const WARNING_MS = 60_000;
/** The VNC close code for a changed lease. */
const LEASE_CHANGED = 4000;
/** The browser isn't ready yet (starting or restarting Chromium): try again shortly. */
const NOT_READY = 4001;
const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

const HOLDERS: Record<BrowserState['lease']['holder'], string> = {
  agent: 'Agent is browsing',
  none: 'Idle',
  user: 'You have control',
};

/** The live picture of the agent's browser, with Take Control and Return Control. */
export default function BrowserView({ agent, onLeaseChanged }: { agent: Agent; onLeaseChanged?: () => void }) {
  const { state, loadError, refresh, post } = useBrowserState(agent.id);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const lastActivity = useRef(0);
  const client = useRef<RFB | null>(null);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  // Touch screens only: elsewhere a real keyboard types straight into the picture.
  const [touch] = useState(() => window.matchMedia('(pointer: coarse)').matches);

  useEffect(() => {
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const holder = state?.lease.holder;
  const inControl = holder === 'user';

  const lease = async (take: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      await post(api.browserLease(agent.id, { take }));
      lastActivity.current = 0;
      // Returning control closes the takeover request, which the app icon badge counts.
      if (!take) onLeaseChanged?.();
    } catch (err) {
      setError((err as Error).message);
      await refresh();
    }
    setBusy(false);
  };

  const onInput = () => {
    if (!inControl || Date.now() - lastActivity.current < ACTIVITY_MS) return;
    lastActivity.current = Date.now();
    // A failure means control is gone or the backend is unreachable, which the poll shows.
    post(api.browserLease(agent.id, { activity: true })).catch(() => void refresh());
  };

  if (!state) {
    return <div className={loadError ? 'center error' : 'center'}>{loadError ?? 'Loading…'}</div>;
  }
  if (!state.available || !state.enabled || state.status !== 'running') {
    return (
      <div className="center">
        <div>
          <p className={state.status === 'error' ? 'error' : undefined}>
            {!state.available
              ? (state.reason ?? "The browser isn't available.")
              : !state.enabled
                ? 'The browser is off.'
                : `Browser: ${BROWSER_STATUS_NAMES[state.status]}${state.error ? `: ${state.error}` : ''}`}
          </p>
          <a href={`#/a/${agent.id}/settings`}>Open settings</a>
        </div>
      </div>
    );
  }

  return (
    <div className="browser-view">
      <div className="browser-bar">
        <span role="status">{HOLDERS[state.lease.holder]}</span>
        <button
          type="button"
          className={inControl ? undefined : 'primary'}
          disabled={busy}
          onClick={() => void lease(!inControl)}
        >
          {inControl ? 'Return Control' : busy ? 'Taking control…' : 'Take Control'}
        </button>
      </div>
      {state.takeoverRequested && !inControl && <p className="notice">The agent asked you to take over.</p>}
      {inControl && state.lease.expiresAt && <Countdown until={state.lease.expiresAt} />}
      {loadError && <p className="error">{loadError}</p>}
      {error && <p className="error">{error}</p>}
      {inControl && touch && (
        <MobileKeyboard
          send={(keysym) => {
            if (!client.current) return false;
            client.current.sendKey(keysym, null);
            onInput();
            return true;
          }}
          onOpenChange={setKeyboardOpen}
        />
      )}
      <Screen
        agentId={agent.id}
        viewOnly={!inControl}
        keepFocus={inControl && keyboardOpen}
        clientRef={client}
        onInput={onInput}
        onLeaseChange={() => void refresh()}
      />
    </div>
  );
}

/** Warns in the last minute before control returns to the agent. */
function Countdown({ until }: { until: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const left = Date.parse(until) - now;
  if (left > WARNING_MS) return null;
  const seconds = Math.max(0, Math.ceil(left / 1000));
  return (
    <p className="notice" role="alert">
      Control returns to the agent in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </p>
  );
}

type ScreenProps = {
  agentId: string;
  viewOnly: boolean;
  /**
   * The on-screen keyboard is open: taps on the picture mustn't take the focus from its field
   * (noVNC focuses its canvas on every touch, which would close the phone's keyboard).
   */
  keepFocus: boolean;
  /** Set to the noVNC client while it is connected, for the on-screen keyboard. */
  clientRef: React.MutableRefObject<RFB | null>;
  onInput: () => void;
  onLeaseChange: () => void;
};

/** The noVNC picture. Reconnects by itself when the lease changes. */
function Screen({ agentId, viewOnly, keepFocus, clientRef, onInput, onLeaseChange }: ScreenProps) {
  const target = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB>(null);
  const [attempt, setAttempt] = useState(0);
  const [disconnected, setDisconnected] = useState(false);
  const latest = useRef({ viewOnly, keepFocus, onInput, onLeaseChange });
  latest.current = { viewOnly, keepFocus, onInput, onLeaseChange };

  useEffect(() => {
    let disposed = false;
    let closed = false;
    // Our own socket: noVNC doesn't pass on the close code.
    const socket = new WebSocket(browserVncUrl(agentId));
    socket.addEventListener('close', (e) => {
      closed = true;
      if (disposed) return;
      if (e.code === LEASE_CHANGED) {
        setAttempt((n) => n + 1);
        latest.current.onLeaseChange();
      } else if (e.code === NOT_READY) {
        setTimeout(() => !disposed && setAttempt((n) => n + 1), 2000);
      } else {
        setDisconnected(true);
      }
    });
    const client = new RFB(target.current!, socket);
    client.scaleViewport = true;
    client.resizeSession = false;
    client.viewOnly = latest.current.viewOnly;
    client.focusOnClick = !latest.current.keepFocus;
    client.background = 'transparent';
    rfb.current = client;
    client.addEventListener('connect', () => {
      if (!disposed) clientRef.current = client;
    });
    client.addEventListener('disconnect', () => {
      if (clientRef.current === client) clientRef.current = null;
    });
    setDisconnected(false);
    return () => {
      disposed = true;
      rfb.current = null;
      if (clientRef.current === client) clientRef.current = null;
      // A closed socket has already made noVNC tear itself down.
      if (!closed) client.disconnect();
    };
  }, [agentId, attempt]);

  useEffect(() => {
    if (rfb.current) rfb.current.viewOnly = viewOnly;
  }, [viewOnly]);

  useEffect(() => {
    if (rfb.current) rfb.current.focusOnClick = !keepFocus;
  }, [keepFocus]);

  // Capture phase: noVNC stops these events at its canvas.
  useEffect(() => {
    const element = target.current!;
    const listener = () => latest.current.onInput();
    for (const type of INPUT_EVENTS) element.addEventListener(type, listener, { capture: true, passive: true });
    return () => {
      for (const type of INPUT_EVENTS) element.removeEventListener(type, listener, { capture: true });
    };
  }, []);

  return (
    <div className="browser-screen">
      <div className="browser-canvas" ref={target} />
      {disconnected && (
        <div className="browser-disconnected">
          <p>Disconnected</p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Reconnect
          </button>
        </div>
      )}
    </div>
  );
}
