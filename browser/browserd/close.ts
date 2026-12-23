// Asks Chromium to quit normally over CDP (Browser.close), so it saves its session: tabs and
// session cookies. Used by entrypoint.sh on shutdown; a SIGTERM races the display going away.
// Usage: node dist/close.js   (exits 0 once the request went out, 1 if Chromium couldn't be reached)
import { WebSocket } from 'ws';

const base = process.env.BROWSERD_CDP_URL ?? 'http://127.0.0.1:9222';
const timer = setTimeout(() => process.exit(1), 5_000);

try {
  const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(3_000) });
  const { webSocketDebuggerUrl } = (await res.json()) as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(webSocketDebuggerUrl);
  ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })));
  // Chromium answers, or just closes the connection as it quits: either means it's on its way.
  ws.on('message', () => done(0));
  ws.on('close', () => done(0));
  ws.on('error', () => done(1));
} catch {
  done(1);
}

function done(code: number): void {
  clearTimeout(timer);
  process.exit(code);
}
