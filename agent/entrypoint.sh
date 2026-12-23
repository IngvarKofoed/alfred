#!/bin/sh
# Starts execd. EXECD_TOKEN comes from the backend at container creation.
set -e
# A volume created outside Docker's seeding (or emptied) may lack HOME.
mkdir -p "$HOME"
exec node /opt/execd/main.js
