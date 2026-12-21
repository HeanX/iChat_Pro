"""Reproducible HTTP performance & stability benchmark for iChat Pro (#199).

Spawns an isolated temporary SQLite database and a loopback Daphne server
serving the real ASGI application with synthetic seeded users/conversation,
then runs concurrent HTTP workloads and prints JSON + Markdown summaries
(P50 / P95 / P99 / min / max latency, RPS, error rate, and process RSS).

Usage:
    .venv/Scripts/python.exe scripts/perf_stability_bench.py --requests 120 --concurrency 8
    .venv/Scripts/python.exe scripts/perf_stability_bench.py --output docs/testing/perf-latest.json
"""
import argparse
import base64
import ctypes
import http.cookiejar
import json
import math
import os
import platform
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _percentile(sorted_values, pct):
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return sorted_values[0]
    rank = (pct / 100.0) * (len(sorted_values) - 1)
    lo = math.floor(rank)
    hi = math.ceil(rank)
    if lo == hi:
        return sorted_values[lo]
    frac = rank - lo
    return sorted_values[lo] * (1.0 - frac) + sorted_values[hi] * frac


def _kill_tree(proc):
    if proc.poll() is not None:
        return
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    else:
        proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()


def _process_rss_mb(pid):
    """Best-effort RSS measurement (on Windows skips .venv launcher stub PID)."""
    if sys.platform == "win32":
        try:
            class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", ctypes.c_ulong),
                    ("PageFaultCount", ctypes.c_ulong),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]
            handle = ctypes.windll.kernel32.OpenProcess(0x0410, False, pid)
            if not handle:
                return None
            try:
                pmc = PROCESS_MEMORY_COUNTERS()
                pmc.cb = ctypes.sizeof(pmc)
                if ctypes.windll.psapi.GetProcessMemoryInfo(handle, ctypes.byref(pmc), pmc.cb):
                    rss = round(pmc.WorkingSetSize / (1024 * 1024), 2)
                    # A Windows venv launcher shim typically holds < 10 MB while Daphne holds > 25 MB.
                    return rss if rss >= 15.0 else None
            finally:
                ctypes.windll.kernel32.CloseHandle(handle)
        except Exception:
            return None
        return None
    status_path = Path(f"/proc/{pid}/status")
    if status_path.is_file():
        for line in status_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            if line.startswith("VmRSS:"):
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    return round(int(parts[1]) / 1024.0, 2)
    return None


def _summarize(name, samples, elapsed_s, errors, sample_errors):
    sorted_ms = sorted(samples)
    total = len(samples) + errors
    return {
        "endpoint": name,
        "total_requests": total,
        "success": len(samples),
        "errors": errors,
        "error_rate_pct": round((errors / total * 100.0) if total else 0.0, 3),
        "sample_errors": sample_errors[:3],
        "elapsed_s": round(elapsed_s, 3),
        "rps": round(total / elapsed_s, 2) if elapsed_s > 0 else 0.0,
        "min_ms": round(sorted_ms[0], 2) if sorted_ms else 0.0,
        "avg_ms": round(sum(sorted_ms) / len(sorted_ms), 2) if sorted_ms else 0.0,
        "p50_ms": round(_percentile(sorted_ms, 50), 2),
        "p95_ms": round(_percentile(sorted_ms, 95), 2),
        "p99_ms": round(_percentile(sorted_ms, 99), 2),
        "max_ms": round(sorted_ms[-1], 2) if sorted_ms else 0.0,
    }


def _create_authenticated_opener(base_url, username, password):
    jar = http.cookiejar.CookieJar()
    login_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    with login_opener.open(f"{base_url}/login/?mode=password", timeout=15) as resp:
        resp.read()
    csrf = next((c.value for c in jar if c.name == "csrftoken"), "")
    data = urllib.parse.urlencode({
        "username": username,
        "password": password,
        "csrfmiddlewaretoken": csrf,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url}/login/?mode=password",
        data=data,
        headers={"Referer": f"{base_url}/login/?mode=password"},
        method="POST",
    )
    with login_opener.open(req, timeout=15) as resp:
        final_url = resp.geturl()
        resp.read()
    if "/login/" in final_url or not any(c.name == "sessionid" for c in jar):
        raise RuntimeError(f"Benchmark login failed (final URL: {final_url})")
    # Return a non-redirecting opener so 302 -> /login/ is counted as an error, never 200.
    return urllib.request.build_opener(
        urllib.request.HTTPCookieProcessor(jar),
        _NoRedirectHandler(),
    )


def _run_endpoint(base_url, opener, path, total_requests, concurrency):
    latencies = []
    errors = 0
    sample_errors = []
    lock = threading.Lock()

    def hit():
        nonlocal errors
        t0 = time.perf_counter()
        try:
            with opener.open(f"{base_url}{path}", timeout=15) as resp:
                resp.read()
                if resp.status != 200:
                    raise RuntimeError(f"HTTP {resp.status}")
            dt_ms = (time.perf_counter() - t0) * 1000.0
            with lock:
                latencies.append(dt_ms)
        except Exception as exc:
            with lock:
                errors += 1
                if len(sample_errors) < 3:
                    sample_errors.append(f"{type(exc).__name__}: {exc}")

    start = time.perf_counter()
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        futures = [pool.submit(hit) for _ in range(total_requests)]
        for fut in as_completed(futures):
            fut.result()
    elapsed = time.perf_counter() - start
    return _summarize(path, latencies, elapsed, errors, sample_errors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--requests", type=int, default=120, help="Requests per endpoint (>0)")
    parser.add_argument("--concurrency", type=int, default=8, help="Concurrent workers (>0)")
    parser.add_argument("--output", type=Path, default=None, help="Optional JSON output file")
    args = parser.parse_args()
    if args.requests <= 0 or args.concurrency <= 0:
        raise SystemExit("--requests and --concurrency must both be positive integers")

    root = Path(__file__).resolve().parents[1]
    os.chdir(root)
    sys.path.insert(0, str(root))

    with tempfile.TemporaryDirectory(prefix="ichat-bench-") as tmp:
        temp = Path(tmp)
        os.environ.update(
            DJANGO_SETTINGS_MODULE="ichat_pro.settings",
            DJANGO_DEBUG="True",
            DATABASE_URL="sqlite:///" + (temp / "bench.sqlite3").as_posix(),
            DJANGO_MEDIA_ROOT=(temp / "media").as_posix(),
            REDIS_URL="",
            DJANGO_TAILWIND_CDN="False",
        )
        import django
        django.setup()
        from django.contrib.auth import get_user_model
        from django.core.management import call_command
        from django.db import connections
        from accounts.models import Contact, UserProfile
        from chat.models import Conversation, ConversationMember, EncryptedMessage

        call_command("migrate", interactive=False, verbosity=0)
        User = get_user_model()
        pw = secrets.token_urlsafe(24)
        alice = User.objects.create_user("bench_alice", password=pw)
        bob = User.objects.create_user("bench_bob", password=pw)
        for u, nick in ((alice, "BenchAlice"), (bob, "BenchBob")):
            UserProfile.objects.update_or_create(user=u, defaults={"nickname": nick})
        Contact.objects.create(user=alice, contact=bob)
        Contact.objects.create(user=bob, contact=alice)
        conv = Conversation.objects.create(type="single", created_by=alice)
        ConversationMember.objects.create(conversation=conv, user=alice)
        ConversationMember.objects.create(conversation=conv, user=bob)
        for i in range(40):
            EncryptedMessage.objects.create(
                conversation=conv,
                sender=alice if i % 2 == 0 else bob,
                receiver=bob if i % 2 == 0 else alice,
                ciphertext=base64.b64encode(f"ciphertext-bench-{i}".encode("utf-8")).decode("ascii"),
                nonce="QUJDREVGR0hJSktM",
                auth_tag="QUJDREVGR0hJSktMTU5PUA==",
                client_message_id=f"bench-msg-{i}",
            )
        connections.close_all()

        (temp / "bench_settings.py").write_text(
            "from ichat_pro.settings import *\n"
            "DATABASES['default']['OPTIONS']['transaction_mode'] = 'IMMEDIATE'\n",
            encoding="utf-8",
        )
        (temp / "bench_entry.py").write_text(
            "from ichat_pro.asgi import application as app\n"
            "from django.contrib.staticfiles.handlers import ASGIStaticFilesHandler\n"
            "application = ASGIStaticFilesHandler(app)\n",
            encoding="utf-8",
        )

        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        env = dict(
            os.environ,
            DJANGO_SETTINGS_MODULE="bench_settings",
            DJANGO_MEDIA_ROOT=(temp / "media").as_posix(),
            PYTHONPATH=str(temp) + os.pathsep + os.environ.get("PYTHONPATH", ""),
        )
        server = subprocess.Popen(
            [sys.executable, "-m", "daphne", "-e", f"tcp:port={port}:interface=127.0.0.1",
             "bench_entry:application"],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            ready = False
            for _ in range(100):
                with socket.socket() as sock:
                    if sock.connect_ex(("127.0.0.1", port)) == 0:
                        ready = True
                        break
                if server.poll() is not None:
                    raise RuntimeError("Daphne benchmark server failed to start")
                time.sleep(0.1)
            if not ready:
                raise RuntimeError("Daphne benchmark server did not open its port within 10s")

            base_url = f"http://127.0.0.1:{port}"
            anon_opener = urllib.request.build_opener(_NoRedirectHandler())
            auth_opener = _create_authenticated_opener(base_url, "bench_alice", pw)
            rss_start = _process_rss_mb(server.pid)
            targets = [
                ("/health/live/", anon_opener),
                ("/health/ready/", anon_opener),
                ("/login/?mode=password", anon_opener),
                ("/", auth_opener),
                ("/api/conversations/", auth_opener),
                (f"/api/conversations/{conv.pk}/messages/", auth_opener),
                ("/api/search/?q=bench", auth_opener),
            ]
            # Warm-up pass
            for ep, op in targets:
                _run_endpoint(base_url, op, ep, 4, 2)

            results = []
            rss_samples = [rss_start] if rss_start is not None else []
            for ep, op in targets:
                res = _run_endpoint(base_url, op, ep, args.requests, args.concurrency)
                results.append(res)
                rss = _process_rss_mb(server.pid)
                if rss is not None:
                    rss_samples.append(rss)

            rss_end = _process_rss_mb(server.pid)
            report = {
                "timestamp_utc": datetime.now(timezone.utc).isoformat(),
                "environment": {
                    "os": platform.platform(),
                    "python": platform.python_version(),
                    "server": "daphne (ASGI, single worker, loopback)",
                    "db": "sqlite3 (temporary isolated file, IMMEDIATE)",
                    "requests_per_endpoint": args.requests,
                    "concurrency": args.concurrency,
                },
                "memory_mb": {
                    "start": rss_start,
                    "peak": max(rss_samples) if rss_samples else None,
                    "end": rss_end,
                    "note": "Measured on direct Daphne PID; null on Windows venv launcher shim.",
                },
                "results": results,
            }

            if args.output:
                args.output.parent.mkdir(parents=True, exist_ok=True)
                args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

            print("| Endpoint | Total | Errors | Error % | RPS | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) |")
            print("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
            for r in results:
                print(
                    f"| `{r['endpoint']}` | {r['total_requests']} | {r['errors']} "
                    f"| {r['error_rate_pct']:.2f}% | {r['rps']:.1f} | {r['p50_ms']:.2f} "
                    f"| {r['p95_ms']:.2f} | {r['p99_ms']:.2f} | {r['max_ms']:.2f} |"
                )
            print(f"\nMemory (MB): start={rss_start}, peak={report['memory_mb']['peak']}, end={rss_end}")
            if any(r["errors"] > 0 for r in results):
                raise SystemExit(1)
        finally:
            _kill_tree(server)


if __name__ == "__main__":
    main()
