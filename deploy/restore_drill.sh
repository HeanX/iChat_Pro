#!/usr/bin/env bash
# Exercise the real backup and restore scripts on a private fixture cluster.
set -euo pipefail

usage() {
    printf '%s\n' 'usage: bash deploy/restore_drill.sh --python /path/to/venv/bin/python --pg-bin /path/to/postgresql/bin'
}
if [[ $# == 1 && "$1" == --help ]]; then
    usage
    exit 0
fi
if [[ $# != 4 || "$1" != --python || "$3" != --pg-bin || ! -x "$2" || ! -d "$4" ]]; then
    usage >&2
    exit 2
fi
if [[ "$EUID" == 0 ]]; then
    echo "ERROR: run the restore drill as an unprivileged user" >&2
    exit 2
fi

# Absolute trusted executables and a minimal environment keep the Django
# settings, libpq defaults and subprocess startup files out of the drill.
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
PG_BIN=$(cd -- "$4" && pwd -P)
exec /usr/bin/env -i PATH=/usr/bin:/bin SYSTEMROOT="${SYSTEMROOT:-}" \
    WINDIR="${WINDIR:-}" COMSPEC="${COMSPEC:-}" \
    "$2" -I -B "$SCRIPT_DIR/restore_drill.py" "$PG_BIN" "$BASH" /tmp
