from pathlib import Path

path = Path("tests/test_scheduler.py")
text = path.read_text(encoding="utf-8")

old_rerun = '''    def test_one_failed_rerun_does_not_stop_the_next_failed_job(self):
        workflows = [
            workflow_entry("first", "a.yml"),
            workflow_entry("second", "b.yml"),
        ]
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
        performed = SC.heal(client, report, state, NOW)
        self.assertEqual(performed, 1)
        self.assertEqual([item["workflow"] for item in report["healed"]], ["second"])
        self.assertEqual(report["skipped"][0]["workflow"], "first")
'''

new_rerun = '''    def test_failed_rerun_500_stops_the_run(self):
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
'''

old_dispatch = '''    def test_one_failed_dispatch_does_not_stop_the_next_late_job(self):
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
        performed = SC.heal(client, report, state, NOW)
        self.assertEqual(performed, 1)
        self.assertEqual(report["healed"][0]["workflow"], "second")
'''

new_dispatch = '''    def test_failed_dispatch_500_stops_the_run(self):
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
'''

assert old_rerun in text, "rerun block missing"
assert old_dispatch in text, "dispatch block missing"
text = text.replace(old_rerun, new_rerun, 1).replace(old_dispatch, new_dispatch, 1)
path.write_text(text, encoding="utf-8")
print("updated tests/test_scheduler.py")
