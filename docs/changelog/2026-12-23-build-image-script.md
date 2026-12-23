# Agent image rebuilt with one short command

`sudo scripts/build-image.sh` rebuilds `alfred-agent:latest` from any folder, passing extra flags such as `--no-cache` on to `docker compose build`. Long `docker compose` lines were getting cut off in a narrow terminal, and the command had to be run from `agent/`.
