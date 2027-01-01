#!/bin/sh
set -e
# A restarted container keeps the old lock file
rm -f /tmp/.X99-lock
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp >/dev/null 2>&1 &
exec "$@"
