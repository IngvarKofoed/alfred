// Fetches (or renews) this machine's Tailscale HTTPS certificate for the dev server
// and records the tailnet hostname and IP that Vite binds to. Output: data/certs/.
// Needs Tailscale with HTTPS enabled, and the user as Tailscale operator (or sudo).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dir = resolve(import.meta.dirname, '../data/certs');
const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' }));
const host = status.Self.DNSName.replace(/\.$/, '');
const ip = status.Self.TailscaleIPs.find((a) => a.includes('.'));
if (!status.CertDomains?.includes(host)) {
  console.error(`HTTPS certificates are not enabled for ${host}. Enable HTTPS in the Tailscale admin console.`);
  process.exit(1);
}
mkdirSync(dir, { recursive: true });
const cert = resolve(dir, 'dev.crt');
const key = resolve(dir, 'dev.key');
// Re-fetches only when the certificate is close to expiry.
execFileSync('tailscale', ['cert', '--cert-file', cert, '--key-file', key, host], { stdio: 'inherit' });
writeFileSync(resolve(dir, 'dev.json'), JSON.stringify({ host, ip, cert, key }, null, 2));
console.log(`Dev server: https://${host}:5173 (bound to ${ip})`);
