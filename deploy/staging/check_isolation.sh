#!/usr/bin/env bash
# Compare the staging and production configuration (P4 T49 / Issue #176).
# --check-data adds read-only PostgreSQL / Redis queries.
# --check-runtime reads the effective units loaded by systemd.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
for python in "${ICHAT_PYTHON:-/opt/ichat-staging/.venv/bin/python}" python3 python; do
    if command -v "$python" >/dev/null 2>&1 && "$python" -c 'pass' >/dev/null 2>&1; then
        exec "$python" -B "$SCRIPT_DIR/isolation_config.py" --shell "$BASH" "$@"
    fi
done
printf '%s\n' 'ERROR: Python is required for the staging isolation check' >&2
exit 2
