#!/usr/bin/env bash
# Rebuilds the agent computer image (alfred-agent:latest) from agent/.
# Run with sudo from anywhere: sudo scripts/build-image.sh [--no-cache]
# Running computers keep the old image until you Reset them in the agent's settings.
set -euo pipefail
cd "$(dirname "$0")/../agent"
docker compose build "$@" agent-image
echo "Built alfred-agent:latest. Reset a computer in its agent's settings to use it."
