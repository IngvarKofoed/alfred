// Entry point: `node /opt/browserd/dist/main.js`. Configured by environment:
//   BROWSERD_TOKEN    required; every request but /health needs `Authorization: Bearer <token>`
//   BROWSERD_PORT     default 7001
//   BROWSERD_HOST     default 0.0.0.0 (the container's browser network)
//   BROWSERD_CDP_URL  default http://127.0.0.1:9222 (tests)
//   BROWSERD_VNC_DIR  default /run/vnc (tests)
import { createBrowserd, takeToken } from './server.js';

const token = takeToken(process.env);
if (!token) {
  console.error('browserd: BROWSERD_TOKEN is not set');
  process.exit(1);
}
const port = Number(process.env.BROWSERD_PORT ?? 7001);
const host = process.env.BROWSERD_HOST ?? '0.0.0.0';

const server = createBrowserd({ token, cdpUrl: process.env.BROWSERD_CDP_URL, vncDir: process.env.BROWSERD_VNC_DIR });
server.listen(port, host, () => {
  const addr = server.address();
  const shown = typeof addr === 'object' && addr ? `${addr.address}:${addr.port}` : String(addr);
  console.log(`browserd listening on ${shown}`);
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => process.exit(0));
}
