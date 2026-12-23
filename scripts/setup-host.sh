#!/usr/bin/env bash
# One-time host setup for agent computers (docs/specs/2026-12-23-agent-computers.md).
# Run with sudo: sudo scripts/setup-host.sh
#
#   1. Docker Engine from Docker's apt repository, gVisor (runsc) from its apt repository.
#   2. `runsc install` registers the runsc runtime with Docker; Docker restarts.
#   3. alfred-egress.service (re)applies the egress rules for agent networks, 10.213.0.0/16:
#      - DOCKER-USER (forwarded traffic): established/related pass; new connections to
#        private (RFC 1918), Tailscale (100.64.0.0/10) and link-local addresses are dropped.
#      - INPUT (traffic to the host itself): established/related pass, so execd's replies to
#        the backend arrive; every other new connection is dropped, whatever host address it
#        targets (bridge gateway, LAN or tailnet IP).
#
# Idempotent: safe to run again. Every command is printed before it runs.
#
# Environment overrides:
#   DOCKER_APT_CODENAME  Ubuntu codename for Docker's repository (default: this release's,
#                        falling back to noble when Docker doesn't publish it yet).
set -euo pipefail

AGENT_SUBNET=10.213.0.0/16
EGRESS_BIN=/usr/local/sbin/alfred-egress
EGRESS_UNIT=/etc/systemd/system/alfred-egress.service

run() {
  printf '+ %s\n' "$*" >&2
  "$@"
}

# Writes stdin to a file, printing what it does.
write_file() {
  local path=$1 mode=$2
  printf '+ write %s (mode %s)\n' "$path" "$mode" >&2
  cat >"$path"
  chmod "$mode" "$path"
}

if [[ $EUID -ne 0 ]]; then
  echo "Run this with sudo: sudo $0" >&2
  exit 1
fi

# shellcheck source=/dev/null
. /etc/os-release
if [[ ${ID:-} != ubuntu ]]; then
  echo "This script is written for Ubuntu (found ${ID:-unknown})." >&2
  exit 1
fi
ARCH=$(dpkg --print-architecture)

# --- 1. Docker Engine and gVisor -----------------------------------------------------------

run apt-get update
run apt-get install -y ca-certificates curl gnupg iptables

run install -m 0755 -d /etc/apt/keyrings
if [[ ! -s /etc/apt/keyrings/docker.asc ]]; then
  run curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  run chmod a+r /etc/apt/keyrings/docker.asc
fi
CODENAME=${DOCKER_APT_CODENAME:-${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}}
if ! run curl -fsSL -o /dev/null "https://download.docker.com/linux/ubuntu/dists/${CODENAME}/Release"; then
  echo "Docker publishes no repository for '${CODENAME}' yet; using noble's packages." >&2
  CODENAME=noble
fi
write_file /etc/apt/sources.list.d/docker.list 0644 <<EOF
deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${CODENAME} stable
EOF

if [[ ! -s /usr/share/keyrings/gvisor-archive-keyring.gpg ]]; then
  printf '+ curl -fsSL https://gvisor.dev/archive.key | gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg\n' >&2
  curl -fsSL https://gvisor.dev/archive.key | gpg --batch --yes --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
fi
write_file /etc/apt/sources.list.d/gvisor.list 0644 <<EOF
deb [arch=${ARCH} signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main
EOF

run apt-get update
run apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin runsc

# --- 2. Register runsc with Docker -----------------------------------------------------------

if [[ -f /etc/docker/daemon.json ]] && grep -q '"runsc"' /etc/docker/daemon.json; then
  echo "runsc is already registered in /etc/docker/daemon.json." >&2
else
  run runsc install
fi
run systemctl enable docker.service
run systemctl restart docker.service

# --- 3. Egress rules -------------------------------------------------------------------------

write_file "$EGRESS_BIN" 0755 <<EOF
#!/usr/bin/env bash
# Egress rules for Alfred's agent networks (${AGENT_SUBNET}). Written by scripts/setup-host.sh;
# run by alfred-egress.service. Usage: alfred-egress apply|remove
set -euo pipefail
SUBNET=${AGENT_SUBNET}

ensure_jump() { # chain target: a jump at the top of chain for traffic from SUBNET
  iptables -w -C "\$1" -s "\$SUBNET" -j "\$2" 2>/dev/null || iptables -w -I "\$1" 1 -s "\$SUBNET" -j "\$2"
}
drop_jump() {
  while iptables -w -D "\$1" -s "\$SUBNET" -j "\$2" 2>/dev/null; do :; done
}

apply() {
  # Docker creates DOCKER-USER; make sure it exists even if Docker hasn't yet.
  iptables -w -N DOCKER-USER 2>/dev/null || true
  iptables -w -N ALFRED-EGRESS 2>/dev/null || true
  iptables -w -N ALFRED-INPUT 2>/dev/null || true
  iptables -w -F ALFRED-EGRESS
  iptables -w -F ALFRED-INPUT

  # Forwarded: internet yes, private ranges no. RETURN hands the rest to Docker's own rules.
  iptables -w -A ALFRED-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16; do
    iptables -w -A ALFRED-EGRESS -d "\$net" -j DROP
  done
  iptables -w -A ALFRED-EGRESS -j RETURN

  # To the host itself: only replies to connections the host opened (the backend to execd).
  iptables -w -A ALFRED-INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  iptables -w -A ALFRED-INPUT -j DROP

  ensure_jump DOCKER-USER ALFRED-EGRESS
  ensure_jump INPUT ALFRED-INPUT
}

remove() {
  drop_jump DOCKER-USER ALFRED-EGRESS
  drop_jump INPUT ALFRED-INPUT
  iptables -w -F ALFRED-EGRESS 2>/dev/null || true
  iptables -w -X ALFRED-EGRESS 2>/dev/null || true
  iptables -w -F ALFRED-INPUT 2>/dev/null || true
  iptables -w -X ALFRED-INPUT 2>/dev/null || true
}

case "\${1:-}" in
  apply) apply ;;
  remove) remove ;;
  *) echo "usage: \$0 apply|remove" >&2; exit 2 ;;
esac
EOF

write_file "$EGRESS_UNIT" 0644 <<EOF
[Unit]
Description=Alfred agent network egress rules (${AGENT_SUBNET})
After=docker.service
# Re-applied whenever Docker (re)starts.
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${EGRESS_BIN} apply
ExecReload=${EGRESS_BIN} apply
ExecStop=${EGRESS_BIN} remove

[Install]
WantedBy=multi-user.target docker.service
EOF

run systemctl daemon-reload
run systemctl enable alfred-egress.service
run systemctl restart alfred-egress.service

# --- Check -----------------------------------------------------------------------------------

run docker info --format '{{json .Runtimes}}'
run iptables -w -S ALFRED-EGRESS
run iptables -w -S ALFRED-INPUT

user=${SUDO_USER:-$USER}
cat <<EOF

Done. Next steps, from the repository's agent/ folder
(agent/compose.yaml, which needs no .env):

  1. Start the socket proxy (the backend's only way to Docker):
       cd agent
       sudo docker compose up -d socket-proxy
  2. Build the agent image:
       sudo docker compose build agent-image
  3. Add to .env, then restart the backend:
       DOCKER_HOST=tcp://127.0.0.1:2375

Optional: to run docker without sudo, add yourself to the docker group
(this is root-equivalent on this host):
       sudo usermod -aG docker ${user}   # then log in again

Check gVisor: sudo docker run --rm --runtime=runsc debian:trixie-slim dmesg | head -3
EOF
