#!/bin/sh
# Records at the home server what the printer reports, with a camera still every 2 s, in one folder below
# ~/detection-tests:   ./start.sh <label> [--no-stills]     e.g. ./start.sh test1   (Ctrl+C ends it)
# The printer's address and access code are read from the bridge's own settings and never copied: the run gets the
# bridge's group for that, and is otherwise the login that starts it.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
group=$(getent group bruno | cut -d: -f3)
exec sudo -n setpriv --reuid "$(id -u)" --regid "$(id -g)" --groups "$(id -g),$group" --inh-caps=-all \
  env HOME="$HOME" SPIKES_ENV_FILE=/etc/bruno-bridge/bridge.env nice -n 10 node "$here/session.ts" "$@"
