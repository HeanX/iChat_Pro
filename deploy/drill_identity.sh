# Loaded by backup.sh and restore.sh only for the private fixture drill.
require_drill_database() {
    local work_dir=$1 expected_db=$2 actual_id
    DRILL_DIR=$(cd -- "$work_dir" && pwd -P) || return 1
    if [[ "${DRILL_DIR##*/}" != ichat-drill-* || ! -f "$DRILL_DIR/cluster/PG_VERSION" ||
          ! -f "$DRILL_DIR/identity" || -L "$DRILL_DIR/identity" ]]; then
        echo "ERROR: expected a private restore drill workspace" >&2
        return 1
    fi
    read -r DRILL_ID < "$DRILL_DIR/identity" || return 1
    if [[ ! "$DRILL_ID" =~ ^[0-9a-f]{64}$ ||
          "${PGDATABASE:-}" != "$expected_db" || "${PGUSER:-}" != "$expected_db" ||
          ! "${PGPORT:-}" =~ ^[0-9]{1,5}$ || -z "${PGPASSWORD:-}" ||
          -n "${PGOPTIONS:-}${PGSERVICE:-}${PGHOSTADDR:-}" ]]; then
        echo "ERROR: invalid restore drill connection configuration" >&2
        return 1
    fi
    if [[ "${PGHOST:-}" != "$DRILL_DIR/socket" &&
          ! ( "$OSTYPE" == msys && "${PGHOST:-}" == 127.0.0.1 ) ]]; then
        echo "ERROR: restore drill requires a private local PostgreSQL endpoint" >&2
        return 1
    fi

    actual_id=$(psql -X -w -At --set ON_ERROR_STOP=1 <<'SQL'
SELECT current_setting('ichat.drill_id', true)
FROM pg_database AS d JOIN pg_roles AS r ON r.oid = d.datdba
WHERE d.datname = current_database() AND r.rolname = current_user
    AND session_user = current_user AND NOT r.rolsuper AND NOT r.rolcreatedb
    AND NOT r.rolcreaterole AND NOT r.rolreplication AND NOT r.rolbypassrls;
SQL
    ) || return 1
    if [[ "$actual_id" != "$DRILL_ID" ]]; then
        echo "ERROR: PostgreSQL did not confirm the restore drill database identity" >&2
        return 1
    fi
}
