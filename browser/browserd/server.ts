// browserd: the only thing that listens in the browser container. Contract:
// docs/specs/2026-12-23-agent-browser.md. It relays WebSockets to Chromium's debugging endpoint
// and to the two x11vnc Unix sockets; it serves no files and runs no commands.
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';

/** CDP messages (snapshots, traces) can be large. */
const MAX_PAYLOAD = 256 * 1024 * 1024;
/** VNC bytes queued towards a slow client before the VNC server is paused. */
const HIGH_WATER = 4 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 5000;

export interface BrowserdOptions {
  token: string;
  /** Chromium's debugging endpoint, default http://127.0.0.1:9222. */
  cdpUrl?: string;
  /** Folder holding view.sock and control.sock, default /run/vnc. */
  vncDir?: string;
}

/** Reads BROWSERD_TOKEN and removes it from the environment. */
export function takeToken(env: NodeJS.ProcessEnv): string {
  const token = env.BROWSERD_TOKEN ?? '';
  delete env.BROWSERD_TOKEN;
  return token;
}

function authorized(req: http.IncomingMessage, token: Buffer): boolean {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return false;
  const given = Buffer.from(h.slice(7));
  return given.length === token.length && timingSafeEqual(given, token);
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
  res.end(json);
}

/** Answers an upgrade request with a plain HTTP error. */
function refuse(socket: Duplex, status: number): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function pathOf(req: http.IncomingMessage): string {
  return (req.url ?? '/').split('?', 1)[0]!;
}

export function createBrowserd(opts: BrowserdOptions): http.Server {
  if (!opts.token) throw new Error('BROWSERD_TOKEN is required');
  const token = Buffer.from(opts.token);
  const cdpUrl = (opts.cdpUrl ?? 'http://127.0.0.1:9222').replace(/\/+$/, '');
  const vncDir = opts.vncDir ?? '/run/vnc';
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

  const relayCdp = async (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const version = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    const { webSocketDebuggerUrl } = (await version.json()) as { webSocketDebuggerUrl?: unknown };
    if (typeof webSocketDebuggerUrl !== 'string') throw new Error('no webSocketDebuggerUrl');
    if (socket.destroyed) return;
    // No Origin header: Chromium refuses debugging connections that carry one.
    const upstream = new WebSocket(webSocketDebuggerUrl, {
      maxPayload: MAX_PAYLOAD,
      perMessageDeflate: false,
      handshakeTimeout: UPSTREAM_TIMEOUT_MS,
    });
    const abandon = () => upstream.terminate();
    socket.once('close', abandon);
    // The client is accepted only once Chromium is, so nothing needs buffering.
    await new Promise<void>((resolve, reject) => {
      upstream.once('open', resolve);
      upstream.on('error', reject); // stays on: a later error is followed by 'close'
    });
    socket.off('close', abandon);
    if (socket.destroyed) return upstream.terminate();
    // handleUpgrade may refuse a malformed handshake without calling back.
    let accepted = false;
    socket.once('close', () => {
      if (!accepted) upstream.terminate();
    });
    wss.handleUpgrade(req, socket, head, (client) => {
      accepted = true;
      const pipe = (from: WebSocket, to: WebSocket) => {
        from.on('message', (data: RawData, isBinary: boolean) => {
          if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary });
        });
        from.on('close', () => to.close());
      };
      client.on('error', () => client.terminate());
      pipe(client, upstream);
      pipe(upstream, client);
      if (upstream.readyState !== WebSocket.OPEN) client.close();
    });
  };

  const relayVnc = async (name: 'view' | 'control', req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const vnc = net.connect(path.join(vncDir, `${name}.sock`));
    const abandon = () => vnc.destroy();
    socket.once('close', abandon);
    await new Promise<void>((resolve, reject) => {
      vnc.once('connect', resolve);
      vnc.on('error', reject); // stays on: a later error is followed by 'close'
    });
    if (socket.destroyed) return void vnc.destroy();
    wss.handleUpgrade(req, socket, head, (client) => {
      socket.off('close', abandon);
      client.on('error', () => client.terminate());
      client.on('message', (data: RawData) => {
        if (!vnc.writable) return;
        if (!vnc.write(data as Buffer)) {
          client.pause();
          vnc.once('drain', () => client.resume());
        }
      });
      vnc.on('data', (chunk) => {
        if (client.readyState !== WebSocket.OPEN) return;
        client.send(chunk, { binary: true }, () => {
          if (client.bufferedAmount < HIGH_WATER) vnc.resume();
        });
        if (client.bufferedAmount >= HIGH_WATER) vnc.pause();
      });
      const closeClient = () => {
        client.resume(); // a paused socket would never see the close reply
        client.close();
      };
      client.on('close', () => vnc.destroy());
      vnc.on('close', closeClient);
      if (vnc.destroyed) closeClient();
    });
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && pathOf(req) === '/health') return send(res, 200, { ok: true });
    if (!authorized(req, token)) return send(res, 401, { error: 'unauthorized' });
    send(res, 404, { error: 'not found' });
  });

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    if (!authorized(req, token)) return refuse(socket, 401);
    const route = pathOf(req);
    const relay =
      route === '/cdp'
        ? relayCdp(req, socket, head)
        : route === '/vnc/view'
          ? relayVnc('view', req, socket, head)
          : route === '/vnc/control'
            ? relayVnc('control', req, socket, head)
            : null;
    if (!relay) return refuse(socket, 404);
    relay.catch((err: unknown) => {
      console.error(`browserd: ${route}: ${err instanceof Error ? err.message : String(err)}`);
      refuse(socket, 502);
    });
  });

  return server;
}
