"""Check the configuration and optional host evidence for staging isolation."""

import argparse
import hashlib
import ipaddress
import os
import re
import shlex
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

DEPLOY_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY_DIR))
from ops_urls import postgres_target, redis_target

FILE_MAIL_BACKEND = "django.core.mail.backends.filebased.EmailBackend"
SAFE_MAIL_BACKENDS = {
    FILE_MAIL_BACKEND,
    "django.core.mail.backends.dummy.EmailBackend",
    "django.core.mail.backends.locmem.EmailBackend",
}

DEPLOY_IDENTITY_KEYS = {
    "ICHAT_APP_DIR", "ICHAT_PROD_APP_DIR", "ICHAT_SERVICE_NAME",
    "ICHAT_SERVICE_USER", "ICHAT_MEDIA_DIR", "ICHAT_TLS_PORT", "ICHAT_HTTP_PORT",
    "ICHAT_READY_ORIGIN", "ICHAT_LOOPBACK_ORIGIN", "ICHAT_DEPLOYER",
    "ICHAT_APPROVAL", "ICHAT_REQUIRE_APPROVAL", "ICHAT_SKIP_SMOKE",
}
RUNTIME_KEYS = ("User", "Group", "WorkingDirectory", "ExecStart")
SYSTEMD_KEYS = ("Id", "LoadState", "NeedDaemonReload", "EnvironmentFiles",
                "UnsetEnvironment", *RUNTIME_KEYS)


def env_file(path):
    """Read single-line EnvironmentFile assignments without evaluating them."""
    values = {}
    for number, line in enumerate(path.read_text(encoding="utf-8").split("\n"), 1):
        line = line.strip(" \t\r")
        if not line or line.startswith(("#", ";")) or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.rstrip(" \t"), value.strip(" \t")
        if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", key) or "\0" in line:
            raise ValueError(number)
        # Quoted single-line values and literal unquoted values are enough
        # for the shipped templates. Decline ambiguous shell continuations.
        if value.startswith(("'", '"')):
            quote = value[0]
            if len(value) < 2 or value[-1] != quote or quote in value[1:-1]:
                raise ValueError(number)
            value = value[1:-1]
            if quote == '"' and "\\" in value:
                raise ValueError(number)
        elif "\\" in value:
            raise ValueError(number)
        values[key] = value  # systemd uses the last assignment
    return values


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:16]


def absolute_path(value):
    if not value or not (value.startswith("/") or Path(value).is_absolute()):
        raise ValueError("expected an absolute path")
    return Path(value).resolve(strict=False)


def overlaps(left, right):
    return left == right or left in right.parents or right in left.parents


def origin(value):
    parts = urlsplit(value)
    if (parts.scheme not in {"http", "https"} or not parts.hostname
            or "*" in parts.netloc or parts.username is not None
            or parts.path or parts.query or parts.fragment):
        raise ValueError("expected an explicit origin")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return parts.scheme, parts.hostname, port


def origins(value):
    values = {origin(item.strip()) for item in value.split(",") if item.strip()}
    if not values:
        raise ValueError("missing origins")
    return values


@dataclass(frozen=True)
class Runtime:
    name: str
    user: str
    group: str
    workdir: Path
    envfile: Path
    binary: Path
    port: int

    @classmethod
    def from_fields(cls, name, fields, environment_key):
        env_arguments = shlex.split(fields[environment_key])
        argv = shlex.split(fields["ExecStart"])
        if (len(env_arguments) != 1 or "%" in env_arguments[0]
                or not argv or Path(argv[0]).name != "daphne"):
            raise ValueError("expected a single environment file and Daphne command")
        envfile = absolute_path(env_arguments[0])
        binary = absolute_path(argv[0])
        user, group = fields["User"], fields["Group"]
        if not user or not group or {user, group} & {"root", "0"}:
            raise ValueError("expected an explicit unprivileged user and group")
        bind = option(argv, "-b", "--bind")
        port = int(option(argv, "-p", "--port"))
        if not ipaddress.ip_address(bind.strip("[]")).is_loopback or not 1 <= port <= 65535:
            raise ValueError("expected a valid loopback Daphne listener")
        return cls(name, user, group, absolute_path(fields["WorkingDirectory"]),
                   envfile, binary, port)


def option(argv, short, long):
    values = []
    for index, argument in enumerate(argv[1:], 1):
        if argument in {short, long}:
            values.append(argv[index + 1])
        elif argument.startswith(long + "="):
            values.append(argument.split("=", 1)[1])
    if len(values) != 1:
        raise ValueError("expected a unique Daphne option")
    return values[0]


def unit_file(path):
    keys = {*RUNTIME_KEYS, "EnvironmentFile"}
    fields = {}
    service_section = False
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.endswith("\\"):
            raise ValueError("unit has a continuation")
        if line.startswith("["):
            service_section = line == "[Service]"
        if service_section:
            key, _, value = line.partition("=")
            if key.strip() in keys:
                if key.strip() in fields:
                    raise ValueError("repeated directive")
                fields[key.strip()] = value.strip()
    if path.suffix != ".service":
        raise ValueError("expected a service unit file")
    return Runtime.from_fields(path.name, fields, "EnvironmentFile")


class Check:
    def __init__(self, shell):
        self.shell = shell
        self.failures = 0

    def fail(self, message):
        self.failures += 1
        print(f"  [FAIL] {message}", file=sys.stderr)

    @staticmethod
    def ok(message):
        print(f"  [ OK ] {message}")

    def separated(self, label, prod, staging, *, required=True):
        if required and (not prod or not staging):
            self.fail(f"{label}: missing on one side")
        elif prod and prod == staging:
            self.fail(f"{label}: IDENTICAL to production (value hash {digest(prod)})")
        else:
            self.ok(f"{label} differs from production")

    def parsed(self, label, parser, value):
        try:
            return parser(value)
        except (ValueError, OSError, RuntimeError):
            self.fail(f"{label}: missing, invalid or unsupported")
            return None

    def data_config(self, prod, staging):
        prod_url, stage_url = prod.get("DATABASE_URL"), staging.get("DATABASE_URL")
        self.separated("DATABASE_URL", prod_url, stage_url)
        pg = tuple(self.parsed(f"{side} DATABASE_URL", postgres_target, value)
                   for side, value in (("production", prod_url), ("staging", stage_url)))
        if all(pg):
            self.separated("database role", pg[0].user, pg[1].user)
            self.separated("database password", pg[0].password, pg[1].password)
            if pg[1].database != "ichat_staging" or pg[1].database == pg[0].database:
                self.fail("DATABASE_URL: staging database must use a distinct ichat_staging database")
            elif pg[1].password.startswith("__STAGING_"):
                self.fail("DATABASE_URL: replace the staging password placeholder")
            else:
                self.ok("staging database name is distinct (ichat_staging)")

        prod_url, stage_url = prod.get("REDIS_URL"), staging.get("REDIS_URL")
        if not prod_url or not stage_url:
            self.fail("REDIS_URL missing on one side")
        redis = tuple(self.parsed(f"{side} REDIS_URL", redis_target, value)
                      for side, value in (("production", prod_url), ("staging", stage_url)))
        if all(redis):
            if redis[0].database == redis[1].database:
                self.fail(f"REDIS_URL: both use logical db {redis[0].database}")
            else:
                self.ok(f"Redis logical db differs (prod={redis[0].database} staging={redis[1].database})")
            if redis[0].password and redis[0].password == redis[1].password:
                self.fail("REDIS_URL: production and staging share the Redis password")
        return pg, redis

    def django_config(self, prod, staging):
        secret = staging.get("DJANGO_SECRET_KEY")
        self.separated("DJANGO_SECRET_KEY", prod.get("DJANGO_SECRET_KEY"), secret)
        if secret and secret.startswith("__GENERATE_"):
            self.fail("DJANGO_SECRET_KEY: replace the staging secret placeholder")

        trusted = tuple(self.parsed(f"{side} DJANGO_CSRF_TRUSTED_ORIGINS", origins,
                                    values.get("DJANGO_CSRF_TRUSTED_ORIGINS", ""))
                        for side, values in (("production", prod), ("staging", staging)))
        if all(trusted):
            if trusted[0] & trusted[1]:
                self.fail("DJANGO_CSRF_TRUSTED_ORIGINS: shares an origin with production")
            else:
                self.ok("CSRF origins are disjoint")

        mail = staging.get("DJANGO_EMAIL_BACKEND")
        link = staging.get("DJANGO_EMAIL_LINK_ORIGIN", "").rstrip("/")
        if mail not in SAFE_MAIL_BACKENDS:
            self.fail("DJANGO_EMAIL_BACKEND: staging must use a local mail sink")
        if link or mail == FILE_MAIL_BACKEND:
            staging_link = self.parsed("staging DJANGO_EMAIL_LINK_ORIGIN", origin, link)
            prod_link = prod.get("DJANGO_EMAIL_LINK_ORIGIN", "").rstrip("/")
            if prod_link:
                prod_link = self.parsed("production DJANGO_EMAIL_LINK_ORIGIN", origin, prod_link)
            if staging_link and (not trusted[1] or staging_link not in trusted[1]
                                 or staging_link == prod_link):
                self.fail("DJANGO_EMAIL_LINK_ORIGIN: use a staging-only trusted origin")

        roots = ("DJANGO_STATIC_ROOT", "DJANGO_MEDIA_ROOT")
        prod_keys = (*roots, "DJANGO_EMAIL_FILE_PATH") if prod.get("DJANGO_EMAIL_FILE_PATH") else roots
        stage_keys = (*roots, "DJANGO_EMAIL_FILE_PATH") if mail == FILE_MAIL_BACKEND else roots
        prod_paths = {key: self.parsed(f"production {key}", absolute_path, prod.get(key))
                      for key in prod_keys}
        for key in stage_keys:
            path = self.parsed(f"staging {key}", absolute_path, staging.get(key))
            if path:
                collisions = [other for other, root in prod_paths.items()
                              if root and overlaps(path, root)]
                if collisions:
                    self.fail(f"{key.removeprefix('DJANGO_')} nesting: overlaps production {', '.join(collisions)}")
                elif all(prod_paths.values()):
                    self.ok(f"{key.removeprefix('DJANGO_').removesuffix('_ROOT').lower()} roots are disjoint directories")

        for key in sorted(DEPLOY_IDENTITY_KEYS & staging.keys()):
            self.fail(f"{key}: set deployment identity in the caller environment")

    def run(self, args, *, environment=None, reject_stderr=False):
        # Windows shell fixtures are executable shell files without a suffix.
        command = args
        if os.name == "nt":
            command = [self.shell, "-c", 'exec "$@"', "ichat-isolation", *args]
        result = subprocess.run(command, env=environment, capture_output=True,
                                encoding="utf-8", errors="strict", timeout=15)
        if result.returncode != 0 or (reject_stderr and result.stderr.strip()):
            raise ValueError("command failed")
        return result.stdout.strip()

    def systemd(self, name):
        properties = [f"--property={key}" for key in SYSTEMD_KEYS]
        output = self.run(["systemctl", "show", "--no-pager", *properties, name])
        fields = dict(line.split("=", 1) for line in output.splitlines() if "=" in line)
        if (fields.get("LoadState") != "loaded" or fields.get("Id") != name
                or fields.get("NeedDaemonReload") != "no" or fields.get("UnsetEnvironment")):
            raise ValueError("unit missing, stale or overrides its environment")
        envfile = fields["EnvironmentFiles"]
        suffix = " (ignore_errors=no)"
        if not envfile.endswith(suffix):
            raise ValueError("expected a single mandatory environment file")
        fields["EnvironmentFile"] = envfile[:-len(suffix)]
        match = re.fullmatch(r"\{\s*path=([^;]+?)\s*;\s*argv\[\]=([^;]+?)\s*;[^{}]*\}",
                             fields["ExecStart"])
        if not match:
            raise ValueError("expected a single effective ExecStart command")
        fields["ExecStart"] = match[2]
        runtime = Runtime.from_fields(name, fields, "EnvironmentFile")
        if absolute_path(match[1]) != runtime.binary:
            raise ValueError("unexpected effective executable")
        return runtime

    def runtime(self, args):
        runtimes = []
        expected_envs = (args.prod_env, args.staging_env)
        unit_files = (args.prod_unit, args.staging_unit)
        for env, path, name in zip(expected_envs, unit_files,
                                   ("ichat.service", "ichat-staging.service")):
            try:
                runtime = self.systemd(name) if args.check_runtime else unit_file(path)
                if args.check_runtime and runtime.envfile != env.resolve():
                    self.fail(f"{name}: effective EnvironmentFile differs from the inspected file")
            except (ValueError, KeyError, IndexError, OSError, RuntimeError,
                    subprocess.SubprocessError):
                source = "effective systemd unit" if args.check_runtime else "unit file"
                self.fail(f"{name}: {source} identity or Daphne port UNVERIFIED")
                continue
            runtimes.append(runtime)
        if len(runtimes) != 2:
            return
        prod, staging = runtimes
        for label, first, second in (
            ("unit", prod.name, staging.name),
            ("user", prod.user, staging.user),
            ("group", prod.group, staging.group),
            ("environment file", prod.envfile, staging.envfile),
            ("Daphne executable", prod.binary, staging.binary),
            ("Daphne port", prod.port, staging.port),
        ):
            if first == second:
                self.fail(f"staging {label} collides with production")
            else:
                self.ok(f"staging {label} differs from production")
        if overlaps(prod.workdir, staging.workdir):
            self.fail("staging working directory overlaps the production tree")
        else:
            self.ok("staging working directory is disjoint")

    def live_pg(self, target):
        env = os.environ.copy()
        for option in ("PGHOSTADDR", "PGSERVICE", "PGOPTIONS"):
            env.pop(option, None)
        env.update(PGHOST=target.host, PGPORT=str(target.port), PGUSER=target.user,
                   PGPASSWORD=target.password, PGDATABASE=target.database,
                   PGSSLMODE=target.sslmode, PGCONNECT_TIMEOUT="10")
        query = "SELECT session_user, current_user, current_database();"
        client = os.environ.get("ICHAT_PSQL", "psql")
        return self.run([client, "-X", "-w", "-qAt", "-F", "\t", "-c", query],
                        environment=env).split("\t")

    def live_redis(self, target):
        env = os.environ.copy()
        env.pop("REDISCLI_AUTH", None)
        if target.password:
            env["REDISCLI_AUTH"] = target.password
        client = os.environ.get("ICHAT_REDIS_CLI", "redis-cli")
        reply = self.run([client, *target.client_args(), "-n", str(target.database),
                          "--raw", "client", "info"], environment=env,
                         reject_stderr=True)
        fields = re.findall(r"(?<!\S)db=([0-9]+)(?!\S)", reply)
        if len(fields) != 1 or "\n" in reply:
            raise ValueError("missing exact db field")
        return int(fields[0])

    def live_data(self, pg, redis):
        if all(pg):
            try:
                live_pg = [self.live_pg(target) for target in pg]
                if any(len(reply) != 3 for reply in live_pg):
                    raise ValueError("unexpected PostgreSQL result")
                if live_pg[0][1] == live_pg[1][1]:
                    self.fail("live database role: staging authenticates as the production role (IDENTICAL)")
                elif live_pg[0][2] == live_pg[1][2]:
                    self.fail("live database: staging and production connected to the same database name")
                elif any(reply != [target.user, target.user, target.database]
                         for target, reply in zip(pg, live_pg)):
                    self.fail("live database: observed role or database disagrees with DATABASE_URL (UNVERIFIED)")
                else:
                    self.ok("live database role and database name differ")
            except (ValueError, OSError, subprocess.SubprocessError):
                self.fail("live database: psql could not verify role and database name (UNVERIFIED)")
        else:
            self.fail("live database: DATABASE_URL is unusable on one side (UNVERIFIED)")
        if all(redis):
            try:
                live_redis = [self.live_redis(target) for target in redis]
                if live_redis[0] == live_redis[1]:
                    self.fail("live redis: both connections are on the same logical db (IDENTICAL)")
                elif live_redis != [target.database for target in redis]:
                    self.fail("live redis: observed logical db disagrees with REDIS_URL (UNVERIFIED)")
                else:
                    self.ok(f"live redis logical db differs (prod={live_redis[0]} staging={live_redis[1]})")
            except (ValueError, OSError, subprocess.SubprocessError):
                self.fail("live redis: redis-cli could not verify the logical db (UNVERIFIED)")
        else:
            self.fail("live redis: REDIS_URL is unusable on one side (UNVERIFIED)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prod-env", type=Path, default=Path("/opt/ichat/.env"))
    parser.add_argument("--staging-env", type=Path, default=Path("/opt/ichat-staging/.env"))
    parser.add_argument("--prod-unit", type=Path)
    parser.add_argument("--staging-unit", type=Path)
    parser.add_argument("--check-data", action="store_true")
    parser.add_argument("--check-runtime", action="store_true")
    parser.add_argument("--shell", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.check_runtime and (args.prod_unit or args.staging_unit):
        parser.error("--check-runtime reads loaded units and cannot take unit files")
    args.prod_unit = args.prod_unit or DEPLOY_DIR / "systemd" / "ichat.service"
    args.staging_unit = args.staging_unit or DEPLOY_DIR / "staging" / "ichat-staging.service"

    configs = []
    for side, path in (("production", args.prod_env), ("staging", args.staging_env)):
        try:
            if not path.is_file():
                raise OSError("expected a file")
            configs.append(env_file(path))
        except (OSError, UnicodeError):
            print(f"ERROR: cannot read {side} environment file", file=sys.stderr)
            return 2
        except ValueError as error:
            print(f"ERROR: unsupported {side} environment syntax at line {error.args[0]}",
                  file=sys.stderr)
            return 2

    check = Check(args.shell)
    print("==> Staging isolation check")
    if args.prod_env.samefile(args.staging_env):
        check.fail("staging and production use the same inspected environment file")
    check.django_config(*configs)
    pg, redis = check.data_config(*configs)
    print("-- effective systemd configuration" if args.check_runtime else "-- systemd unit files")
    check.runtime(args)
    if args.check_data:
        print("-- live data")
        check.live_data(pg, redis)
    if check.failures:
        print(f"==> NOT ISOLATED: {check.failures} failed check(s)", file=sys.stderr)
        return 1
    scope = ["environment files"]
    scope.append("effective systemd configuration" if args.check_runtime else "unit files (offline)")
    if args.check_data:
        scope.append("live PostgreSQL role/database and Redis logical db")
    print(f"==> ISOLATION CHECK PASSED: {', '.join(scope)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
