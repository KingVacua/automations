#!/usr/bin/env python3
"""Fail when the committed self-check.yml is not what the template renders.

The template `.github/self-check/self_check.py` writes the workflow from two
cron lines. This check reads those two lines from the committed workflow,
renders the workflow again, and compares the two texts. A template change
without a new render, or a hand edit of the workflow, fails here.

Run it from the repository root:

    python3 .github/self-check/check_template.py
"""

import difflib
import importlib.util
import os
import re
import sys

WORKFLOW = os.path.join(".github", "workflows", "self-check.yml")
TEMPLATES = (
    os.path.join(".github", "self-check", "self_check.py"),
    os.path.join("scripts", "self_check.py"),
)
CRON = re.compile(r"^\s+- cron: '([^']+)'$", re.MULTILINE)


def load(path):
    """Import one template file and return its module."""
    name = "self_check_template_" + re.sub(r"\W", "_", path)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def difference(committed, rendered, limit=40):
    """The first lines that differ, as a unified diff."""
    diff = difflib.unified_diff(
        committed.splitlines(),
        rendered.splitlines(),
        "committed " + WORKFLOW,
        "rendered by the template",
        lineterm="",
        n=2,
    )
    return list(diff)[:limit]


def main():
    if not os.path.isfile(WORKFLOW):
        print("::error title=Self-check template::%s is missing." % WORKFLOW)
        return 1
    with open(WORKFLOW, encoding="utf-8") as handle:
        committed = handle.read()
    crons = CRON.findall(committed)
    if len(crons) != 2:
        print(
            "::error title=Self-check template::%s must hold two cron lines, and it holds %d."
            % (WORKFLOW, len(crons))
        )
        return 1
    templates = [path for path in TEMPLATES if os.path.isfile(path)]
    if not templates:
        print("::error title=Self-check template::No template found at %s." % " or ".join(TEMPLATES))
        return 1
    failed = 0
    for path in templates:
        rendered = load(path).workflow_text(crons[0], crons[1])
        if rendered == committed:
            print("OK %s renders %s exactly." % (path, WORKFLOW))
            continue
        failed += 1
        print(
            "::error title=Self-check template::%s does not render %s. Render the workflow and commit the result."
            % (path, WORKFLOW)
        )
        for line in difference(committed, rendered):
            print(line)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
