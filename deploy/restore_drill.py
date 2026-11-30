"""Run the backup and restore entry points on a fresh local fixture cluster."""

import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile


DEPLOY_DIR = Path(__file__).resolve().parent
SOURCE = "ichat_drill_source"
TARGET = "ichat_drill_target"
ADMIN = "ichat_drill_admin"
COUNTS = {
    "auth_user": 3,
    "accounts_contact": 2,
    "chat_conversation": 2,
    "chat_conversationmember": 5,
    "chat_encryptedmessage": 3,
    "chat_groupmessage": 1,
    "chat_groupmessagerecipient": 3,
    "chat_encryptedfile": 1,
    "chat_encryptedfilechunk": 1,
    "chat_encryptedfilekey": 2,
}
INTEGRITY_CHECKS = {
    "private senders and receivers are active members": """
        SELECT count(*) FROM chat_encryptedmessage m
        WHERE NOT EXISTS (
            SELECT 1 FROM chat_conversationmember cm
            WHERE cm.conversation_id = m.conversation_id
              AND cm.user_id = m.sender_id AND cm.status = 'active'
        ) OR NOT EXISTS (
            SELECT 1 FROM chat_conversationmember cm
            WHERE cm.conversation_id = m.conversation_id
              AND cm.user_id = m.receiver_id AND cm.status = 'active'
        )
    """,
    "group recipients are the active members": """
        SELECT count(*) FROM chat_groupmessage m WHERE
            ARRAY(SELECT r.receiver_id FROM chat_groupmessagerecipient r
                  WHERE r.group_message_id = m.id ORDER BY r.receiver_id)
            <> ARRAY(SELECT cm.user_id FROM chat_conversationmember cm
                     WHERE cm.conversation_id = m.conversation_id AND cm.status = 'active'
                     ORDER BY cm.user_id)
    """,
    "file key holders are the active members": """
        SELECT count(*) FROM chat_encryptedfile f WHERE
            ARRAY(SELECT k.holder_id FROM chat_encryptedfilekey k
                  WHERE k.file_id = f.id ORDER BY k.holder_id)
            <> ARRAY(SELECT cm.user_id FROM chat_conversationmember cm
                     WHERE cm.conversation_id = f.conversation_id AND cm.status = 'active'
                     ORDER BY cm.user_id)
    """,
}


class DrillError(RuntimeError):
    pass


class Drill:
    def __init__(self, pg_bin, bash, workspace):
        self.bash = bash
        self.workspace = workspace
        self.cluster = workspace / "cluster"
        self.server_log = workspace / "postgres.log"
        self.identity = secrets.token_hex(32)
        self.passwords = {role: secrets.token_urlsafe(32) for role in (ADMIN, SOURCE, TARGET)}
        self.interrupted = False
        self.start_attempted = False

        suffix = ".exe" if os.name == "nt" else ""
        self.pg = {name: pg_bin / (name + suffix)
                   for name in ("initdb", "postgres", "pg_ctl", "psql", "pg_dump")}
        for binary in self.pg.values():
            if not binary.is_file() or not os.access(binary, os.X_OK):
                raise DrillError(f"missing PostgreSQL executable: {binary}")

        path = [str(pg_bin), "/usr/bin", "/bin"]
        self.env = {"LC_ALL": "C", "PGPASSFILE": str(workspace / "pgpass")}
        if os.name == "nt":
            git_bin = bash.parent.parent / "mingw64" / "bin"
            path = [str(pg_bin), str(bash.parent), str(git_bin)]
            for key in ("SYSTEMROOT", "WINDIR", "COMSPEC"):
                if os.environ.get(key):
                    self.env[key] = os.environ[key]
        self.env["PATH"] = os.pathsep.join(path)

    def run(self, args, *, env=None, sql=None, capture=False, timeout=120, cleanup=False):
        result = subprocess.run(
            args, cwd=self.workspace, env=env or self.env, input=sql,
            text=True, encoding="utf-8", capture_output=capture, timeout=timeout,
            start_new_session=os.name == "posix",
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0,
        )
        if result.returncode:
            if result.stderr:
                print(result.stderr, file=sys.stderr, end="")
            raise DrillError(f"{Path(args[0]).name} exited {result.returncode}")
        if self.interrupted and not cleanup:
            raise DrillError("restore drill interrupted")
        return result.stdout.strip() if capture else None

    def env_for(self, role):
        return {
            **self.env,
            "PGHOST": self.host,
            "PGPORT": str(self.port),
            "PGDATABASE": "postgres" if role == ADMIN else role,
            "PGUSER": role,
            "PGPASSWORD": self.passwords[role],
            "PGCONNECT_TIMEOUT": "5",
        }

    def query(self, role, sql):
        return self.run(
            [self.pg["psql"], "-X", "-w", "-At", "--set", "ON_ERROR_STOP=1"],
            env=self.env_for(role), sql=sql, capture=True,
        )

    def start(self):
        pwfile = self.workspace / "admin-password"
        with pwfile.open("x", encoding="ascii") as handle:
            handle.write(self.passwords[ADMIN] + "\n")
        self.run([self.pg["initdb"], "-D", self.cluster, "-U", ADMIN, "--auth=scram-sha-256",
                  "--encoding=UTF8", "--locale=C", "--pwfile", pwfile], capture=True)
        pwfile.unlink()

        sockdir = self.workspace / "socket"
        sockdir.mkdir(mode=0o700)
        self.host = str(sockdir)
        self.port = 5432
        listen = ""
        hba_type, hba_address = "local", ""
        if os.name == "nt":
            # Win32 distributions may lack Unix sockets. A random port,
            # SCRAM, disabled remote listeners and the data_directory check
            # bind the test run to this process even if the port is raced.
            self.host = listen = "127.0.0.1"
            with socket.socket() as reservation:
                reservation.bind((self.host, 0))
                self.port = reservation.getsockname()[1]
            hba_type, hba_address = "host", "127.0.0.1/32 "
        socket_setting = "" if os.name == "nt" else str(sockdir).replace("'", "''")
        with (self.cluster / "postgresql.conf").open("a", encoding="utf-8") as config:
            config.write(f"\nlisten_addresses = '{listen}'\nport = {self.port}\n"
                         f"unix_socket_directories = '{socket_setting}'\n")
        with (self.cluster / "pg_hba.conf").open("w", encoding="ascii") as hba:
            for database, role in (("postgres", ADMIN), (SOURCE, SOURCE), (TARGET, TARGET)):
                hba.write(f"{hba_type} {database} {role} {hba_address}scram-sha-256\n")

        self.start_attempted = True
        # Avoid capturing a pipe inherited by the Win32 server process.
        self.run([self.pg["pg_ctl"], "-D", self.cluster, "-l", self.server_log,
                  "-w", "-t", "30", "start"], timeout=45)
        actual_directory = Path(self.query(ADMIN, "SHOW data_directory;")).resolve()
        if actual_directory != self.cluster:
            raise DrillError("PostgreSQL returned an unexpected data directory")

        for role in (SOURCE, TARGET):
            self.query(ADMIN, f"""
                CREATE ROLE {role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
                    NOREPLICATION NOBYPASSRLS PASSWORD '{self.passwords[role]}';
                CREATE DATABASE {role} OWNER {role};
                REVOKE CONNECT ON DATABASE {role} FROM PUBLIC;
                ALTER DATABASE {role} SET ichat.drill_id = '{self.identity}';
            """)
        (self.workspace / "identity").write_text(self.identity + "\n", encoding="ascii", newline="\n")

    def seed(self):
        media = self.workspace / "source-media"
        media.mkdir(mode=0o700)
        os.environ["DJANGO_SETTINGS_MODULE"] = "ichat_pro.settings"
        os.environ["DJANGO_MEDIA_ROOT"] = str(media)
        sys.path.insert(0, str(DEPLOY_DIR.parent))
        import django
        from django.conf import settings
        from django.core.management import call_command
        from django.db import connection

        settings.DATABASES["default"] = {
            "ENGINE": "django.db.backends.postgresql",
            "HOST": self.host,
            "PORT": str(self.port),
            "NAME": SOURCE,
            "USER": SOURCE,
            "PASSWORD": self.passwords[SOURCE],
            "OPTIONS": {"connect_timeout": 5},
        }
        django.setup()
        from deploy.seed_drill_data import seed_drill_data

        try:
            with connection.cursor() as cursor:
                cursor.execute("""
                    SELECT current_database(), current_user, current_setting('ichat.drill_id', true)
                """)
                if cursor.fetchone() != (SOURCE, SOURCE, self.identity):
                    raise DrillError("Django connected to an unexpected fixture database")
            call_command("migrate", interactive=False, verbosity=0)
            seed_drill_data()
        finally:
            connection.close()

    def verify(self):
        for table, expected in COUNTS.items():
            sql = f"SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id), '[]') FROM {table} t;"
            source = json.loads(self.query(SOURCE, sql))
            restored = json.loads(self.query(TARGET, sql))
            if len(source) != expected or source != restored:
                raise DrillError(f"restored rows differ from the expected fixture for {table}")
            print(f"  OK {table}: {expected} rows and matching values", flush=True)
        for name, query in INTEGRITY_CHECKS.items():
            if self.query(TARGET, query) != "0":
                raise DrillError(f"restored integrity check failed: {name}")
            print(f"  OK {name}", flush=True)
        sql = "SELECT ciphertext_sha256 FROM chat_encryptedfile WHERE client_file_id = 'p4drill-file-001';"
        digest = self.query(TARGET, sql)
        source = (self.workspace / "source-media/uploads/files/p4drill.enc").read_bytes()
        restored = (self.workspace / "target-media/uploads/files/p4drill.enc").read_bytes()
        if source != restored or hashlib.sha256(restored).hexdigest() != digest:
            raise DrillError("restored encrypted file differs from the source bytes or stored digest")
        print("  OK encrypted file bytes and SHA-256", flush=True)

    def execute(self):
        print("==> starting private PostgreSQL fixture cluster", flush=True)
        self.start()
        print("==> migrating and seeding the disposable source database", flush=True)
        self.seed()
        self.run([self.bash, DEPLOY_DIR / "backup.sh", "--drill", self.workspace.as_posix()],
                 env=self.env_for(SOURCE))
        self.run([self.bash, DEPLOY_DIR / "restore.sh", "--drill", self.workspace.as_posix()],
                 env=self.env_for(TARGET))
        self.verify()

    def stop(self):
        if self.start_attempted and (self.cluster / "postmaster.pid").exists():
            for mode in ("fast", "immediate"):
                try:
                    self.run([self.pg["pg_ctl"], "-D", self.cluster, "-w", "-t", "15",
                              "-m", mode, "stop"], capture=True, timeout=25, cleanup=True)
                    break
                except (DrillError, subprocess.TimeoutExpired):
                    if mode == "immediate":
                        raise
            if (self.cluster / "postmaster.pid").exists():
                raise DrillError("the private PostgreSQL PID file is still present")


def main(pg_bin, bash, temp_dir):
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        raise DrillError("run the restore drill as an unprivileged user")
    os.umask(0o077)
    parent = Path(temp_dir).resolve(strict=True)
    workspace = Path(tempfile.mkdtemp(prefix="ichat-drill-", dir=parent)).resolve(strict=True)
    if workspace.parent != parent or not workspace.name.startswith("ichat-drill-"):
        raise DrillError("unexpected temporary workspace")
    drill = None
    original_signals = {}
    try:
        drill = Drill(Path(pg_bin), Path(bash), workspace)

        def interrupt(_signum, _frame):
            drill.interrupted = True

        for name in ("SIGINT", "SIGTERM", "SIGHUP"):
            if hasattr(signal, name):
                signum = getattr(signal, name)
                original_signals[signum] = signal.signal(signum, interrupt)
        drill.execute()
    finally:
        try:
            if drill:
                try:
                    drill.stop()
                except (DrillError, OSError, subprocess.TimeoutExpired) as error:
                    raise DrillError(
                        f"could not stop the private cluster; workspace retained at {workspace}"
                    ) from error
            shutil.rmtree(workspace)
        finally:
            for signum, handler in original_signals.items():
                signal.signal(signum, handler)
    if drill.interrupted:
        raise DrillError("restore drill interrupted")
    print("RESTORE-DRILL-PASSED")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (DrillError, OSError, subprocess.TimeoutExpired) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        sys.exit(1)
