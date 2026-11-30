#!/usr/bin/env bash
# Resource / certificate / readiness monitoring for iChat Pro
# (P4 T12 / Issue #139). Designed for the shared t3.small (1.9 GiB) host where
# Xray already occupies 443 and Prometheus/Grafana would be too heavy: one
# script, run from cron, that checks the four things the acceptance criteria
# name and notifies through a webhook when a threshold is crossed.
#
#   能发现服务、资源、证书和关键错误状态
#       服务  — /health/ready/ consecutive failures
#       资源  — PostgreSQL disk usage + connection count, Redis memory
#       证书  — remaining validity of the installed certificate
#       错误  — journalctl -u ichat error-level entries in the last window
#
# A check that CANNOT RUN (tool missing, auth rejected, state unwritable) is
# itself alerted on and makes the run exit 1: "cannot observe" must never be
# indistinguishable from "everything is fine".
#
# State is kept in /var/lib/ichat/monitor so "consecutive failures" survives
# across runs. Never alert on a single failed probe: a 30-second deploy
# restart would page nobody.
#
# Usage:
#   sudo /opt/ichat/repo/deploy/monitor.sh                 # from cron
#   ICHAT_ALERT_TEST=1 /opt/ichat/repo/deploy/monitor.sh   # send a test alert
#
# Cron (root):
#   */5 * * * * /opt/ichat/repo/deploy/monitor.sh >> /var/log/ichat-monitor.log 2>&1
#
# Configuration (in /opt/ichat/.env):
#   ICHAT_ALERT_WEBHOOK    https://hooks… (Slack/Discord/generic). Without it
#                          alerts only reach stderr and syslog — that is a
#                          degraded mode, not a silent one.
#   ICHAT_ALERT_MIN_SECS   minimum seconds between two alerts for the same key
#                          (default 1800) — no alert storms.
#   ICHAT_DISK_PCT         alert when the data volume exceeds this percent
#                          (default 85)
#   ICHAT_PG_MAX_CONN      alert when pg connection count reaches this
#                          (default 40)
#   ICHAT_REDIS_MAX_MB     alert when used_memory reaches this many MiB
#                          (default 512)
#   REDIS_URL              Redis instance used by Django (required for INFO).
#   ICHAT_READY_MAX_FAILS  consecutive readiness failures before alerting
#                          (default 3)
#   ICHAT_CERT_MIN_DAYS    alert when the TLS cert expires within this many
#                          days (default 14)
#   ICHAT_BASE_URL         readiness probe origin (default https://127.0.0.1:8443)
#   ICHAT_DB_URL           PostgreSQL URL for the pg-conn check; falls back to
#                          DATABASE_URL in $ENV_FILE. The password is passed to
#                          libpq through PGPASSWORD, never through argv, so it
#                          is invisible in `ps`.
#
# Red lines honoured: reads only — no service is restarted, no port is
# touched, nothing under /etc/x-ui, and no secret (DB password, cookie,
# payload) is ever included in an alert message.
set -uo pipefail

DEPLOY_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd) || exit 1
ENV_FILE=${ICHAT_ENV_FILE:-/opt/ichat/.env}
STATE_DIR=${ICHAT_MONITOR_STATE:-/var/lib/ichat/monitor}

# Configured from $ENV_FILE as well as the process environment (see below).
# HEALTH_URL is derived from ICHAT_BASE_URL only *after* the file is read:
# assigning it here made the documented ICHAT_BASE_URL in .env a no-op
# (review finding OPS-05).

# Keys the runbook documents as living in /opt/ichat/.env. The file is PARSED
# with this whitelist, never `source`d: .env carries DB credentials that must
# not leak into every child process of a monitor run, and an unlucky or
# hostile line must not be able to execute (review finding OPS-05).
#
# Precedence is caller environment > .env > default. Only names in this list
# are accepted; everything else in the file is ignored, which is why the list
# has to stay in step with the "Configuration" block above and with runbook
# §3b — a threshold that is documented but not listed here silently reverts to
# its default.
ENV_FILE_KEYS=(
    ICHAT_ALERT_WEBHOOK
    ICHAT_ALERT_MIN_SECS
    ICHAT_ALERT_TEST
    ICHAT_BASE_URL
    ICHAT_CERT_MIN_DAYS
    ICHAT_DB_URL
    ICHAT_DISK_PCT
    ICHAT_PG_MAX_CONN
    ICHAT_READY_MAX_FAILS
    ICHAT_REDIS_MAX_MB
    ICHAT_SERVICE_NAME
    DJANGO_ALLOWED_HOSTS
    DATABASE_URL
    REDIS_URL
)

# Load one whitelisted key. Assigns by reference (printf -v) rather than
# exporting, so the value reaches the variables the script uses instead of
# every unrelated child process.
#
# Supported monitor assignments (review finding F-05):
#   KEY=value
#   KEY="value"           -> the quotes are stripped, value taken literally
#   KEY='value'           -> same, with no expansion of any kind
#   KEY=value  # comment  -> the comment is stripped ONLY when preceded by
#                            whitespace and outside quotes.
#                            A "#" inside the value is otherwise literal.
# Nothing is evaluated: the result is assigned with printf -v, never passed to
# eval, so a hostile line stays data.
strip_env_value() {  # strip_env_value <raw> -> cleaned value on stdout
    local value=$1
    # Trailing comment: whitespace + '#' outside quotes.
    local out='' c quote='' i
    for (( i = 0; i < ${#value}; i++ )); do
        c=${value:i:1}
        if [[ -n "$quote" ]]; then
            [[ "$c" == "$quote" ]] && quote=''
            out+=$c
            continue
        fi
        case "$c" in
            '"'|"'") quote=$c; out+=$c ;;
            '#')
                # A '#' preceded by whitespace starts a comment; a '#' glued to
                # a value (pa#ssword) is data.
                if [[ -z "$out" || "$out" == *[[:space:]] ]]; then
                    break
                fi
                out+=$c
                ;;
            *) out+=$c ;;
        esac
    done
    value=$out
    # Trim surrounding whitespace, then one layer of matching quotes.
    value=${value#"${value%%[![:space:]]*}"}
    value=${value%"${value##*[![:space:]]}"}
    if [[ ${#value} -ge 2 ]]; then
        if [[ "$value" == \"*\" || "$value" == \'*\' ]]; then
            value=${value:1:${#value}-2}
        fi
    fi
    printf '%s' "$value"
}

load_env_file() {
    local file=$1 line key value allowed
    local -A caller_keys=()
    [[ -f "$file" && -r "$file" ]] || return 1
    for key in "${ENV_FILE_KEYS[@]}"; do
        [[ -v $key ]] && caller_keys[$key]=1
    done
    while IFS= read -r line || [[ -n "$line" ]]; do
        # Skip blanks and whole-line comments.
        [[ "$line" =~ ^[[:space:]]*# ]] && continue
        [[ "$line" == *=* ]] || continue
        key=${line%%=*}
        value=${line#*=}
        key=${key#"${key%%[![:space:]]*}"}    # ltrim
        key=${key%"${key##*[![:space:]]}"}    # rtrim
        # A .env edited on Windows has CRLF endings; the CR would otherwise
        # ride along on the value and make every numeric threshold fail its
        # ^[0-9]+$ check, silently reverting to the default.
        value=${value%$'\r'}
        # Strip quotes and trailing comments (see strip_env_value).
        value=$(strip_env_value "$value")
        for allowed in "${ENV_FILE_KEYS[@]}"; do
            if [[ "$key" == "$allowed" ]]; then
                # The caller's environment wins over the file.
                if [[ -z "${caller_keys[$key]:-}" ]]; then
                    printf -v "$key" '%s' "$value"
                fi
                break
            fi
        done
    done < "$file"
}
ENV_LOADED=1
load_env_file "$ENV_FILE" || ENV_LOADED=0

# The origin the readiness probe dials: the caller's environment, else
# ICHAT_BASE_URL from .env, else the production front door.
HEALTH_URL=${HEALTH_URL:-${ICHAT_BASE_URL:-https://127.0.0.1:8443}}

ALLOWED_HOST=${DJANGO_ALLOWED_HOSTS:-}
HOST_HEADER=()
ALLOWED_HOST=${ALLOWED_HOST%%,*}
ALLOWED_HOST=${ALLOWED_HOST#"${ALLOWED_HOST%%[![:space:]]*}"}
ALLOWED_HOST=${ALLOWED_HOST%"${ALLOWED_HOST##*[![:space:]]}"}
[[ -n "$ALLOWED_HOST" ]] && HOST_HEADER=(-H "Host: $ALLOWED_HOST")

# Paths are injectable so the checks can be exercised off-host (tests); the
# defaults are the production locations. The unit name follows the same
# staging overrides deploy.sh uses, so a staging monitor watches
# ichat-staging.service rather than production's log.
PG_DATA_DIR=${ICHAT_PG_DATA_DIR:-/var/lib/postgresql}
LETLS_DIR=${ICHAT_LETLS_DIR:-/etc/letsencrypt/live}
JOURNAL_UNIT=${ICHAT_SERVICE_NAME:-ichat}

STATE_WRITABLE=1

log()  { printf '[monitor] %s\n' "$*"; }
err()  { printf '[monitor] %s\n' "$*" >&2; }

# Checks that could not run are collected here; the run finishes with a
# dedicated alert and exit 1 (see run() at the bottom).
CHECK_FAILURES=()
check_failed() {  # check_failed <check-name> <reason>
    CHECK_FAILURES+=("$1")
    err "CHECK FAILED: $1 — $2"
}

load_threshold() {  # load_threshold <target> <env-key> <default>
    local target=$1 key=$2 value
    value=${!key:-$3}
    if [[ ! "$value" =~ ^[0-9]{1,9}$ ]]; then
        check_failed "config" "$key must be an unsigned decimal integer"
        return 1
    fi
    printf -v "$target" '%s' "$((10#$value))"
}

# The virtualenv is preferred on the host. On Windows, a python3 PATH alias
# can be installed without a working interpreter.
find_python() {
    local candidate
    for candidate in "${ICHAT_PYTHON:-/opt/ichat/.venv/bin/python}" python3 python; do
        if command -v "$candidate" >/dev/null 2>&1 &&
                "$candidate" -c 'pass' >/dev/null 2>&1; then
            printf '%s' "$candidate"
            return 0
        fi
    done
    return 1
}

# --- state helpers (atomic write, validated read) -------------------------
write_state() {
    (( STATE_WRITABLE )) || return 1
    local tmp
    tmp=$(mktemp -- "$STATE_DIR/.$1.XXXXXX" 2>/dev/null) || return 1
    if ! printf '%s\n' "$2" > "$tmp" ||
            ! mv -fT -- "$tmp" "$STATE_DIR/$1" 2>/dev/null; then
        rm -f -- "$tmp"
        return 1
    fi
}

read_state() {
    local value
    if [[ -f "$STATE_DIR/$1" ]] &&
            IFS= read -r value < "$STATE_DIR/$1"; then
        value=${value%$'\r'}
        if [[ "$value" =~ ^[0-9]{1,18}$ ]]; then
            printf '%s' "$((10#$value))"
            return
        fi
    fi
    printf '%s' "$2"
}

# --- alert plumbing -------------------------------------------------------
json_escape() {  # message -> JSON string body (no control characters survive)
    local s=$1
    s=${s//\\/\\\\}
    s=${s//\"/\\\"}
    s=${s//$'\n'/ }
    s=${s//$'\r'/ }
    s=${s//$'\t'/ }
    printf '%s' "$s"
}

should_alert() {  # rate-limit check only; stamping happens after delivery
    local key=$1 last=0
    last=$(read_state "last-alert-$key" 0)
    (( NOW - last >= MIN_ALERT_SECS ))
}

send_alert() {
    local key=$1 message=$2 state_key=${3:-$1} status url
    if [[ "${ICHAT_ALERT_TEST:-0}" != "1" ]] && ! should_alert "$state_key"; then
        log "alert suppressed (rate limit): $key — $message"
        return 0
    fi
    err "ALERT [$key] $message"
    logger -t ichat-monitor "ALERT [$key] $message" 2>/dev/null || true
    if [[ -n "${ICHAT_ALERT_WEBHOOK:-}" ]]; then
        if [[ ! "$ICHAT_ALERT_WEBHOOK" =~ ^https?://[^[:space:][:cntrl:]]+$ ]]; then
            err "webhook URL is invalid for $key"
            ALERT_FAILED=1
            return 1
        fi
        # A webhook URL commonly contains an authentication token.
        url=${ICHAT_ALERT_WEBHOOK//\\/\\\\}
        url=${url//\"/\\\"}
        if ! status=$(printf 'url = "%s"\n' "$url" |
                curl -q -fsS --config - --max-time 10 --proto '=http,https' \
                -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
                -d "{\"text\":\"[ichat $key] $(json_escape "$message")\"}" 2>/dev/null) ||
                [[ "$status" != 2[0-9][0-9] ]]; then
            err "webhook delivery failed for $key"
            ALERT_FAILED=1
            return 1
        fi
    else
        err "no ICHAT_ALERT_WEBHOOK configured; alert only logged"
        [[ "${ICHAT_ALERT_TEST:-0}" != "1" ]] || return 1
    fi
    if [[ "${ICHAT_ALERT_TEST:-0}" != "1" ]] && ! write_state "last-alert-$state_key" "$NOW"; then
        check_failed "state" "could not persist alert rate limit for $key"
    fi
}

# --- 1. readiness (service up) -------------------------------------------
check_readiness() {
    command -v curl >/dev/null 2>&1 && [[ -n "$PYTHON_BIN" ]] || {
        check_failed "ready" "curl and Python are required for the readiness probe"
        return
    }
    local response code fails had
    if response=$(curl -q -ksS --max-time 10 --proto '=http,https' --noproxy '*' \
            "${HOST_HEADER[@]}" -w '\n%{http_code}' -- "${HEALTH_URL%/}/health/ready/" 2>/dev/null); then
        code=${response##*$'\n'}
        if [[ "$code" == "200" ]] && printf '%s' "${response%$'\n'*}" |
                "$PYTHON_BIN" -c 'import json, sys; sys.exit(json.load(sys.stdin)["status"] != "ok")' 2>/dev/null; then
            had=$(read_state "ready-fails" 0)
            if ! write_state "ready-fails" 0; then
                check_failed "ready" "state dir $STATE_DIR or counter is not writable"
                return
            fi
            if (( had >= READY_MAX_FAILS )); then
                log "readiness recovered after $had failed probe(s)"
            fi
            return
        fi
    else
        code=000
    fi
    [[ "$code" =~ ^[0-9]{3}$ ]] || code=000
    fails=$(( $(read_state "ready-fails" 0) + 1 ))
    if ! write_state "ready-fails" "$fails"; then
        check_failed "ready" "state dir $STATE_DIR or counter is not writable"
        return
    fi
    log "readiness check $fails/$READY_MAX_FAILS failed (http=$code)"
    if (( fails >= READY_MAX_FAILS )); then
        send_alert "ready" "readiness failed $fails consecutive probes (http=$code); service degraded"
    fi
}

# --- 2. PostgreSQL: disk + connections ------------------------------------
check_disk() {
    if [[ ! -d "$PG_DATA_DIR" ]]; then
        check_failed "disk" "PostgreSQL data directory does not exist: $PG_DATA_DIR"
        return
    fi
    local usage pct mount
    if ! usage=$(LC_ALL=C df -P -- "$PG_DATA_DIR" 2>/dev/null |
            awk 'NR==2 { print $5; print $6 }'); then
        check_failed "disk" "could not read usage for $PG_DATA_DIR"
        return
    fi
    pct=${usage%%$'\n'*}
    pct=${pct%\%}
    mount=${usage#*$'\n'}
    if [[ ! "$pct" =~ ^[0-9]{1,9}$ ]]; then
        check_failed "disk" "could not read usage for $PG_DATA_DIR"
        return
    fi
    if (( 10#$pct >= DISK_PCT )); then
        send_alert "disk" "disk usage at ${pct}% (>= ${DISK_PCT}%) on $mount"
    else
        log "disk: ${pct}% (ok)"
    fi
}

# Parse the URL from stdin. psql receives the password in its environment;
# neither an argv recorder nor an error message sees the URL or password.
check_pg_connections() {
    local client=${ICHAT_PSQL:-psql}
    command -v "$client" >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 || {
        check_failed "pg-conn" "psql and timeout are required"
        return
    }
    local parsed count
    local -a target
    if [[ -z "$PYTHON_BIN" ]] || ! parsed=$(
        printf '%s' "${ICHAT_DB_URL:-${DATABASE_URL:-}}" |
            "$PYTHON_BIN" "$DEPLOY_DIR/ops_urls.py" postgres 2>/dev/null
    ); then
        check_failed "pg-conn" "no usable DATABASE_URL (postgres://) in $ENV_FILE; cannot authenticate (peer auth as root does not map to the ichat role)"
        return
    fi
    mapfile -t target <<< "$parsed"
    if ! count=$(
        unset PGHOSTADDR PGSERVICE PGOPTIONS
        PGHOST="${target[0]}" PGPORT="${target[1]}" PGUSER="${target[2]}" \
            PGPASSWORD="${target[3]}" PGDATABASE="${target[4]}" PGSSLMODE="${target[5]}" \
            PGCONNECT_TIMEOUT=10 timeout 15 "$client" -X -w -qAt \
            -c 'SELECT count(*) FROM pg_stat_activity;' 2>/dev/null
    ) || [[ ! "$count" =~ ^[0-9]{1,9}$ ]]; then
        check_failed "pg-conn" "connection query failed (check credentials / pg_hba)"
        return
    fi
    if (( 10#$count >= PG_MAX_CONN )); then
        send_alert "pg-conn" "PostgreSQL connections at $count (>= $PG_MAX_CONN)"
    else
        log "pg connections: $count (ok)"
    fi
}

# --- 3. Redis memory -----------------------------------------------------
check_redis() {
    local client=${ICHAT_REDIS_CLI:-redis-cli}
    command -v "$client" >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 || {
        check_failed "redis-mem" "redis-cli and timeout are required"
        return
    }
    local parsed used_mb
    local -a target
    if [[ -z "$PYTHON_BIN" ]] || ! parsed=$(printf '%s' "${REDIS_URL:-}" |
            "$PYTHON_BIN" "$DEPLOY_DIR/ops_urls.py" redis 2>/dev/null); then
        check_failed "redis-mem" "missing or unsupported REDIS_URL"
        return
    fi
    mapfile -t target <<< "$parsed"
    if ! used_mb=$(
        unset REDISCLI_AUTH
        [[ -z "${target[0]}" ]] || export REDISCLI_AUTH="${target[0]}"
        timeout 15 "$client" "${target[@]:1}" --raw info memory 2>/dev/null |
            awk -F: '/^used_memory:[0-9]+\r?$/ {printf "%d\n", $2/1048576}'
    ) || [[ ! "$used_mb" =~ ^[0-9]{1,9}$ ]]; then
        check_failed "redis-mem" "could not read used_memory"
        return
    fi
    if (( 10#$used_mb >= REDIS_MAX_MB )); then
        send_alert "redis-mem" "Redis used_memory ${used_mb}MB (>= ${REDIS_MAX_MB}MB)"
    else
        log "redis memory: ${used_mb}MB (ok)"
    fi
}

# --- 4. certificate expiry ------------------------------------------------
# certbot renew --dry-run hits the Let's Encrypt staging endpoint and is rate
# limited; instead read the expiry certbot already knows and alert when the
# renewal window is being missed (default renew happens at <30 days).
check_certificate() {
    local cert_dir result expiry days_left lineage
    local found=0
    for cert_dir in "$LETLS_DIR"/*/; do
        [[ -d "$cert_dir" ]] || continue
        found=1
        if ! result=$(LC_ALL=C timeout 15 openssl x509 -enddate -noout -in "${cert_dir}cert.pem" 2>/dev/null) ||
                [[ "$result" != notAfter=* ]] ||
                ! expiry=$(LC_ALL=C date -u -d "${result#notAfter=}" +%s 2>/dev/null) ||
                [[ ! "$expiry" =~ ^-?[0-9]{1,18}$ ]]; then
            check_failed "cert" "could not read expiry from ${cert_dir}cert.pem"
            continue
        fi
        days_left=$(( (expiry - NOW) / 86400 ))
        lineage=${cert_dir%/}
        lineage=${lineage##*/}
        if (( expiry - NOW < CERT_MIN_DAYS * 86400 )); then
            send_alert "cert" "TLS cert ${cert_dir} expires in ${days_left} day(s) (< $CERT_MIN_DAYS); check /var/log/letsencrypt/letsencrypt.log" "cert-$lineage"
        else
            log "cert: ${cert_dir} expires in ${days_left} days (ok)"
        fi
    done
    if (( ! found )); then
        check_failed "cert" "no certificate directory under $LETLS_DIR"
    fi
}

# --- 5. application error log --------------------------------------------
check_journal_errors() {
    local out entry rc=0 count=0
    out=$(LC_ALL=C timeout 15 journalctl -u "$JOURNAL_UNIT" --since "-10 min" -p err \
        --no-pager --output=json 2>&1) || rc=$?
    if (( rc != 0 )); then
        check_failed "journal" "journalctl -u $JOURNAL_UNIT exited $rc"
        return
    fi
    # JSON emits one line per entry, including messages with embedded newlines.
    # A diagnostic may accompany a successful journalctl exit; do not count
    # it as an entry or treat an inaccessible journal as empty.
    while IFS= read -r entry; do
        [[ -z "$entry" || "$entry" == '-- No entries --' ]] && continue
        if [[ "$entry" != \{*\} ]]; then
            check_failed "journal" "journalctl -u $JOURNAL_UNIT returned unexpected output"
            return
        fi
        count=$((count + 1))
    done <<< "$out"
    if (( count >= 10 )); then
        send_alert "journal" "$count error-level $JOURNAL_UNIT journal entries in the last 10 min (threshold 10)"
    else
        log "journal errors (10 min): $count (ok)"
    fi
}

# --- run -------------------------------------------------------------------
ALERT_FAILED=0
if [[ "${ICHAT_ALERT_TEST:-0}" == "1" ]]; then
    send_alert "test" "monitor test alert ($(date -u +%FT%TZ))"
    exit $?
fi

MIN_ALERT_SECS=1800
load_threshold MIN_ALERT_SECS ICHAT_ALERT_MIN_SECS 1800
load_threshold DISK_PCT ICHAT_DISK_PCT 85
load_threshold PG_MAX_CONN ICHAT_PG_MAX_CONN 40
load_threshold REDIS_MAX_MB ICHAT_REDIS_MAX_MB 512
load_threshold READY_MAX_FAILS ICHAT_READY_MAX_FAILS 3
load_threshold CERT_MIN_DAYS ICHAT_CERT_MIN_DAYS 14
if [[ ! "$HEALTH_URL" =~ ^https?://[^/?#[:space:]]+/?$ || "$ALLOWED_HOST" =~ [[:cntrl:]] ]]; then
    check_failed "config" "invalid readiness origin or Host header"
fi
if (( ! ENV_LOADED )); then
    check_failed "config" "cannot read $ENV_FILE"
fi
if ! NOW=$(date -u +%s) || [[ ! "$NOW" =~ ^[0-9]{1,18}$ ]]; then
    err "CHECK FAILED: clock — could not read the current time"
    exit 1
fi
if ! mkdir -p -- "$STATE_DIR" 2>/dev/null || [[ ! -d "$STATE_DIR" || ! -w "$STATE_DIR" ]]; then
    STATE_WRITABLE=0
fi
if (( ${#CHECK_FAILURES[@]} == 0 )); then
    PYTHON_BIN=$(find_python) || PYTHON_BIN=""
    check_readiness
    check_disk
    check_pg_connections
    check_redis
    check_certificate
    check_journal_errors
fi

if (( ${#CHECK_FAILURES[@]} > 0 )); then
    # Partial observability is a condition in its own right: the states these
    # checks cover are currently unmonitored. Rate limited like every alert.
    send_alert "monitor" "monitor checks could not run: ${CHECK_FAILURES[*]} — these states are UNMONITORED until fixed"
    log "checks finished WITH FAILURES: ${CHECK_FAILURES[*]}"
    exit 1
fi

(( ! ALERT_FAILED )) || exit 1
log "checks complete"
exit 0
