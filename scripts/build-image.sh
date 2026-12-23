#!/usr/bin/env bash
# Rebuilds the agent computer image (alfred-agent:latest, from agent/) and the agent browser
# image (alfred-browser:latest, from browser/).
# Run with sudo from anywhere: sudo scripts/build-image.sh [--no-cache]
# Running computers and browsers keep the old image until you Reset them.
set -euo pipefail
cd "$(dirname "$0")/../agent"
docker compose build "$@" agent-image browser-image
echo "Built alfred-agent:latest and alfred-browser:latest. Reset a computer or browser to use the new image."
