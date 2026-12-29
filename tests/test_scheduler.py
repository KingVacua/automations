import contextlib
import datetime as dt
import errno
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

REPO = Path(__file__).resolve().parents[1]


def load_module(name, relative):
    spec = importlib.util.spec_from_file_location(name, REPO / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SC = load_module("self_check_for_tests", ".github/self-check/self_check.py")
HM = load_module("heal_for_tests", ".github/self-check/heal_missed_schedules.py")
NOW = dt.datetime(2026, 12, 19, 12, 0, tzinfo=dt.timezone.utc)


def write_workflow(
    root, filename="scheduled-job.yml", name="schedule", crons=("7 * * * *",), extra="", run_text="echo ok"
):
    text = "name: %s\non:\n  schedule:\n" % name
    for cron in crons:
        text += '    - cron: "%s"\n' % cron
    text += extra
    text += (
        "jobs:\n"
        "  check:\n"
        "    runs-on: ubuntu-latest\n"
        "    timeout-minutes: 20\n"
        "    steps:\n"
        "      - run: %s\n" % run_text
    )
    folder = Path(root) / ".github" / "workflows"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / filename
    path.write_text(text, encoding="utf-8")
    return path


def workflow_entry(name="schedule", filename="scheduled-job.yml", cron="7 * * * *", period=60):
    return {
        "name": name,
        "file": filename,
        "path": ".github/workflows/" + filename,
        "cron": cron,
        "crons": [cron],
        "period_minutes": period,
    }


def run_entry(workflow, run_id=1, conclusion="success", started=None, status="completed"):
    started = started or (NOW - dt.timedelta(hours=5))
    return {
        "id": run_id,
        "name": workflow["name"],
        "path": workflow["path"],
        "head_sha": "abcdef1234567890",
        "status": status,
        "conclusion": conclusion,
        "created_at": started.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "updated_at": started.strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def iso(moment):
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


class FakeClient:
    def __init__(self, runs=None, post_effect=None, put_effect=None):
        self.runs = runs or []
        self.calls = []
        self.post_effect = post_effect
        self.put_effect = put_effect

    def get(self, path):
        self.calls.append(("GET", path))
        if "/actions/workflows?" in path:
            return {"workflows": []}
        if "/runs?" in path:
            return {"workflow_runs": self.runs}
        return {}

    def post(self, path, data=None):
        self.calls.append(("POST", path, data))
        if self.post_effect is not None:
            result = self.post_effect(path, data)
            if result is not None:
                return result
        return {}

    def put(self, path, data=None):
        self.calls.append(("PUT", path, data))
        if self.put_effect is not None:
            result = self.put_effect(path, data)
            if result is not None:
                return result
        return {}

    def posts(self):
        return [call for call in self.calls if call[0] == "POST"]


def lock_holder(module_path, state_path):
    code = (
        "import importlib.util, sys\n"
        "spec = importlib.util.spec_from_file_location('lockmod', %r)\n"
        "mod = importlib.util.module_from_spec(spec)\n"
        "spec.loader.exec_module(mod)\n"
        "fd = mod.acquire_state_lock(%r)\n"
        "if fd is None:\n"
        "    print('busy', flush=True)\n"
        "    sys.exit(2)\n"
        "print('locked', flush=True)\n"
        "sys.stdin.readline()\n"
        "mod.release_state_lock(fd)\n"
    ) % (str(module_path), str(state_path))
    proc = subprocess.Popen(
        [sys.executable, "-c", code],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    line = proc.stdout.readline().strip()
    if line != "locked":
        proc.kill()
        error = proc.stderr.read()
        raise AssertionError("could not hold state lock: %r %s" % (line, error))
    return proc


def release_lock_holder(proc):
    try:
        proc.stdin.write("\n")
        proc.stdin.flush()
        proc.stdin.close()
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
        for stream in (proc.stdout, proc.stderr):
            if stream is not None:
                stream.close()


class ClockAndZoneTests(unittest.TestCase):
    def test_fall_back_window_covers_both_repeated_hours(self):
        # 2027-11-07: 01:00-02:00 America/Chicago happens twice.
        start, end = SC.local_day_range(
            dt.datetime(2027, 11, 7, 12, 0, tzinfo=dt.timezone.utc),
            "01:00-02:00",
            "America/Chicago",
        )
        self.assertEqual(start, dt.datetime(2027, 11, 7, 6, 0, tzinfo=dt.timezone.utc))
        self.assertEqual(end, dt.datetime(2027, 11, 7, 8, 0, tzinfo=dt.timezone.utc))
        self.assertTrue(
            SC.in_window(
                dt.datetime(2027, 11, 7, 6, 30, tzinfo=dt.timezone.utc),
                "01:00-02:00",
                "America/Chicago",
            )
        )
        self.assertTrue(
            SC.in_window(
                dt.datetime(2027, 11, 7, 7, 30, tzinfo=dt.timezone.utc),
                "01:00-02:00",
                "America/Chicago",
            )
        )
        self.assertFalse(
            SC.in_window(
                dt.datetime(2027, 11, 7, 8, 0, tzinfo=dt.timezone.utc),
                "01:00-02:00",
                "America/Chicago",
            )
        )

    def test_spring_forward_nonexistent_hour_is_an_empty_window(self):
        moment = dt.datetime(2027, 3, 14, 12, 0, tzinfo=dt.timezone.utc)
        start, end = SC.local_day_range(moment, "02:00-03:00", "America/Chicago")
        self.assertEqual(start, end)
        self.assertFalse(
            SC.in_window(
                dt.datetime(2027, 3, 14, 8, 30, tzinfo=dt.timezone.utc),
                "02:00-03:00",
                "America/Chicago",
            )
        )

    def test_month_end_and_leap_day_windows_use_local_midnight(self):
        for day in (dt.date(2026, 12, 31), dt.date(2028, 2, 29)):
            moment = dt.datetime(day.year, day.month, day.day, 12, 0, tzinfo=dt.timezone.utc)
            start, end = SC.local_day_range(moment, "02:00-03:00", "America/Chicago")
            self.assertEqual(start.date(), day)
            self.assertEqual(start.hour, 8)
            self.assertEqual(end.hour, 9)
            self.assertTrue(
                SC.in_window(moment.replace(hour=8, minute=30), "02:00-03:00", "America/Chicago")
            )

    def test_timezone_in_schedule_is_refused_plainly(self):
        for extra in (
            "    timezone: America/Chicago\n",
            "- name: timezone check\n  CRON_TZ=America/Chicago\n",
        ):
            with self.subTest(extra=extra):
                root = tempfile.mkdtemp(prefix="scheduler-tz-")
                write_workflow(root, extra=extra)
                for module in (SC, HM):
                    errors = []
                    self.assertEqual(module.scheduled_workflows(str(root), NOW, errors), [])
                    self.assertEqual(len(errors), 1)
                    self.assertIn("UTC", errors[0][1])


class BadJobDataTests(unittest.TestCase):
    CASES = (
        ("missing cron line", "", (), "no cron line"),
        ("four fields", "", ("7 * * *",), "5 fields"),
        ("six fields", "", ("7 * * * * *",), "5 fields"),
        ("minute above 59", "", ("60 * * * *",), "out of range"),
        ("duplicate cron", "", ("7 * * * *", "7 * * * *"), "duplicate"),
        ("unknown schedule field", "    extra: value\n", ("7 * * * *",), "unknown schedule field"),
        (
            "timezone field",
            "    timezone: America/Chicago\n",
            ("7 * * * *",),
            "UTC",
        ),
    )

    def test_bad_workflow_data_gives_one_error_and_no_scheduled_job(self):
        for label, extra, crons, expected in self.CASES:
            for module in (SC, HM):
                with self.subTest(label=label, module=module.__name__):
                    root = tempfile.mkdtemp(prefix="scheduler-bad-")
                    if label == "missing cron line":
                        folder = Path(root) / ".github" / "workflows"
                        folder.mkdir(parents=True)
                        (folder / "bad.yml").write_text(
                            "name: bad\non:\n  schedule:\njobs:\n  a:\n    runs-on: ubuntu-latest\n",
                            encoding="utf-8",
                        )
                    else:
                        write_workflow(root, filename="bad.yml", name="bad", crons=crons, extra=extra)
                    errors = []
                    workflows = module.scheduled_workflows(str(root), NOW, errors)
                    self.assertEqual(workflows, [])
                    self.assertEqual(len(errors), 1)
                    self.assertIn(expected, errors[0][1])

    def test_missing_or_non_executable_script_gives_one_error_and_nothing_runs(self):
        for module in (SC, HM):
            with self.subTest(module=module.__name__, case="missing"):
                root = tempfile.mkdtemp(prefix="scheduler-missing-script-")
                write_workflow(root, run_text="node jobs/missing.mjs")
                errors = []
                self.assertEqual(module.scheduled_workflows(root, NOW, errors), [])
                self.assertEqual(len(errors), 1)
                self.assertIn("does not exist", errors[0][1])
            with self.subTest(module=module.__name__, case="not executable"):
                root = tempfile.mkdtemp(prefix="scheduler-noexec-script-")
                script = Path(root) / "jobs" / "not-executable.sh"
                script.parent.mkdir(parents=True)
                script.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
                os.chmod(script, 0o644)
                write_workflow(root, run_text="./jobs/not-executable.sh")
                errors = []
                self.assertEqual(module.scheduled_workflows(root, NOW, errors), [])
                self.assertEqual(len(errors), 1)
                self.assertIn("not executable", errors[0][1])
            with self.subTest(module=module.__name__, case="executable boundary"):
                root = tempfile.mkdtemp(prefix="scheduler-exec-script-")
                script = Path(root) / "jobs" / "run.sh"
                script.parent.mkdir(parents=True)
                script.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
                os.chmod(script, 0o755)
                write_workflow(root, run_text="./jobs/run.sh")
                errors = []
                self.assertEqual(len(module.scheduled_workflows(root, NOW, errors)), 1)
                self.assertEqual(errors, [])

    def test_heal_reports_bad_workflow_once_and_still_handles_good_one(self):
        root = tempfile.mkdtemp(prefix="scheduler-heal-bad-")
        write_workflow(
            root,
            filename="bad.yml",
            name="bad",
            crons=("7 * * * *", "7 * * * *"),
        )
        good = workflow_entry(filename="scheduled-job.yml")
        write_workflow(root, filename=good["file"], name=good["name"])
        state = str(Path(root) / "status" / "heal.json")
        old = NOW - dt.timedelta(hours=5)
        client = FakeClient(runs=[run_entry(good, started=old)])
        args = SimpleNamespace(
            repo="o/r",
            root=root,
            state=state,
            event="schedule",
            self_workflow="",
            self_name="",
            cooldown_minutes=60,
        )
        stdout = io.StringIO()
        stderr = io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            result = HM.run(args, now=NOW, client=client)
        self.assertEqual(result, 0)
        error_lines = [line for line in stderr.getvalue().splitlines() if line.startswith("Error: ")]
        self.assertEqual(len(error_lines), 1)
        self.assertIn("duplicate", error_lines[0])
        posts = client.posts()
        self.assertEqual(len(posts), 1)
        self.assertIn("scheduled-job.yml", posts[0][1])
        self.assertTrue(Path(state).exists())

    def test_heal_with_only_bad_workflow_runs_nothing(self):
        root = tempfile.mkdtemp(prefix="scheduler-heal-onlybad-")
        write_workflow(root, filename="bad.yml", name="bad", crons=("60 * * * *",))
        state = str(Path(root) / "status" / "heal.json")
        client = FakeClient()
        args = SimpleNamespace(
            repo="o/r",
            root=root,
            state=state,
            event="schedule",
            self_workflow="",
            self_name="",
            cooldown_minutes=60,
        )
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            result = HM.run(args, now=NOW, client=client)
        self.assertEqual(result, 0)
        self.assertEqual(client.calls, [])
        self.assertFalse(Path(state).exists())
        lines = [line for line in stderr.getvalue().splitlines() if line.strip()]
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("Error: "))


class HostileTextTests(unittest.TestCase):
    def test_hostile_workflow_name_is_not_executed_logged_raw_or_kept_long(self):
        root = tempfile.mkdtemp(prefix="scheduler-hostile-")
        marker = Path(root) / "pwned"
        secret = "ghp_SECRETSECRET1234567890"
        old = os.environ.get("GH_TOKEN")
        os.environ["GH_TOKEN"] = secret
        try:
            name = (
                '"$(touch %s)" `touch %s` \'quote\' %s %s'
                % (marker, marker, secret, "A" * 4000)
            )
            write_workflow(root, name=name)
            for module in (SC, HM):
                errors = []
                workflows = module.scheduled_workflows(str(root), NOW, errors)
                self.assertEqual(errors, [])
                self.assertEqual(len(workflows), 1)
                got = workflows[0]["name"]
                self.assertLessEqual(len(got), 120)
                self.assertNotIn("\n", got)
                self.assertNotIn(secret, got)
                self.assertIn("[redacted]", got)
            self.assertFalse(marker.exists())
        finally:
            if old is None:
                os.environ.pop("GH_TOKEN", None)
            else:
                os.environ["GH_TOKEN"] = old

    def test_newline_in_name_cannot_add_a_second_log_line(self):
        root = tempfile.mkdtemp(prefix="scheduler-newline-")
        folder = Path(root) / ".github" / "workflows"
        folder.mkdir(parents=True)
        (folder / "scheduled-job.yml").write_text(
            'name: "first"\nsecond line injection\non:\n  schedule:\n    - cron: "7 * * * *"\n',
            encoding="utf-8",
        )
        for module in (SC, HM):
            workflows = module.scheduled_workflows(str(root), NOW, [])
            self.assertEqual(len(workflows), 1)
            self.assertEqual(workflows[0]["name"], "first")


class StateTests(unittest.TestCase):
    def test_corrupt_and_older_state_is_refused_and_old_bytes_stay_readable(self):
        bad_shapes = (
            "{not json",
            "",
            "[]",
            json.dumps({"dispatches": {}}),
            json.dumps({"reruns": {}, "dispatches": {}, "extra": 1}),
        )
        for module in (SC, HM):
            for content in bad_shapes:
                with self.subTest(module=module.__name__, content=content[:20]):
                    root = tempfile.mkdtemp(prefix="scheduler-state-")
                    state = Path(root) / "heal.json"
                    state.write_text(content, encoding="utf-8")
                    before = state.read_bytes()
                    with self.assertRaises(module.InputError):
                        module.load_state(str(state), root, NOW)
                    self.assertEqual(state.read_bytes(), before)

    def test_full_disk_write_refuses_plainly_and_keeps_old_state(self):
        for module in (SC, HM):
            with self.subTest(module=module.__name__):
                root = tempfile.mkdtemp(prefix="scheduler-disk-")
                state = Path(root) / "heal.json"
                old = json.dumps({"reruns": {}, "dispatches": {}}) + "\n"
                state.write_text(old, encoding="utf-8")
                with mock.patch("os.replace", side_effect=OSError(errno.ENOSPC, "No space left on device")):
                    with self.assertRaises(module.InputError) as raised:
                        module.save_state(str(state), {"reruns": {}, "dispatches": {}}, root)
                self.assertIn("cannot be written", str(raised.exception))
                self.assertEqual(state.read_text(encoding="utf-8"), old)
                leftovers = [p.name for p in Path(root).iterdir() if p.name.startswith(".tmp-")]
                self.assertEqual(leftovers, [])

    def test_two_writers_at_once_skip_with_one_plain_line(self):
        for module, state_file in (
            (SC, "heal.json"),
        ):
            root = tempfile.mkdtemp(prefix="scheduler-overlap-")
            state = Path(root) / state_file
            state.parent.mkdir(parents=True, exist_ok=True)
            old = json.dumps({"reruns": {}, "dispatches": {}}) + "\n"
            state.write_text(old, encoding="utf-8")
            holder = lock_holder(REPO / ".github" / "self-check" / "self_check.py", state)
            try:
                write_workflow(root)
                fresh = NOW - dt.timedelta(minutes=5)
                client = FakeClient(runs=[run_entry(workflow_entry(), started=fresh)])
                args = SimpleNamespace(
                    repo="o/r",
                    root=root,
                    state=str(state),
                    status=str(Path(root) / "status" / "health.json"),
                    window="02:00-03:00",
                    tz="America/Chicago",
                    summary="",
                )
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    result = module.run(args, now=NOW, client=client)
                self.assertEqual(result, 0)
                self.assertEqual(client.calls, [])
                self.assertEqual(state.read_text(encoding="utf-8"), old)
                lines = out.getvalue().strip().splitlines()
                self.assertEqual(len(lines), 1)
                self.assertIn("skipped", lines[0])
                self.assertIn("lock", lines[0])
            finally:
                release_lock_holder(holder)

    def test_heal_corrupt_state_refuses_with_one_error_and_keeps_bytes(self):
        root = tempfile.mkdtemp(prefix="scheduler-heal-corrupt-")
        write_workflow(root)
        state = Path(root) / "heal.json"
        state.write_text("{not json", encoding="utf-8")
        before = state.read_bytes()
        client = FakeClient()
        args = SimpleNamespace(
            repo="o/r",
            root=root,
            state=str(state),
            event="schedule",
            self_workflow="",
            self_name="",
            cooldown_minutes=60,
        )
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            result = HM.run(args, now=NOW, client=client)
        self.assertEqual(result, 1)
        self.assertEqual(client.calls, [])
        self.assertEqual(state.read_bytes(), before)
        lines = stderr.getvalue().strip().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("Error: "))

    def test_self_check_full_disk_prints_one_plain_error_and_keeps_old_state(self):
        root = tempfile.mkdtemp(prefix="scheduler-sc-disk-")
        write_workflow(root)
        status = Path(root) / "status" / "health.json"
        state = Path(root) / "status" / "heal.json"
        status.parent.mkdir(parents=True)
        old = json.dumps({"reruns": {}, "dispatches": {}}) + "\n"
        state.write_text(old, encoding="utf-8")
        fresh = NOW - dt.timedelta(minutes=5)
        client = FakeClient(runs=[run_entry(workflow_entry(), started=fresh)])
        real_replace = os.replace
        calls = {"n": 0}

        def flaky_replace(src, dst):
            calls["n"] += 1
            if calls["n"] == 2:
                raise OSError(errno.ENOSPC, "No space left on device")
            return real_replace(src, dst)

        old_token = os.environ.get("GH_TOKEN")
        os.environ["GH_TOKEN"] = "test-token"
        stdout = io.StringIO()
        stderr = io.StringIO()
        try:
            with mock.patch.object(SC, "Client", lambda token: client), mock.patch(
                "os.replace", side_effect=flaky_replace
            ):
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    result = SC.main(
                        [
                            "run",
                            "--repo",
                            "o/r",
                            "--root",
                            root,
                            "--status",
                            str(status),
                            "--state",
                            str(state),
                            "--window",
                            "02:00-03:00",
                            "--tz",
                            "America/Chicago",
                        ]
                    )
        finally:
            if old_token is None:
                os.environ.pop("GH_TOKEN", None)
            else:
                os.environ["GH_TOKEN"] = old_token
        self.assertEqual(result, 1)
        self.assertEqual(state.read_text(encoding="utf-8"), old)
        self.assertNotIn("Traceback", stderr.getvalue())
        lines = stderr.getvalue().strip().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith("Error: "))
        self.assertIn("cannot be written", lines[0])

    def test_heal_full_disk_on_state_save_returns_one_and_keeps_old_state(self):
        root = tempfile.mkdtemp(prefix="scheduler-heal-disk-")
        write_workflow(root)
        state = Path(root) / "status" / "heal.json"
        state.parent.mkdir(parents=True)
        old = json.dumps({"reruns": {}, "dispatches": {}}) + "\n"
        state.write_text(old, encoding="utf-8")
        old_moment = NOW - dt.timedelta(hours=5)
        client = FakeClient(runs=[run_entry(workflow_entry(), started=old_moment)])
        args = SimpleNamespace(
            repo="o/r",
            root=root,
            state=str(state),
            event="schedule",
            self_workflow="",
            self_name="",
            cooldown_minutes=60,
        )
        stderr = io.StringIO()
        with mock.patch("os.replace", side_effect=OSError(errno.ENOSPC, "No space left on device")):
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(stderr):
                result = HM.run(args, now=NOW, client=client)
        self.assertEqual(result, 1)
        self.assertEqual(state.read_text(encoding="utf-8"), old)
        lines = [line for line in stderr.getvalue().splitlines() if line.startswith("Error: ")]
        self.assertEqual(len(lines), 1)
        self.assertIn("cannot save state", lines[0])

    def test_heal_skips_when_another_writer_holds_the_lock(self):
        root = tempfile.mkdtemp(prefix="scheduler-overlap-heal-")
        state = Path(root) / "heal.json"
        state.parent.mkdir(parents=True, exist_ok=True)
        write_workflow(root)
        holder = lock_holder(REPO / ".github" / "self-check" / "heal_missed_schedules.py", state)
        try:
            client = FakeClient()
            args = SimpleNamespace(
                repo="o/r",
                root=root,
                state=str(state),
                event="schedule",
                self_workflow="",
                self_name="",
                cooldown_minutes=60,
            )
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                result = HM.run(args, now=NOW, client=client)
            self.assertEqual(result, 0)
            self.assertEqual(client.calls, [])
            self.assertFalse(state.exists())
            lines = out.getvalue().strip().splitlines()
            self.assertEqual(len(lines), 1)
            self.assertIn("skipped", lines[0])
            self.assertIn("lock", lines[0])
        finally:
            release_lock_holder(holder)


class MissedTickTests(unittest.TestCase):
    def test_heal_catches_up_once_and_keeps_cooldown(self):
        root = tempfile.mkdtemp(prefix="scheduler-missed-")
        write_workflow(root, filename="scheduled-job.yml", name="schedule")
        state = Path(root) / "status" / "heal.json"
        old = NOW - dt.timedelta(hours=5)
        runs = [run_entry(workflow_entry(), started=old)]
        args = SimpleNamespace(
            repo="o/r",
            root=root,
            state=str(state),
            event="schedule",
            self_workflow="",
            self_name="",
            cooldown_minutes=60,
        )
        client = FakeClient(runs=runs)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(HM.run(args, now=NOW, client=client), 0)
        self.assertEqual(len(client.posts()), 1)
        self.assertIn("dispatched", out.getvalue())
        saved = json.loads(state.read_text(encoding="utf-8"))
        self.assertIn("heal|o/r|.github/workflows/scheduled-job.yml", saved["dispatches"])
        self.assertIn("o/r|schedule|2026-12-19", saved["dispatches"])
        client2 = FakeClient(runs=runs)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(HM.run(args, now=NOW + dt.timedelta(minutes=10), client=client2), 0)
        self.assertEqual(client2.posts(), [])

    def test_self_check_late_job_catches_up_once_per_day(self):
        workflows = [workflow_entry()]
        runs = [run_entry(workflows[0], started=NOW - dt.timedelta(hours=5))]
        report = SC.assess("o/r", workflows, runs, NOW)
        self.assertEqual(len(report["late"]), 1)
        client = FakeClient()
        state = {"reruns": {}, "dispatches": {}}
        self.assertEqual(SC.heal(client, report, state, NOW), 1)
        self.assertEqual(len(client.posts()), 1)
        self.assertEqual(SC.heal(client, report, state, NOW), 0)
        self.assertEqual(len(client.posts()), 1)


class FailureHandlingTests(unittest.TestCase):
    def test_failure_timeout_and_startup_failure_rerun_once_each(self):
        workflows = [
            workflow_entry("fail", "a.yml"),
            workflow_entry("hang", "b.yml"),
            workflow_entry("startup", "c.yml"),
        ]
        runs = [
            run_entry(workflows[0], run_id=1, conclusion="failure"),
            run_entry(workflows[1], run_id=2, conclusion="timed_out"),
            run_entry(workflows[2], run_id=3, conclusion="startup_failure"),
        ]
        report = SC.assess("o/r", workflows, runs, NOW)
        self.assertEqual(
            sorted(item["workflow"] for item in report["failed"]),
            ["fail", "hang", "startup"],
        )
        client = FakeClient()
        state = {"reruns": {}, "dispatches": {}}
        self.assertEqual(SC.heal(client, report, state, NOW), 3)
        self.assertEqual(len(client.posts()), 3)
        self.assertEqual(SC.heal(client, report, state, NOW), 0)
        self.assertEqual(len(client.posts()), 3)

    def test_failed_rerun_500_stops_the_run(self):
        report = {
            "repo": "o/r",
            "newest": None,
            "late": [],
            "failed": [
                {"workflow": "first", "run_id": 1, "conclusion": "failure"},
                {"workflow": "second", "run_id": 2, "conclusion": "failure"},
            ],
            "healed": [],
            "skipped": [],
        }

        def post_effect(path, data):
            if "/runs/1/rerun" in path:
                raise RuntimeError("HTTP 500 on POST rerun")
            return {}

        client = FakeClient(post_effect=post_effect)
        state = {"reruns": {}, "dispatches": {}}
        with self.assertRaisesRegex(RuntimeError, "HTTP 500"):
            SC.heal(client, report, state, NOW)
        self.assertEqual(report["healed"], [])
        self.assertEqual(report["skipped"], [])
        self.assertEqual(state["reruns"], {})
        self.assertEqual(len(client.posts()), 1)

    def test_failed_dispatch_500_stops_the_run(self):
        report = {
            "repo": "o/r",
            "newest": None,
            "late": [
                {"workflow": "first", "file": "a.yml", "last": None, "reason": "no run on main"},
                {"workflow": "second", "file": "b.yml", "last": None, "reason": "no run on main"},
            ],
            "failed": [],
            "healed": [],
            "skipped": [],
        }

        def post_effect(path, data):
            if "a.yml" in path:
                raise RuntimeError("HTTP 500 on POST dispatch")
            return {}

        client = FakeClient(post_effect=post_effect)
        state = {"reruns": {}, "dispatches": {}}
        with self.assertRaisesRegex(RuntimeError, "HTTP 500"):
            SC.heal(client, report, state, NOW)
        self.assertEqual(report["healed"], [])
        self.assertEqual(report["skipped"], [])
        self.assertEqual(state["dispatches"], {})
        self.assertEqual(len(client.posts()), 1)

    def test_success_conclusion_is_trusted_policy(self):
        # POLICY: the scheduler reads the GitHub run conclusion. A job that
        # prints an error but exits 0 has conclusion "success" and is not
        # reported as failed. Such a job must exit non-zero to alarm.
        workflows = [workflow_entry()]
        fresh = run_entry(workflows[0], conclusion="success", started=NOW - dt.timedelta(minutes=5))
        report = SC.assess("o/r", workflows, [fresh], NOW)
        self.assertEqual(report["failed"], [])
        self.assertEqual(report["late"], [])


class RepositoryWorkflowTests(unittest.TestCase):
    def test_live_scheduled_workflows_are_valid_to_the_scheduler(self):
        for module in (SC, HM):
            errors = []
            workflows = module.scheduled_workflows(str(REPO), NOW, errors)
            self.assertEqual(errors, [])
            self.assertEqual(
                sorted(item["file"] for item in workflows),
                [
                    "alert-guard.yml",
                    "carrier-sync-drift.yml",
                    "complexity.yml",
                    "heal-schedules.yml",
                    "scheduled-job.yml",
                    "self-check.yml",
                ],
            )


if __name__ == "__main__":
    unittest.main()
