/**
 * The browser's API (docs/specs/2026-12-23-agent-browser.md): its state and actions, the lease
 * (Take Control, Return Control, activity) and the VNC proxy. The proxy relays raw RFB bytes to
 * browserd's view-only or interactive VNC server by the lease and never parses them: on every
 * change of the user's lease it closes the socket (4000), and the client reconnects to the other.
 * Each open socket counts as the user being on the Browser view (`leases.present`): when the last
 * one closes, the user's lease ends after a grace (docs/specs/2026-12-24-leaving-the-browser-view-returns-control.md).
 * The proxy pings every socket and terminates one that didn't answer the previous ping, so a
 * suspended phone's socket stops counting.
 */
import type {} from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { z } from 'zod';
import { LeaseBusy, leases } from './lease.js';
import { BROWSER_LONG_ACTIONS, BrowserError, browsers } from './manager.js';

type FindAgent = (id: string) => Promise<{ id: string; screening?: boolean } | undefined>;

/** The browser can't be turned off while screening is on (docs/specs/2026-12-24-safe-zone-for-screened-agents.md). */
export const SCREENING_OFF_FIRST = 'Turn screening off first: it uses the browser for search.';

/** WebSocket close codes the Browser view acts on. */
export const VNC_CLOSE = {
  /** The user gained or lost control: reconnect at once (to the other VNC server). */
  leaseChanged: 4000,
  /** browserd or its VNC server isn't ready yet (502), or went away: reconnect after a moment. */
  notReady: 4001,
  forbidden: 4403,
  notFound: 4404,
  /** The browser isn't running. */
  notRunning: 4409,
} as const;

/** How often the VNC proxy pings its client sockets; tests shorten it. */
export const vncPing = { ms: 10_000 };

const actionInput = z.object({ action: z.enum(['enable', 'disable', 'restart', 'reset', 'delete-profile']) });
const leaseInput = z.union([z.object({ take: z.boolean() }).strict(), z.object({ activity: z.literal(true) }).strict()]);

export function browserRoutes(app: FastifyInstance, findAgent: FindAgent): void {
  app.get<{ Params: { id: string } }>('/api/agents/:id/browser', async (req, reply) => {
    const agent = await findAgent(req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Agent not found' });
    return browsers.current.state(agent.id);
  });

  /** Long actions (enable, restart, reset, delete-profile) answer 202 with status `creating`; the UI polls. */
  app.post<{ Params: { id: string } }>('/api/agents/:id/browser', async (req, reply) => {
    const agent = await findAgent(req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Agent not found' });
    const { action } = actionInput.parse(req.body);
    if (action === 'disable' && agent.screening) return reply.code(409).send({ error: SCREENING_OFF_FIRST });
    try {
      const state = await browsers.current.act(agent.id, action);
      return reply.code(BROWSER_LONG_ACTIONS.includes(action) ? 202 : 200).send(state);
    } catch (err) {
      if (err instanceof BrowserError) return reply.code(err.code).send({ error: err.message });
      throw err;
    }
  });

  /**
   * `{take: true}` waits for the agent's current browser call (at most 60 s), then gives the user
   * control; `{take: false}` returns it; `{activity: true}` reports the user's input.
   */
  app.post<{ Params: { id: string } }>('/api/agents/:id/browser/lease', async (req, reply) => {
    const agent = await findAgent(req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Agent not found' });
    const input = leaseInput.parse(req.body);
    if ('activity' in input) leases.current.activity(agent.id);
    else if (input.take) {
      if (!(await browsers.current.running(agent.id))) return reply.code(409).send({ error: 'The browser isn\'t running.' });
      try {
        await leases.current.take(agent.id);
      } catch (err) {
        if (err instanceof LeaseBusy) return reply.code(409).send({ error: err.message });
        throw err;
      }
    } else leases.current.giveBack(agent.id);
    return browsers.current.state(agent.id);
  });

  app.get<{ Params: { id: string } }>('/api/agents/:id/browser/vnc', { websocket: true }, (socket, req) => {
    // Handlers first, synchronously: messages that arrive while upstream connects are kept.
    const pending: { data: WebSocket.RawData; binary: boolean }[] = [];
    let upstream: WebSocket | undefined;
    let closed = false;
    let unsubscribe: (() => void) | undefined;
    let leaveRelease: (() => void) | undefined;

    // A client that didn't answer the previous ping is gone (a suspended phone): drop it.
    let alive = true;
    socket.on('pong', () => {
      alive = true;
    });
    const pingTimer = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return close(1001, 'no pong');
      }
      alive = false;
      if (socket.readyState === WebSocket.OPEN) socket.ping();
    }, vncPing.ms);
    pingTimer.unref?.();

    const close = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      unsubscribe?.();
      leaveRelease?.();
      if (upstream && upstream.readyState !== WebSocket.CLOSED) upstream.terminate();
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(code, reason);
    };

    socket.on('message', (data: WebSocket.RawData, binary: boolean) => {
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(data, { binary });
      else pending.push({ data, binary });
    });
    socket.on('close', () => close(1000, 'closed'));
    socket.on('error', () => close(1011, 'error'));

    void (async () => {
      // Another site can't open the picture or the controls (Fetch Metadata; WebSockets have no CORS).
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') return close(VNC_CLOSE.forbidden, 'cross-site');
      const agent = await findAgent((req.params as { id: string }).id);
      if (!agent) return close(VNC_CLOSE.notFound, 'agent not found');
      if (closed) return;
      // From here until the socket closes, the user is on the Browser view.
      leaveRelease = leases.current.present(agent.id);
      // Subscribed before choosing, so a change in between still closes the socket.
      unsubscribe = leases.current.onUserChange(agent.id, () => close(VNC_CLOSE.leaseChanged, 'lease changed'));
      const control = leases.current.state(agent.id).holder === 'user';
      let target: { url: string; headers: Record<string, string> };
      try {
        target = await browsers.current.vncTarget(agent.id, control);
      } catch (err) {
        if (err instanceof BrowserError) return close(VNC_CLOSE.notRunning, 'browser not running');
        return close(VNC_CLOSE.notReady, 'not ready');
      }
      if (closed) return;
      const up = new WebSocket(target.url, { headers: target.headers, perMessageDeflate: false });
      upstream = up;
      up.binaryType = 'nodebuffer';
      up.on('open', () => {
        for (const m of pending.splice(0)) up.send(m.data, { binary: m.binary });
      });
      up.on('message', (data: WebSocket.RawData, binary: boolean) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(data, { binary });
      });
      // browserd answers 502 while Chromium or a VNC server isn't ready: transient.
      up.on('unexpected-response', (_r, res) => {
        res.resume();
        close(VNC_CLOSE.notReady, `browserd answered ${res.statusCode}`);
      });
      up.on('error', () => close(VNC_CLOSE.notReady, 'not ready'));
      up.on('close', () => close(VNC_CLOSE.notReady, 'browser closed the connection'));
    })().catch(() => close(1011, 'error'));
  });
}
