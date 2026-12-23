# The agent computer image (docs/specs/2026-12-23-agent-computers.md).
# Build context: agent/. Built by you, never by the backend (the socket proxy denies builds):
#   docker compose build agent-image      -> alfred-agent:latest

# execd is TypeScript, compiled here to plain JS with no runtime dependencies beyond Node.
FROM node:26-slim AS build
WORKDIR /build
COPY execd/package.json execd/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY execd/tsconfig.json execd/*.ts ./
RUN npx tsc -p tsconfig.json

FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8
# tini is PID 1: it reaps the orphans execd kills after every command, so zombies don't
# pile up against the process cap. execd keeps PID 1 and its own ancestors alive.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git python3 python3-pip python3-venv nodejs npm \
      build-essential ripgrep jq unzip tini \
 && rm -rf /var/lib/apt/lists/*

# Everything meant to last lives in /workspace (a volume): HOME too, so `pip install --user`
# and npm globals survive a Reset. The image's /workspace seeds a fresh volume, owned by agent.
RUN useradd --uid 1000 --user-group --home-dir /workspace/.home --no-create-home --shell /bin/bash agent \
 && mkdir -p /workspace/.home \
 && chown -R 1000:1000 /workspace
ENV HOME=/workspace/.home \
    NPM_CONFIG_PREFIX=/workspace/.home/.npm-global \
    PATH=/workspace/.home/.local/bin:/workspace/.home/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    EXECD_ROOT=/workspace \
    EXECD_PORT=7000

COPY --from=build /build/dist/ /opt/execd/
COPY entrypoint.sh /opt/execd/entrypoint.sh
RUN chmod 0755 /opt/execd/entrypoint.sh && chmod -R a+rX,go-w /opt/execd
# Commands run as `bash -lc`, and Debian's /etc/profile resets PATH for login shells: put the
# workspace's pip and npm bin folders back in front.
RUN printf '%s\n' 'export PATH="/workspace/.home/.local/bin:/workspace/.home/.npm-global/bin:$PATH"' > /etc/profile.d/alfred-path.sh

USER 1000:1000
WORKDIR /workspace
EXPOSE 7000
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/execd/entrypoint.sh"]
