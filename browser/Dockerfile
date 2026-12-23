# The agent browser image (docs/specs/2026-12-23-agent-browser.md).
# Build context: browser/. Built by you, never by the backend (the socket proxy denies builds):
#   docker compose build browser-image      (from agent/)  -> alfred-browser:latest

# browserd is TypeScript, compiled here; its one runtime dependency is `ws`.
FROM node:26-slim AS build
WORKDIR /build
COPY browserd/package.json browserd/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY browserd/tsconfig.json browserd/*.ts ./
RUN npx tsc -p tsconfig.json && npm prune --omit=dev --no-audit --no-fund

FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates chromium xvfb openbox x11vnc tini nodejs \
      fonts-dejavu fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

# /profile (a volume) is seeded from the image, so it starts out owned by browser. /run/vnc holds
# the VNC sockets: only this user, which browserd runs as, may reach them.
RUN useradd --uid 1000 --user-group --create-home --shell /usr/sbin/nologin browser \
 && mkdir -p /profile /run/vnc /tmp/.X11-unix \
 && chown 1000:1000 /profile /run/vnc \
 && chmod 0700 /run/vnc \
 && chmod 1777 /tmp/.X11-unix
ENV HOME=/home/browser

# "Continue where you left off": with it, Chromium keeps session cookies across restarts, not only
# the tabs (--restore-last-session alone drops them, and many sign-ins are session cookies).
RUN mkdir -p /etc/chromium/policies/managed \
 && printf '%s\n' '{ "RestoreOnStartup": 1 }' > /etc/chromium/policies/managed/alfred.json

# package.json goes along: it is what marks dist/ as ES modules.
COPY --from=build /build/package.json /opt/browserd/
COPY --from=build /build/node_modules/ /opt/browserd/node_modules/
COPY --from=build /build/dist/ /opt/browserd/dist/
COPY entrypoint.sh /opt/browserd/entrypoint.sh
RUN chmod 0755 /opt/browserd/entrypoint.sh && chmod -R a+rX,go-w /opt/browserd

USER 1000:1000
WORKDIR /home/browser
EXPOSE 7001
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/browserd/entrypoint.sh"]
