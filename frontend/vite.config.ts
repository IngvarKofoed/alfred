import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Server binding for both `vite` (dev) and `vite preview` (the built app). With
 * data/certs/dev.json (written by `npm run dev:cert`), Vite serves HTTPS on the Tailscale IP
 * only, with the machine's tailnet certificate. Without it, Vite stays on localhost over
 * plain HTTP.
 */
function devServer() {
  const file = resolve(import.meta.dirname, '../data/certs/dev.json');
  if (!existsSync(file)) return { host: '127.0.0.1' };
  const dev = JSON.parse(readFileSync(file, 'utf8')) as { host: string; ip: string; cert: string; key: string };
  return {
    host: dev.ip,
    allowedHosts: [dev.host],
    https: { cert: readFileSync(dev.cert), key: readFileSync(dev.key) },
  };
}

/**
 * The app version, baked in at dev-server start and at build: `git describe`, e.g.
 * v0.1.0-4-g4df347d (tag, commits since, commit). Docker builds have no .git, so they
 * pass APP_VERSION in instead.
 */
function appVersion(): string {
  if (process.env.APP_VERSION) return process.env.APP_VERSION;
  try {
    return execFileSync('git', ['describe', '--tags', '--long', '--always', '--dirty'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

/** The backend, with WebSockets (the browser's VNC picture, docs/specs/2026-12-23-agent-browser.md). */
const api = { '/api': { target: 'http://127.0.0.1:3000', changeOrigin: true, ws: true } };

export default defineConfig(({ command }) => {
  // `vite preview` reports command 'serve' too; only `vite build` skips the binding.
  const bind = command === 'serve' ? devServer() : {};
  return {
    plugins: [react()],
    define: { __APP_VERSION__: JSON.stringify(appVersion()) },
    server: {
      ...bind,
      strictPort: true,
      proxy: api,
    },
    preview: {
      ...bind,
      port: 5173,
      strictPort: true,
      proxy: api,
    },
  };
});
