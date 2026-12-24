import RFB from '@novnc/novnc';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, browserVncUrl, type Agent, type BrowserState } from './api';
import { BROWSER_STATUS_NAMES } from './Browser';
import { KEYS, MobileKeyboard } from './MobileKeyboard';
import { leaseEndedNotice, useBrowserState } from './browserState';
import { useVisible } from './useVisible';
import {
  FIT_VIEW,
  ZOOM_STEP,
  clampView,
  createGestures,
  maxZoom,
  panBy,
  pictureLayout,
  resizeView,
  zoomAbout,
  type Size,
  type TouchInput,
  type View,
} from './pictureGestures';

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
const TOUCH_EVENTS = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;

/** The picture's container and the agent's screen, once both are known: what zoom is worked out from. */
type Geometry = { box: Size; fb: Size };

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
  // Touch screens only: the picture's zoom and pan, local to this view (starts at Fit every time).
  const [view, setView] = useState<View>(FIT_VIEW);
  const [geometry, setGeometry] = useState<Geometry>();
  // A hidden page (another app or tab, a locked phone) closes its picture: that counts as leaving.
  const visible = useVisible();

  useEffect(() => {
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const holder = state?.lease.holder;
  const inControl = holder === 'user';
  const ended = inControl ? undefined : leaseEndedNotice(state?.lease.ended ?? null);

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

  const send = (keysym: number) => {
    if (!client.current) return false;
    client.current.sendKey(keysym, null);
    onInput();
    return true;
  };

  // Keeps the focus, and so an open phone keyboard, in the keyboard's field.
  const keepFocus = (e: React.PointerEvent) => e.preventDefault();

  // The buttons zoom about the centre of the view.
  const zoomBy = (ratio: number) => {
    if (!geometry) return;
    const { box, fb } = geometry;
    setView((v) => zoomAbout(v, ratio, box.w / 2, box.h / 2, box, fb));
  };
  const atMax = !geometry || view.zoom >= maxZoom(geometry.box, geometry.fb) - 1e-9;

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
        {touch && (
          <div className="browser-tools">
            {inControl && (
              <>
                <button type="button" onPointerDown={keepFocus} onClick={() => send(KEYS.Page_Up)}>
                  PgUp
                </button>
                <button type="button" onPointerDown={keepFocus} onClick={() => send(KEYS.Page_Down)}>
                  PgDn
                </button>
              </>
            )}
            <div className="browser-zoom" role="group" aria-label="Zoom">
              <button
                type="button"
                aria-label="Zoom out"
                disabled={!geometry || view.zoom <= 1}
                onClick={() => zoomBy(1 / ZOOM_STEP)}
              >
                −
              </button>
              <button type="button" aria-label="Zoom in" disabled={atMax} onClick={() => zoomBy(ZOOM_STEP)}>
                +
              </button>
              {view.zoom > 1 && (
                <button type="button" aria-label="Fit to screen" onClick={() => setView(FIT_VIEW)}>
                  Fit
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      {ended && <p className="notice">{ended}</p>}
      {state.takeoverRequested && !inControl && <p className="notice">The agent asked you to take over.</p>}
      {inControl && state.lease.expiresAt && <Countdown until={state.lease.expiresAt} />}
      {loadError && <p className="error">{loadError}</p>}
      {error && <p className="error">{error}</p>}
      {inControl && touch && (
        <MobileKeyboard send={send} onOpenChange={setKeyboardOpen} />
      )}
      <Screen
        agentId={agent.id}
        visible={visible}
        viewOnly={!inControl}
        keepFocus={inControl && keyboardOpen}
        touch={touch}
        view={view}
        setView={setView}
        onGeometry={setGeometry}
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
  /**
   * The page is showing. While hidden there is no connection, so the backend counts the Browser
   * view as left (docs/specs/2026-12-24-leaving-the-browser-view-returns-control.md).
   */
  visible: boolean;
  viewOnly: boolean;
  /**
   * The on-screen keyboard is open: taps on the picture mustn't take the focus from its field
   * (noVNC focuses its canvas on every touch, which would close the phone's keyboard).
   */
  keepFocus: boolean;
  /** A touch screen: the web app owns touch on the picture (zoom, pan, taps as clicks). */
  touch: boolean;
  /** Zoom and pan of the picture; only used on a touch screen. */
  view: View;
  setView: React.Dispatch<React.SetStateAction<View>>;
  /** Told the container's and the agent screen's size whenever either changes (touch only). */
  onGeometry: (geometry: Geometry) => void;
  /** Set to the noVNC client while it is connected, for the on-screen keyboard. */
  clientRef: React.MutableRefObject<RFB | null>;
  onInput: () => void;
  onLeaseChange: () => void;
};

/** The noVNC picture. Reconnects by itself when the lease changes or the page shows again. */
function Screen({
  agentId,
  visible,
  viewOnly,
  keepFocus,
  touch,
  view,
  setView,
  onGeometry,
  clientRef,
  onInput,
  onLeaseChange,
}: ScreenProps) {
  const screen = useRef<HTMLDivElement>(null);
  const target = useRef<HTMLDivElement>(null);
  // Outlive the RFB, so zoom survives the reconnect a lease change causes.
  const geometry = useRef<{ box?: Size; fb?: Size }>({});
  const [layoutGeometry, setLayoutGeometry] = useState<Geometry>();
  const rfb = useRef<RFB>(null);
  const [attempt, setAttempt] = useState(0);
  const [disconnected, setDisconnected] = useState(false);
  const latest = useRef({ viewOnly, keepFocus, onInput, onLeaseChange, setView, onGeometry });
  latest.current = { viewOnly, keepFocus, onInput, onLeaseChange, setView, onGeometry };

  /** Records a new container or screen size: the view keeps its centre and is clamped again. */
  const updateGeometry = (next: { box?: Size; fb?: Size }) => {
    const before = geometry.current;
    const after = { ...before, ...next };
    geometry.current = after;
    if (!after.box || !after.fb) return;
    const { box, fb } = after;
    if (before.box && before.fb && next.box) {
      const old = before.box;
      latest.current.setView((v) => resizeView(v, old, box, before.fb!));
    }
    latest.current.setView((v) => clampView(v, box, fb));
    setLayoutGeometry({ box, fb });
    latest.current.onGeometry({ box, fb });
  };
  const updateGeometryRef = useRef(updateGeometry);
  updateGeometryRef.current = updateGeometry;

  useEffect(() => {
    if (!visible) {
      // A stale Reconnect button mustn't show while hidden; showing again connects anyway.
      setDisconnected(false);
      return;
    }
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
    // The agent's screen size: noVNC's canvas is as large as its framebuffer (scaled by CSS).
    let watchCanvas: MutationObserver | undefined;
    const canvas = target.current!.querySelector('canvas');
    if (touch && canvas) {
      const readSize = () => {
        if (!canvas.width || !canvas.height) return;
        const fb = geometry.current.fb;
        if (fb?.w === canvas.width && fb.h === canvas.height) return;
        updateGeometryRef.current({ fb: { w: canvas.width, h: canvas.height } });
      };
      watchCanvas = new MutationObserver(readSize);
      watchCanvas.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
      readSize();
    }
    client.addEventListener('connect', () => {
      if (!disposed) clientRef.current = client;
    });
    client.addEventListener('disconnect', () => {
      if (clientRef.current === client) clientRef.current = null;
    });
    setDisconnected(false);
    return () => {
      disposed = true;
      watchCanvas?.disconnect();
      rfb.current = null;
      if (clientRef.current === client) clientRef.current = null;
      // A closed socket has already made noVNC tear itself down.
      if (!closed) client.disconnect();
    };
  }, [agentId, attempt, visible]);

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

  // Touch screens: the container's size, kept on rotation and the keyboard opening.
  useEffect(() => {
    if (!touch) return;
    const element = screen.current!;
    const observer = new ResizeObserver(() => {
      const box = { w: element.clientWidth, h: element.clientHeight };
      const old = geometry.current.box;
      if (box.w && box.h && (old?.w !== box.w || old.h !== box.h)) updateGeometryRef.current({ box });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [touch]);

  // Touch screens: every touch on the picture is ours. Stopped before noVNC's gesture handler
  // (and the phone's own zoom, scroll and compatibility mouse events) sees it; the activity
  // listener above sits on this same element, so stopping propagation doesn't hide it from it.
  useEffect(() => {
    if (!touch) return;
    const element = target.current!;
    const read = createGestures();
    const points = (list: TouchList) =>
      Array.from(list, (t) => ({ id: t.identifier, x: t.clientX, y: t.clientY }));
    const types: Record<string, TouchInput['type']> = {
      touchstart: 'start',
      touchmove: 'move',
      touchend: 'end',
      touchcancel: 'cancel',
    };
    const listener = (e: TouchEvent) => {
      e.stopPropagation();
      e.preventDefault();
      const actions = read({
        type: types[e.type],
        time: e.timeStamp,
        touches: points(e.touches),
        changed: points(e.changedTouches),
      });
      const { box, fb } = geometry.current;
      const rect = screen.current!.getBoundingClientRect();
      const ox = rect.left + screen.current!.clientLeft;
      const oy = rect.top + screen.current!.clientTop;
      for (const action of actions) {
        if (action.kind === 'tap') {
          if (!latest.current.viewOnly) tap(element, action.x, action.y);
        } else if (box && fb) {
          latest.current.setView((v) =>
            action.kind === 'pan'
              ? panBy(v, action.dx, action.dy, box, fb)
              : zoomAbout(v, action.ratio, action.x - ox, action.y - oy, box, fb),
          );
        }
      }
    };
    for (const type of TOUCH_EVENTS) element.addEventListener(type, listener, { capture: true, passive: false });
    return () => {
      for (const type of TOUCH_EVENTS) element.removeEventListener(type, listener, { capture: true });
    };
  }, [touch]);

  const layout = touch && layoutGeometry ? pictureLayout(view.zoom, layoutGeometry.box, layoutGeometry.fb) : undefined;

  // The pan offset is the container's scroll position, set once the picture has its new size.
  useLayoutEffect(() => {
    if (!layout) return;
    screen.current!.scrollLeft = view.x;
    screen.current!.scrollTop = view.y;
  });

  return (
    <div className="browser-screen" ref={screen}>
      <div
        className="browser-canvas"
        ref={target}
        style={
          touch
            ? {
                touchAction: 'none',
                ...(layout && {
                  inset: 'auto',
                  left: layout.left,
                  top: layout.top,
                  width: layout.w,
                  height: layout.h,
                }),
              }
            : undefined
        }
      />
      {disconnected && (
        <div
          className="browser-disconnected"
          // Over the part of the picture in view, wherever it is panned to.
          style={layout ? { inset: 'auto', left: view.x, top: view.y, width: '100%', height: '100%' } : undefined}
        >
          <p>Disconnected</p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Reconnect
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * A tap with control, replayed through noVNC's normal mouse path at the touch point: move and
 * press on its canvas, release on `window`. noVNC's mousedown sets a full-page capture overlay
 * that only a mouseup reaching `window` releases (it stops a mouseup sent to the canvas), so a
 * release on the canvas would leave the overlay swallowing the next tap anywhere in the app.
 * While watching, noVNC's `viewOnly` drops these anyway.
 */
function tap(target: HTMLElement, clientX: number, clientY: number) {
  const canvas = target.querySelector('canvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return;
  const init = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
  canvas.dispatchEvent(new MouseEvent('mousemove', { ...init, buttons: 0 }));
  canvas.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }));
  window.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
}
