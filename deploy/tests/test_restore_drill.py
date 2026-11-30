"""Exercise isolation checks and failure cleanup around the real drill entry points."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from deploy import restore_drill
from deploy.tests.deploy_harness import TO_POSIX_SH
from deploy.tests.support import bash, require_bash, shell_env, write_script


DEPLOY_DIR = Path(__file__).resolve().parents[1]
IDENTITY = "a" * 64


class DrillEntryPointTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        require_bash()

    def setUp(self):
        parent = tempfile.TemporaryDirectory(prefix="drill-test-")
        self.addCleanup(parent.cleanup)
        self.parent = Path(parent.name)
        self.workspace = self.parent / "ichat-drill-fixture"
        (self.workspace / "cluster").mkdir(parents=True)
        (self.workspace / "cluster/PG_VERSION").write_text("16\n", encoding="ascii")
        (self.workspace / "identity").write_text(IDENTITY + "\n", encoding="ascii", newline="\n")
        (self.workspace / "source-media").mkdir()
        (self.workspace / "source-media/fixture.bin").write_bytes(b"private ciphertext fixture")
        self.bin = self.parent / "bin"
        self.bin.mkdir()
        self.log = self.parent / "commands"
        write_script(self.bin / "psql", """
            printf 'psql %s\n' "$*" >> "$TEST_LOG"
            if [[ " $* " == *' --single-transaction '* ]]; then
                exit "${TEST_REPLAY_RC:-0}"
            fi
            cat >/dev/null
            printf '%s\n' "$TEST_IDENTITY"
        """)
        write_script(self.bin / "pg_dump", """
            printf 'pg_dump %s\n' "$*" >> "$TEST_LOG"
            while [[ $# -gt 0 ]]; do
                if [[ "$1" == --file ]]; then
                    printf '%s\n' 'SELECT 1;' > "$2"
                    exit 0
                fi
                shift
            done
            exit 1
        """)
        write_script(self.bin / "systemctl", 'printf "systemctl %s\n" "$*" >> "$TEST_LOG"\nexit 1\n')

    def run_entry(self, name, *, database="", args=(), **overrides):
        runner = write_script(self.parent / "entry.sh", TO_POSIX_SH + """
            export PATH="$(to_posix "$TEST_BIN"):/usr/bin:/mingw64/bin"
            export PGHOST="$(cd -- "$(to_posix "$WORKSPACE")" && pwd -P)/socket"
            exec bash "$ENTRY_POINT" "$@"
        """)
        return subprocess.run(
            [bash(), str(runner), *args],
            env=shell_env({
                "WORKSPACE": self.workspace.as_posix(),
                "TEST_BIN": self.bin.as_posix(),
                "TEST_LOG": self.log.as_posix(),
                "ENTRY_POINT": (DEPLOY_DIR / name).as_posix(),
                "PGUSER": database,
                "PGDATABASE": database,
                "PGPORT": "5432",
                "PGPASSWORD": "disposable-test-password",
                "TEST_IDENTITY": IDENTITY,
                **overrides,
            }),
            text=True, capture_output=True, timeout=30, cwd=self.parent,
        )

    def run_drill_mode(self, name, role, **overrides):
        return self.run_entry(
            name, database=f"ichat_drill_{role}",
            args=("--drill", self.workspace.as_posix()), **overrides,
        )

    def test_missing_drill_inputs_do_not_connect(self):
        result = self.run_entry(
            "restore_drill.sh", database="ichat",
            DATABASE_URL="postgresql://fake@localhost/ichat",
            DJANGO_MEDIA_ROOT=(self.parent / "unexpected").as_posix(),
        )
        self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
        self.assertIn("--python", result.stderr)
        self.assertFalse(self.log.exists())
        self.assertFalse((self.parent / "unexpected").exists())

    def test_wrong_role_or_host_override_fails_before_connecting(self):
        for override in ({"PGDATABASE": "ichat"}, {"PGUSER": "ichat"}, {"PGHOSTADDR": "127.0.0.1"}):
            with self.subTest(override=override):
                result = self.run_drill_mode("backup.sh", "source", **override)
                self.assertIn("invalid restore drill connection configuration", result.stderr)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.log.exists())
                self.assertFalse((self.workspace / "backup").exists())

    def test_wrong_database_identity_only_permits_the_read_only_probe(self):
        result = self.run_drill_mode("restore.sh", "target", TEST_IDENTITY="b" * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not confirm", result.stderr)
        commands = self.log.read_text().splitlines()
        self.assertEqual(len(commands), 1)
        self.assertTrue(commands[0].startswith("psql "))
        self.assertFalse((self.workspace / "target-media").exists())

    def test_real_archive_and_media_restore_with_fixture_clients(self):
        result = self.run_drill_mode("backup.sh", "source")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue((self.workspace / "backup/SHA256SUMS").is_file())
        result = self.run_drill_mode("restore.sh", "target")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            (self.workspace / "target-media/fixture.bin").read_bytes(),
            (self.workspace / "source-media/fixture.bin").read_bytes(),
        )
        commands = self.log.read_text()
        self.assertIn("--single-transaction -c DROP SCHEMA public CASCADE; CREATE SCHEMA public;", commands)
        self.assertIn("/backup/db.sql", commands)
        self.assertNotIn("systemctl", commands)

    def test_failed_replay_does_not_publish_staged_media(self):
        result = self.run_drill_mode("backup.sh", "source")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        result = self.run_drill_mode("restore.sh", "target", TEST_REPLAY_RC="17")
        self.assertEqual(result.returncode, 17, result.stdout + result.stderr)
        self.assertFalse((self.workspace / "target-media").exists())
        self.assertEqual(list(self.workspace.glob("target-media.restore-*")), [])


class DrillLifecycleTests(unittest.TestCase):
    def test_failure_cleans_only_the_fresh_workspace(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            parent = Path(temp_dir)
            existing = parent / "existing"
            existing.mkdir()
            attempted = []

            class Failure:
                interrupted = False

                def __init__(self, _pg_bin, _bash, workspace):
                    attempted.append(workspace)
                    (workspace / "partial").write_text("fixture")

                def execute(self):
                    raise restore_drill.DrillError("fixture failure")

                def stop(self):
                    attempted.append("stop")

            with patch.object(os, "geteuid", return_value=1000, create=True), \
                 patch.object(restore_drill, "Drill", Failure):
                old_umask = os.umask(0o077)
                try:
                    with self.assertRaisesRegex(restore_drill.DrillError, "fixture failure"):
                        restore_drill.main("unused", "unused", parent)
                finally:
                    os.umask(old_umask)

            self.assertEqual(attempted[1:], ["stop"])
            self.assertFalse(attempted[0].exists())
            self.assertEqual(list(parent.iterdir()), [existing])
