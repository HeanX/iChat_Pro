"""Parse the connection targets used by Django's deployment configuration."""

import sys
from dataclasses import dataclass
from urllib.parse import parse_qs, unquote, urlsplit


@dataclass(frozen=True)
class PostgresTarget:
    host: str
    port: int
    user: str
    password: str
    database: str
    sslmode: str


@dataclass(frozen=True)
class RedisTarget:
    scheme: str
    host: str
    port: int
    path: str
    user: str
    password: str
    database: int

    def client_args(self):
        if self.scheme == "unix":
            args = ["-s", self.path]
        else:
            args = ["-h", self.host, "-p", str(self.port)]
            if self.scheme == "rediss":
                args += ["--tls", "--sni", self.host]
        if self.user:
            args += ["--user", self.user]
        return args


def connection_url(value, schemes, supported_options):
    if not value or any(ord(char) < 32 for char in value):
        raise ValueError("missing URL or invalid characters")
    target = urlsplit(value)
    options = parse_qs(target.query)
    if target.scheme not in schemes or target.fragment:
        raise ValueError("unexpected URL scheme or fragment")
    if any(name not in supported_options or len(values) != 1
           for name, values in options.items()):
        raise ValueError("unsupported connection options")
    return target, {name: values[0] for name, values in options.items()}


def decoded(value):
    value = unquote(value or "", errors="strict")
    if any(ord(char) < 32 for char in value):
        raise ValueError("invalid characters in connection parameters")
    return value


def postgres_target(value):
    target, options = connection_url(
        value, {"postgres", "postgresql"}, {"sslmode", "connect_timeout", "application_name"}
    )
    host = target.hostname
    database = decoded(target.path.lstrip("/"))
    user = decoded(target.username)
    sslmode = options.get("sslmode", "prefer")
    if not host or "," in host or not database or not user or target.port == 0:
        raise ValueError("expected a single PostgreSQL host, database and user")
    if sslmode not in {"disable", "allow", "prefer", "require", "verify-ca", "verify-full"}:
        raise ValueError("unsupported PostgreSQL TLS mode")
    return PostgresTarget(
        host, target.port or 5432, user, decoded(target.password), database, sslmode
    )


def redis_target(value):
    target, options = connection_url(
        value, {"redis", "rediss", "unix"}, {"db", "username", "password"}
    )
    path = decoded(target.path)
    if target.scheme == "unix":
        if not path.startswith("/") or target.hostname is not None:
            raise ValueError("expected an absolute Redis socket path")
    elif not target.hostname or target.port == 0:
        raise ValueError("expected a Redis server host")
    # redis-py takes the query's db first. TCP URLs can put the db in the
    # path, and an omitted db selects 0.
    default_db = (path.lstrip("/") or "0") if target.scheme != "unix" else "0"
    database = int(options.get("db", default_db))
    if not 0 <= database <= 2147483647:
        raise ValueError("invalid Redis logical database")
    return RedisTarget(
        target.scheme, decoded(target.hostname), target.port or 6379, path,
        decoded(target.username) if target.username else options.get("username", ""),
        decoded(target.password) if target.password else options.get("password", ""),
        database,
    )


def main():
    try:
        url = sys.stdin.read()
        if sys.argv[1:] == ["postgres"]:
            target = postgres_target(url)
            fields = (target.host, target.port, target.user, target.password,
                      target.database, target.sslmode)
        elif sys.argv[1:] == ["redis"]:
            target = redis_target(url)
            fields = (target.password, *target.client_args())
        else:
            return 2
        if any("\n" in str(field) or "\r" in str(field) or "\0" in str(field)
               for field in fields):
            raise ValueError("connection parameters must fit on one line")
    except ValueError:
        return 1
    sys.stdout.buffer.write(("\n".join(str(field) for field in fields) + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
