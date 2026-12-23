// Entry point: `node /opt/execd/main.js`. Configured by environment:
//   EXECD_TOKEN       required; every request but /health needs `Authorization: Bearer <token>`
//   EXECD_ROOT        workspace root, default /workspace
//   EXECD_PORT        default 7000
//   EXECD_HOST        default 0.0.0.0 (the container's agent network)
//   EXECD_KILL_SCOPE  `all` (default, the container) or `descendants` (tests on a host)
import { createExecd } from './server.js';

const token = process.env.EXECD_TOKEN ?? '';
if (!token) {
  console.error('execd: EXECD_TOKEN is not set');
  process.exit(1);
}
const scope = process.env.EXECD_KILL_SCOPE ?? 'all';
if (scope !== 'all' && scope !== 'descendants') {
  console.error(`execd: EXECD_KILL_SCOPE must be all or descendants, not ${scope}`);
  process.exit(1);
}
const port = Number(process.env.EXECD_PORT ?? 7000);
const host = process.env.EXECD_HOST ?? '0.0.0.0';

const env = { ...process.env };
delete env.EXECD_TOKEN;
delete env.EXECD_KILL_SCOPE;
// Drop the token from our own environment too, so nothing spawned later can inherit it.
delete process.env.EXECD_TOKEN;

const server = await createExecd({ token, root: process.env.EXECD_ROOT ?? '/workspace', killScope: scope, env });
server.listen(port, host, () => {
  const addr = server.address();
  const shown = typeof addr === 'object' && addr ? `${addr.address}:${addr.port}` : String(addr);
  console.log(`execd listening on ${shown} (kill scope ${scope})`);
});
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
