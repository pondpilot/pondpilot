#!/bin/bash
set -eu
if [[ $# == 3 && $1 == -Tf && $3 == "$XDG_DATA_HOME/pondpilot-desktop/current" ]]; then
    [[ $PPID == "$INSTALLER_PID" && $INSTALLER_PID -gt 1 ]]
    if [[ $POINT == after ]]; then /usr/bin/mv "$@"; fi
    touch "${0%/*}/$POINT"
    exec 9<&-
    kill -KILL "$INSTALLER_PID"
    exit
fi
exec /usr/bin/mv "$@"
