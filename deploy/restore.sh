#!/usr/bin/env bash
# Restore PostgreSQL + media from a backup made by backup.sh, using the
# ACTUAL restore procedure (schema drop + psql replay + media swap).
#
# Production usage (stops the service, restores into the database named by
# /opt/ichat/.env — verify the target first):
#   sudo ./restore.sh /var/backups/ichat/<STAMP>
#
# Configuration overrides for an operator-confirmed restore:
#   RESTORE_ENV_FILE=/path/env   env file to source (default /opt/ichat/.env)
#   ICHAT_DB_URL=postgres://...  target database URL (default $DATABASE_URL)
#   ICHAT_MEDIA_DIR=/path        media root to swap (default /var/lib/ichat/media)
#   ICHAT_SKIP_SERVICE=1         caller owns service lifecycle; requires explicit
#                               env file and media root outside production
# The private fixture drill uses --drill <workspace>.
set -euo pipefail

DRILL=0
SKIP_SERVICE=0
DB_ARGS=()
if [[ "${1:-}" == --drill ]]; then
    [[ $# == 2 ]] || { echo "usage: restore.sh --drill <workspace>" >&2; exit 2; }
    source "$(dirname -- "${BASH_SOURCE[0]}")/drill_identity.sh"
    require_drill_database "$2" ichat_drill_target
    DRILL=1
    SKIP_SERVICE=1
    STAMP_DIR=$DRILL_DIR/backup
    MEDIA_DIR=$DRILL_DIR/target-media
    [[ ! -L "$STAMP_DIR" && ! -e "$MEDIA_DIR" && ! -L "$MEDIA_DIR" ]] || {
        echo "ERROR: expected a private backup and a new drill target media directory" >&2
        exit 1
    }
else
    STAMP_DIR=${1:?usage: restore.sh /var/backups/ichat/<STAMP>}
    ENV_FILE=${RESTORE_ENV_FILE:-/opt/ichat/.env}
    MEDIA_DIR=${ICHAT_MEDIA_DIR:-/var/lib/ichat/media}
    SKIP_SERVICE=${ICHAT_SKIP_SERVICE:-0}
    if [[ "$SKIP_SERVICE" == 1 ]]; then
        CONFIG_PATH=$(realpath -m -- "$ENV_FILE")
        MEDIA_PATH=$(realpath -m -- "$MEDIA_DIR")
        PROD_CONFIG=$(realpath -m -- /opt/ichat/.env)
        PROD_MEDIA=$(realpath -m -- /var/lib/ichat/media)
        if [[ "$CONFIG_PATH" == "$PROD_CONFIG" || "$MEDIA_PATH" == "$PROD_MEDIA" ||
              "$MEDIA_PATH" == "$PROD_MEDIA/"* || "$PROD_MEDIA" == "${MEDIA_PATH%/}/"* ]]; then
            echo "ERROR: skipping the service requires an isolated env file and media root" >&2
            exit 1
        fi
    fi
    set -a; source "$ENV_FILE"; set +a
    DB_URL=${ICHAT_DB_URL:-${DATABASE_URL:?DATABASE_URL not set}}
    case "$DB_URL" in postgres://*|postgresql://*) ;; *)
        echo "ERROR: restore expects a PostgreSQL URL" >&2; exit 1 ;;
    esac
    DB_ARGS=(--dbname "$DB_URL")
fi
[[ -d "$STAMP_DIR" ]] || { echo "ERROR: backup dir not found: $STAMP_DIR" >&2; exit 1; }

echo "==> verifying checksums"
(cd "$STAMP_DIR" && sha256sum -c SHA256SUMS)

if [[ "$DRILL" == 0 ]]; then
    DB_NAME=$(psql -X -At --set ON_ERROR_STOP=1 "${DB_ARGS[@]}" -c 'SELECT current_database()')
    echo "==> target database: $DB_NAME"
    read -r -p "Type the database name to confirm restore: " confirm
    [[ "$confirm" == "$DB_NAME" ]] || { echo "aborted"; exit 1; }
fi

MEDIA_DIR=${MEDIA_DIR%/}
[[ -n "$MEDIA_DIR" ]] || { echo "ERROR: invalid media root" >&2; exit 1; }
mkdir -p -- "$(dirname -- "$MEDIA_DIR")"
STAGED_MEDIA=$(mktemp -d -- "$MEDIA_DIR.restore-XXXXXX")
trap 'if [[ -n "$STAGED_MEDIA" ]]; then rm -rf -- "$STAGED_MEDIA"; fi' EXIT
echo "==> staging media archive"
tar -C "$STAGED_MEDIA" -xzf "$STAMP_DIR/media.tar.gz"
PREVIOUS_MEDIA=$MEDIA_DIR.pre-restore-$(date -u +%Y%m%dT%H%M%SZ)
if [[ -e "$PREVIOUS_MEDIA" || -L "$PREVIOUS_MEDIA" ]]; then
    echo "ERROR: media rollback path already exists: $PREVIOUS_MEDIA" >&2
    exit 1
fi

if [[ "$SKIP_SERVICE" != 1 ]]; then
    echo "==> stopping app service"
    systemctl stop ichat.service
fi

echo "==> restoring database"
if [[ "$DRILL" == 0 ]]; then
    psql -X --set ON_ERROR_STOP=1 "${DB_ARGS[@]}" -c \
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();'
fi
psql -X --set ON_ERROR_STOP=1 --single-transaction "${DB_ARGS[@]}" \
    -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' --file "$STAMP_DIR/db.sql"

echo "==> restoring media (existing media/ is moved aside)"
if [[ -e "$MEDIA_DIR" || -L "$MEDIA_DIR" ]]; then
    mv -T -- "$MEDIA_DIR" "$PREVIOUS_MEDIA"
fi
if ! mv -T -- "$STAGED_MEDIA" "$MEDIA_DIR"; then
    if [[ -e "$PREVIOUS_MEDIA" || -L "$PREVIOUS_MEDIA" ]]; then
        mv -T -- "$PREVIOUS_MEDIA" "$MEDIA_DIR" || echo "ERROR: previous media remains at $PREVIOUS_MEDIA" >&2
    fi
    exit 1
fi
STAGED_MEDIA=

if [[ "$SKIP_SERVICE" == 1 ]]; then
    echo "==> Restore OK; verify data and service readiness"
    exit 0
fi

echo "==> starting app service and probing"
systemctl start ichat.service
ALLOWED_HOST=${DJANGO_ALLOWED_HOSTS%%,*}
BODY=""
for i in $(seq 1 30); do
    BODY=$(curl -fkS --max-time 5 \
        -H "Host: $ALLOWED_HOST" \
        https://127.0.0.1:8443/health/ready/ 2>/dev/null || true)
    if [[ "$BODY" == *'"status": "ok"'* ]]; then
        echo "==> Restore OK (readiness: db+cache ok)"
        exit 0
    fi
    sleep 1
done
echo "ERROR: readiness probe failed after restore (last body: ${BODY:-none})" >&2
exit 1
