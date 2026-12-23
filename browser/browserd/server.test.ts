// browserd against a fake Chromium (/json/version plus a WebSocket) and fake VNC Unix sockets.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { createBrowserd, takeToken } from './server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = 'test-token-0123456789';
const auth = { authorization: `Bearer ${TOKEN}` };

async function listen(server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

/** The status an upgrade is refused with. */
function refusedStatus(url: string, headers: Record<string, string> = auth): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on('unexpected-response', (req, res) => {
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    ws.on('open', () => reject(new Error('upgrade was accepted')));
    ws.on('error', () => {});
  });
}

async function open(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url, { headers: auth });
  await once(ws, 'open');
  return ws;
}

async function message(ws: WebSocket): Promise<{ data: Buffer; isBinary: boolean }> {
  const [data, isBinary] = await once(ws, 'message');
  return { data: data as Buffer, isBinary: isBinary as boolean };
}

describe('browserd', () => {
  let dir: string;
  let http_: string;
  let ws_: string;
  let browserd: http.Server;
  const chromium = http.createServer((req, res) => {
    if (req.url !== '/json/version') return void res.writeHead(404).end();
    const { port } = chromium.address() as net.AddressInfo;
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/abc` }));
  });
  const debugging = new WebSocketServer({ server: chromium });
  const cdpPeers: { ws: WebSocket; req: http.IncomingMessage }[] = [];
  debugging.on('connection', (ws, req) => {
    cdpPeers.push({ ws, req });
    ws.on('message', (data, isBinary) => ws.send(isBinary ? data : `echo:${String(data)}`, { binary: isBinary }));
  });
  const vncPeers: Record<'view' | 'control', net.Socket[]> = { view: [], control: [] };
  const vncServers = (['view', 'control'] as const).map((name) => ({
    name,
    server: net.createServer((s) => {
      vncPeers[name].push(s);
      s.on('error', () => {});
      s.write(`hello ${name}`);
    }),
  }));

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'browserd-'));
    for (const { name, server } of vncServers) {
      server.listen(path.join(dir, `${name}.sock`));
      await once(server, 'listening');
    }
    const cdpPort = await listen(chromium);
    browserd = createBrowserd({ token: TOKEN, cdpUrl: `http://127.0.0.1:${cdpPort}`, vncDir: dir });
    const port = await listen(browserd);
    http_ = `http://127.0.0.1:${port}`;
    ws_ = `ws://127.0.0.1:${port}`;
  });

  after(async () => {
    for (const { ws } of cdpPeers) ws.terminate();
    for (const s of [...vncPeers.view, ...vncPeers.control]) s.destroy();
    for (const { server } of vncServers) server.close();
    chromium.close();
    chromium.closeAllConnections();
    browserd.close();
    browserd.closeAllConnections();
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('health needs no token', async () => {
    const res = await fetch(`${http_}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  test('everything else needs the token', async () => {
    const bad = [{}, { authorization: 'Bearer wrong' }, { authorization: TOKEN }, { authorization: `Bearer ${TOKEN}x` }];
    for (const headers of bad as Record<string, string>[]) {
      for (const route of ['/', '/cdp', '/vnc/view', '/vnc/control', '/nope']) {
        assert.equal((await fetch(http_ + route, { headers })).status, 401, route);
        assert.equal(await refusedStatus(ws_ + route, headers), 401, route);
      }
    }
    assert.equal((await fetch(`${http_}/health`, { method: 'POST' })).status, 401);
  });

  test('anything else is 404', async () => {
    for (const route of ['/', '/cdp', '/vnc/view', '/etc/passwd', '/json/version']) {
      assert.equal((await fetch(http_ + route, { headers: auth })).status, 404, route);
    }
    for (const route of ['/', '/health', '/cdp/x', '/vnc', '/vnc/other', '/devtools/browser/abc']) {
      assert.equal(await refusedStatus(ws_ + route), 404, route);
    }
  });

  test('relays CDP, keeping frame types and sending no Origin', async () => {
    const ws = await open(`${ws_}/cdp`);
    const peer = cdpPeers.at(-1)!;
    assert.equal(peer.req.url, '/devtools/browser/abc');
    assert.equal(peer.req.headers.origin, undefined);
    assert.equal(peer.req.headers.authorization, undefined);
    ws.send('{"id":1}');
    const text = await message(ws);
    assert.equal(text.isBinary, false);
    assert.equal(String(text.data), 'echo:{"id":1}');
    ws.send(Buffer.from([1, 2, 3]));
    const binary = await message(ws);
    assert.equal(binary.isBinary, true);
    assert.deepEqual([...binary.data], [1, 2, 3]);
    const big = 'x'.repeat(5 * 1024 * 1024);
    ws.send(big);
    assert.equal(String((await message(ws)).data).length, big.length + 5);

    const closed = once(peer.ws, 'close');
    ws.close();
    await closed;
  });

  test('closing Chromium closes the client', async () => {
    const ws = await open(`${ws_}/cdp`);
    const closed = once(ws, 'close');
    cdpPeers.at(-1)!.ws.close();
    await closed;
  });

  for (const name of ['view', 'control'] as const) {
    test(`relays VNC ${name} as raw bytes`, async () => {
      const ws = new WebSocket(`${ws_}/vnc/${name}`, { headers: auth });
      const first = message(ws);
      await once(ws, 'open');
      const hello = await first;
      assert.equal(hello.isBinary, true);
      assert.equal(String(hello.data), `hello ${name}`);
      const peer = vncPeers[name].at(-1)!;
      const got = once(peer, 'data');
      ws.send(Buffer.from([0, 255, 7]));
      assert.deepEqual([...((await got)[0] as Buffer)], [0, 255, 7]);

      const closed = once(peer, 'close');
      ws.close();
      await closed;
    });

    test(`closing the VNC ${name} server closes the client`, async () => {
      const ws = new WebSocket(`${ws_}/vnc/${name}`, { headers: auth });
      const first = message(ws);
      await once(ws, 'open');
      await first;
      const closed = once(ws, 'close');
      vncPeers[name].at(-1)!.end();
      await closed;
    });
  }

  test('an unreachable upstream is 502', async () => {
    const down = createBrowserd({ token: TOKEN, cdpUrl: 'http://127.0.0.1:1', vncDir: path.join(dir, 'missing') });
    const port = await listen(down);
    try {
      for (const route of ['/cdp', '/vnc/view', '/vnc/control']) {
        assert.equal(await refusedStatus(`ws://127.0.0.1:${port}${route}`), 502, route);
      }
    } finally {
      down.close();
    }
  });
});

describe('the token', () => {
  test('is removed from the environment once read', () => {
    const env: NodeJS.ProcessEnv = { BROWSERD_TOKEN: 'secret', OTHER: '1' };
    assert.equal(takeToken(env), 'secret');
    assert.deepEqual(env, { OTHER: '1' });
    assert.equal(takeToken(env), '');
  });

  const main = (env: NodeJS.ProcessEnv) =>
    spawn(process.execPath, ['--import', 'tsx', path.join(here, 'main.ts')], {
      cwd: path.join(here, '../..'),
      env: { PATH: process.env.PATH, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  test('main exits when it is unset', async () => {
    const child = main({});
    const [code] = await once(child, 'exit');
    assert.equal(code, 1);
  });

  test('main deletes it from process.env', async () => {
    const probe = `data:text/javascript,process.once('SIGUSR2',()=>console.log('has token: '+('BROWSERD_TOKEN' in process.env)))`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', probe, path.join(here, 'main.ts')], {
      cwd: path.join(here, '../..'),
      env: { PATH: process.env.PATH, BROWSERD_TOKEN: TOKEN, BROWSERD_PORT: '0', BROWSERD_HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      await once(child.stdout!, 'data'); // listening
      const line = once(child.stdout!, 'data');
      child.kill('SIGUSR2');
      assert.match(String((await line)[0]), /has token: false/);
    } finally {
      child.kill('SIGKILL');
    }
  });
});
