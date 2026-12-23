#!/bin/bash
# Runs the browser container under tini: Xvfb, Openbox, the two x11vnc servers, Chromium and
# browserd. This script supervises them all. Chromium is restarted whenever it exits; if anything
# else dies, the script exits and Docker's restart policy recreates the whole set.
set -u

export DISPLAY=:99
# Only browserd gets the token.
token="${BROWSERD_TOKEN:-}"
unset BROWSERD_TOKEN
if [ -z "$token" ]; then
  echo "entrypoint: BROWSERD_TOKEN is not set" >&2
  exit 1
fi

# A restarted container keeps its filesystem: clear what the last run left behind.
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 /run/vnc/view.sock /run/vnc/control.sock

chromium_pid=
pids=()

# Chromium goes first, while its display is still up, so it saves the session (tabs, cookies).
shutdown() {
  trap '' TERM INT
  if [ -n "$chromium_pid" ]; then
    # A normal quit over CDP, so Chromium saves the session; SIGTERM only if that fails. Then wait
    # until it is really gone (polling: `wait` inside this trap can return early) before the
    # display goes, or Chromium crashes on the lost X connection and saves nothing.
    node /opt/browserd/dist/close.js || kill -TERM "$chromium_pid" 2>/dev/null
    for _ in $(seq 80); do
      kill -0 "$chromium_pid" 2>/dev/null || break
      sleep 0.1
    done
  fi
  [ ${#pids[@]} -gt 0 ] && kill -TERM "${pids[@]}" 2>/dev/null
  wait
  exit "$1"
}
trap 'shutdown 0' TERM INT

Xvfb :99 -screen 0 1280x800x24 -nolisten tcp &
pids+=($!)
for _ in $(seq 100); do
  [ -S /tmp/.X11-unix/X99 ] && break
  sleep 0.1
done
if [ ! -S /tmp/.X11-unix/X99 ]; then
  echo "entrypoint: Xvfb did not start" >&2
  shutdown 1
fi

openbox &
pids+=($!)

# Unix sockets only (-rfbport 0, no IPv6 listener): a web page in this Chromium must not be able
# to reach VNC. -noremote: no reconfiguring through X properties. -nosel: no clipboard exchange.
vnc() {
  x11vnc -display :99 -rfbport 0 -unixsock "$1" -shared -forever -nopw \
    -noipv6 -no6 -nolookup -noremote -nosel -quiet "${@:2}" &
  pids+=($!)
}
vnc /run/vnc/view.sock -viewonly
vnc /run/vnc/control.sock

start_chromium() {
  # A recreated container has a new hostname, and Chromium would refuse the "other computer's" profile.
  rm -f /profile/Singleton*
  # The binary itself, not /usr/bin/chromium: Debian's wrapper adds flags of its own.
  # --no-sandbox: under gVisor without capabilities the sandbox can't start; the container is it.
  /usr/lib/chromium/chromium \
    --user-data-dir=/profile \
    --remote-debugging-port=9222 \
    --no-first-run \
    --no-default-browser-check \
    --disable-dev-shm-usage \
    --restore-last-session \
    --hide-crash-restore-bubble \
    --no-sandbox \
    --window-size=1280,800 \
    --window-position=0,0 \
    --start-maximized &
  chromium_pid=$!
}
start_chromium

BROWSERD_TOKEN="$token" node /opt/browserd/dist/main.js &
pids+=($!)
unset token

while true; do
  exited=
  wait -n -p exited
  status=$?
  if [ "$exited" = "$chromium_pid" ]; then
    echo "entrypoint: Chromium exited ($status), restarting" >&2
    chromium_pid=
    sleep 1
    start_chromium
  else
    echo "entrypoint: a service exited ($status), stopping" >&2
    shutdown 1
  fi
done
