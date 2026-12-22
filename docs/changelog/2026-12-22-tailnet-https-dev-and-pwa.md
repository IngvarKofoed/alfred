# Dev server on HTTPS, tailnet only; web app installable as a PWA

`npm run dev` serves Vite over HTTPS on the Tailscale IP only, using the machine's
tailnet certificate from `tailscale cert`; the backend listens on 127.0.0.1. The app
has a web manifest, icons and a service worker, so it installs as a PWA.

## Detail
- Certificates and the bound host/IP live in `data/certs/` (git-ignored), written by
  `scripts/dev-cert.mjs`. Without `data/certs/dev.json`, Vite falls back to
  localhost over HTTP.
- Fetching a Tailscale certificate publishes the machine's tailnet hostname in public
  Certificate Transparency logs.
- The service worker deliberately caches nothing: stale cached code is worse than a
  network error for an app that needs the backend. Push handling goes here later.
- Rejected `tailscale serve` in front of localhost dev servers: it was asked for as a
  direct bind to the tailnet address, and serve is already the production route
  (Docker Compose, port 8080).
- Not verified: installing the PWA on a phone.
