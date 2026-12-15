"""Static contract tests for deploy/systemd/ichat-monitor.{service,timer} (#139).

The units are the systemd replacement for the root crontab entry documented in
runbook §3b: a oneshot service runs a root-owned copy of deploy/monitor.sh
(Issue #139) installed at /usr/local/libexec/ichat-monitor/ (with ops_urls.py
alongside it) every five minutes via a persistent timer, with the runtime
pinned through the environment:

    * ICHAT_PYTHON=/usr/bin/python3
    * ICHAT_ENV_FILE=/etc/ichat-monitor.env (root managed; parsed by
      monitor.sh's whitelist parser, never loaded wholesale)
    * ICHAT_PG_DATA_DIR=/var/lib/pgsql/data
    * ICHAT_REDIS_CLI=/usr/bin/redis6-cli
    * ICHAT_MONITOR_STATE=/var/lib/ichat-monitor (the dedicated
      StateDirectory=ichat-monitor created by systemd)

The unit must not depend on the application repository: no /opt/ichat path is
referenced and no application-writable path is made writable. With
ProtectSystem=strict the whole filesystem is read-only except the state
directory. The units carry no webhook secrets: ICHAT_ALERT_WEBHOOK stays in
the root-managed env file and is read by monitor.sh's whitelist parser.

These tests parse the committed unit files with the Python standard library
only (no systemd, no execution) and cross-check the pinned variables against
deploy/monitor.sh's source. Nothing is installed, started, modified or
fetched: the only filesystem access is reading these three files.
"""

import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SYSTEMD_DIR = REPO_ROOT / "deploy" / "systemd"
SERVICE_PATH = SYSTEMD_DIR / "ichat-monitor.service"
TIMER_PATH = SYSTEMD_DIR / "ichat-monitor.timer"
MONITOR_PATH = REPO_ROOT / "deploy" / "monitor.sh"

# The runtime contract, stated once and asserted everywhere.
LIBEXEC_DIR = "/usr/local/libexec/ichat-monitor"
EXEC_START = LIBEXEC_DIR + "/monitor.sh"
PYTHON = "/usr/bin/python3"
ENV_FILE = "/etc/ichat-monitor.env"
PG_DATA_DIR = "/var/lib/pgsql/data"
REDIS_CLI = "/usr/bin/redis6-cli"
STATE_DIR = "/var/lib/ichat-monitor"
STATE_DIRECTORY = "ichat-monitor"


def parse_unit(path):
    """Parse a systemd unit into {section: {key: [values]}} (stdlib only).

    Lines starting with '#' or ';' are comments and are skipped along with
    blanks. Section headers are [bracketed]; keys may repeat (Environment=,
    ReadWritePaths=, ...), so every value is collected in file order.
    """
    sections = {}
    section = None
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith(("#", ";")):
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1]
            sections.setdefault(section, {})
            continue
        if section is None or "=" not in line:
            raise AssertionError(f"unparsable line in {path.name}: {raw!r}")
        key, _, value = line.partition("=")
        sections[section].setdefault(key, []).append(value.strip())
    return sections


def comments(path):
    """Return the comment lines (stripped, without the marker)."""
    out = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("#"):
            out.append(line.lstrip("#").strip())
        elif line.startswith(";"):
            out.append(line.lstrip(";").strip())
    return "\n".join(out)


def environment(unit):
    """Collapse Environment=k=v assignments into one dict (last wins)."""
    env = {}
    for assignment in unit["Service"].get("Environment", []):
        key, _, value = assignment.partition("=")
        env[key] = value
    return env


class ServiceUnitTests(unittest.TestCase):
    """The oneshot service must match the deployed ops-monitor runtime."""

    @classmethod
    def setUpClass(cls):
        cls.text = SERVICE_PATH.read_text(encoding="utf-8")
        cls.unit = parse_unit(SERVICE_PATH)

    def test_has_unit_and_service_sections(self):
        self.assertIn("Unit", self.unit)
        self.assertIn("Service", self.unit)

    def test_type_is_oneshot(self):
        self.assertEqual(self.unit["Service"].get("Type"), ["oneshot"])

    def test_exec_start_runs_root_owned_monitor_outside_the_repo(self):
        self.assertEqual(self.unit["Service"].get("ExecStart"), [EXEC_START])
        # No repo dependency: the script is installed under /usr/local/libexec
        # and nothing in the unit references the application tree.
        self.assertNotIn("/opt/ichat", self.text,
                         msg="unit must not reference the app repo")
        self.assertNotIn("repo", EXEC_START)

    def test_environment_pins_the_deployed_runtime(self):
        env = environment(self.unit)
        self.assertEqual(env.get("ICHAT_PYTHON"), PYTHON)
        self.assertEqual(env.get("ICHAT_ENV_FILE"), ENV_FILE)
        self.assertEqual(env.get("ICHAT_PG_DATA_DIR"), PG_DATA_DIR)
        self.assertEqual(env.get("ICHAT_REDIS_CLI"), REDIS_CLI)
        self.assertEqual(env.get("ICHAT_MONITOR_STATE"), STATE_DIR)

    def test_state_dir_is_dedicated_systemd_state_directory(self):
        svc = self.unit["Service"]
        self.assertEqual(svc.get("StateDirectory"), [STATE_DIRECTORY])
        self.assertEqual(svc.get("StateDirectoryMode"), ["0700"])
        self.assertEqual(STATE_DIR, "/var/lib/" + STATE_DIRECTORY)
        self.assertNotIn("ichat/monitor", self.text,
                         msg="state must not be shared with cron's directory")

    def test_no_app_writable_paths_or_read_write_paths(self):
        svc = self.unit["Service"]
        # ProtectSystem=strict covers everything; only the systemd-managed
        # StateDirectory is writable, so no ReadWritePaths override may
        # re-open application paths.
        self.assertNotIn("ReadWritePaths", svc)
        self.assertNotIn("ReadOnlyPaths", svc)

    def test_no_webhook_secrets_in_the_unit(self):
        env = environment(self.unit)
        self.assertNotIn("ICHAT_ALERT_WEBHOOK", env)
        # No EnvironmentFile either: the root-managed env file carries DB
        # credentials and is parsed inside monitor.sh with its whitelist,
        # never loaded wholesale into the unit.
        self.assertNotIn("EnvironmentFile", self.unit["Service"])
        self.assertNotIn("hooks.", self.text, msg="webhook URL in unit file")

    def test_hardening_is_strict_and_app_paths_stay_read_only(self):
        svc = self.unit["Service"]
        self.assertEqual(svc.get("NoNewPrivileges"), ["true"])
        self.assertEqual(svc.get("PrivateTmp"), ["true"])
        self.assertEqual(svc.get("ProtectSystem"), ["strict"])
        self.assertEqual(svc.get("ProtectHome"), ["true"])

    def test_paths_are_documented_in_comments(self):
        doc = comments(SERVICE_PATH)
        for required in (EXEC_START, LIBEXEC_DIR, PYTHON, ENV_FILE,
                         PG_DATA_DIR, REDIS_CLI, STATE_DIR, STATE_DIRECTORY):
            self.assertIn(required, doc,
                          msg=f"{required} must be documented in a comment")


class TimerUnitTests(unittest.TestCase):
    """Every-5-minutes, persistent, and pointing at the service above."""

    @classmethod
    def setUpClass(cls):
        cls.unit = parse_unit(TIMER_PATH)
        cls.text = TIMER_PATH.read_text(encoding="utf-8")

    def test_oncalendar_fires_every_five_minutes(self):
        calendars = self.unit["Timer"].get("OnCalendar", [])
        five_minutes = [c for c in calendars
                        if re.search(r"(?:\*:\d*/5|:\*/5|\*/5)", c)]
        self.assertTrue(five_minutes,
                        msg=f"no every-5-minutes OnCalendar in {calendars}")

    def test_persistent_catches_missed_windows(self):
        self.assertEqual(self.unit["Timer"].get("Persistent"), ["true"])

    def test_targets_ichat_monitor_service(self):
        self.assertEqual(self.unit["Timer"].get("Unit"),
                         [SERVICE_PATH.name])

    def test_install_wanted_by_timers(self):
        self.assertEqual(self.unit["Install"].get("WantedBy"),
                         ["timers.target"])

    def test_scheduler_paths_documented_in_comments(self):
        doc = comments(TIMER_PATH)
        for required in (SERVICE_PATH.name, EXEC_START):
            self.assertIn(required, doc,
                          msg=f"{required} must be documented in a comment")
        self.assertNotIn("/opt/ichat", self.text,
                         msg="timer must not reference the app repo")


class RuntimeContractTests(unittest.TestCase):
    """The pinned names must be ones monitor.sh actually honours.

    Read from the committed source only — the script is never executed here.
    """

    @classmethod
    def setUpClass(cls):
        cls.source = MONITOR_PATH.read_text(encoding="utf-8")

    def test_monitor_honours_the_pinned_variables(self):
        for key in ("ICHAT_PYTHON", "ICHAT_ENV_FILE", "ICHAT_MONITOR_STATE",
                    "ICHAT_PG_DATA_DIR", "ICHAT_REDIS_CLI"):
            self.assertIn(key, self.source,
                          msg=f"monitor.sh no longer reads {key}")

    def test_monitor_finds_ops_urls_alongside_itself(self):
        # The installed copy locates ops_urls.py next to its own directory,
        # so placing monitor.sh and ops_urls.py together under
        # /usr/local/libexec/ichat-monitor needs no further configuration.
        self.assertIn("ops_urls.py", self.source)
        self.assertRegex(
            self.source,
            r"DEPLOY_DIR=\$\(.+dirname.+\$\{BASH_SOURCE\[0\]\}",
            msg="monitor.sh must derive its own directory from BASH_SOURCE",
        )

    def test_webhook_stays_in_the_env_file_whitelist(self):
        # The units rely on monitor.sh reading ICHAT_ALERT_WEBHOOK from the
        # root-managed ICHAT_ENV_FILE; that must remain whitelisted, or alerts
        # would silently degrade to stderr-only for systemd runs too.
        self.assertIn("ICHAT_ALERT_WEBHOOK", self.source)

    def test_service_and_timer_reference_each_other(self):
        service = parse_unit(SERVICE_PATH)
        timer = parse_unit(TIMER_PATH)
        self.assertEqual(timer["Timer"].get("Unit"), [SERVICE_PATH.name])
        self.assertTrue(SERVICE_PATH.is_file())
        self.assertEqual(service["Service"].get("Type"), ["oneshot"])


if __name__ == "__main__":
    unittest.main()
