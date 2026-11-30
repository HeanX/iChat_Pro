#!/usr/bin/env bash
# Backup PostgreSQL + persisted media. Run as root (e.g. daily via cron).
# Usage: sudo ./backup.sh [backup_dir]
# The private fixture drill uses --drill <workspace>.
set -euo pipefail

KEEP_DAYS=14
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DRILL=0
DB_ARGS=()
if [[ "${1:-}" == --drill ]]; then
    [[ $# == 2 ]] || { echo "usage: backup.sh --drill <workspace>" >&2; exit 2; }
    SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
    source "$SCRIPT_DIR/drill_identity.sh"
    require_drill_database "$2" ichat_drill_source
    DRILL=1
    MEDIA_DIR=$DRILL_DIR/source-media
    DEST=$DRILL_DIR/backup
    REPO_DIR=$(cd -- "$SCRIPT_DIR/.." && pwd -P)
    [[ -d "$MEDIA_DIR" && ! -L "$MEDIA_DIR" && ! -e "$DEST" && ! -L "$DEST" ]] || {
        echo "ERROR: expected private source media and a new drill backup directory" >&2
        exit 1
    }
else
    APP_DIR=/opt/ichat
    REPO_DIR=$APP_DIR/repo
    MEDIA_DIR=/var/lib/ichat/media
    BACKUP_ROOT=${1:-/var/backups/ichat}
    DEST=$BACKUP_ROOT/$STAMP
    set -a; source "$APP_DIR/.env"; set +a
    DB_URL=${DATABASE_URL:?DATABASE_URL not set}
    case "$DB_URL" in postgres://*|postgresql://*) ;; *)
        echo "ERROR: backup expects a PostgreSQL URL" >&2; exit 1 ;;
    esac
    DB_ARGS=(--dbname "$DB_URL")
fi

if [[ "$DRILL" == 1 ]]; then
    (umask 077; mkdir -- "$DEST")
else
    install -d -m 700 "$DEST"
fi

echo "==> pg_dump"
pg_dump -w --no-owner --no-privileges --file "$DEST/db.sql" "${DB_ARGS[@]}"

echo "==> media archive (avatars + encrypted uploads)"
# Archive the CONTENTS of MEDIA_ROOT (paths relative to it), so restore is
# independent of where the media root lives (persistent volume vs drill dir).
# NOTE: archive layout changed 2026-10-01; backups taken before this date
# carry a parent-dir prefix and need manual extraction.
tar -C "$MEDIA_DIR" -czf "$DEST/media.tar.gz" .

# Checksum with RELATIVE names so a copied/moved backup directory can be
# verified on its own (absolute paths would keep validating the original
# files instead of the copy).
(
    cd "$DEST"
    sha256sum db.sql media.tar.gz > SHA256SUMS
)
printf 'commit=%s\ncreated=%s\n' \
    "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || echo unknown)" \
    "$STAMP" > "$DEST/META"

if [[ "$DRILL" == 0 ]]; then
    echo "==> pruning backups older than $KEEP_DAYS days"
    find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -mtime "+$KEEP_DAYS" -exec rm -rf {} +
fi

echo "==> Backup complete: $DEST"
ls -lh "$DEST"
