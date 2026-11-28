"""Pure release planning; no network or side effects."""
import json
import re
import sys
import unittest
from pathlib import Path


def push_pathspecs(workflow):
    # The push path list is written as JSON, a subset of YAML.
    match = re.search(r"(?m)^  push:\n(?:^    [^\n]*\n)*?^    paths: (\[[^\]]+\])$", workflow)
    if not match:
        raise ValueError("Expected a JSON array at on.push.paths")
    included, *excluded = json.loads(match[1])
    if not re.fullmatch(r"(?:[\w.-]+/)+\*\*", included) or any(
        not re.fullmatch(r"![\w./-]+", path) for path in excluded
    ):
        raise ValueError("Expected one recursive push path followed by literal exclusions")
    return [f":(top,glob){included}", *(f":(top,exclude,glob){path[1:]}" for path in excluded)]


def plan(pages, version, minimum, sha, scheduled, overlay_changed=None):
    if type(minimum) is not int or minimum < 1:
        raise ValueError("minimum revision must be a positive integer")
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Expected stable upstream version")
    prefix = "zh-" + version + "-r"
    revisions = {}
    for page in pages:
        for release in page:
            tag = release.get("tag_name")
            if not isinstance(tag, str):
                raise ValueError("Release API returned a missing or non-string tag_name")
            match = re.fullmatch(re.escape(prefix) + r"([1-9][0-9]*)", tag)
            if not match:
                continue
            n = int(match.group(1))
            if n in revisions:
                raise ValueError("Duplicate release tag: " + release["tag_name"])
            revisions[n] = release
    latest_published = max((n for n, v in revisions.items() if not v["draft"]), default=0)
    matching = [n for n, v in revisions.items() if n >= minimum and v["draft"] and v["target_commitish"] == sha]
    if not matching and scheduled and latest_published >= minimum:
        if overlay_changed is None:
            return {"compare_tag": prefix + str(latest_published)}
        if not overlay_changed:
            return {"build": False, "sync": False, "tag": ""}
    n = max(matching) if matching else max([minimum - 1, *revisions]) + 1
    return {"build": True, "sync": latest_published == 0, "tag": prefix + str(n)}


class PlanTests(unittest.TestCase):
    def test_scheduled_stale_draft(self):
        stale = {"tag_name": "zh-v1.2.3-r1", "draft": True, "target_commitish": "old"}
        args = ("v1.2.3", 1, "new", True)
        self.assertEqual(plan([[stale]], *args)["tag"], "zh-v1.2.3-r2")
        published = dict(stale, tag_name="zh-v1.2.3-r2", draft=False)
        self.assertEqual(plan([[stale, published]], *args, overlay_changed=False),
                         {"build": False, "sync": False, "tag": ""})

    def test_scheduled_overlay_change(self):
        public = {"tag_name": "zh-v1.2.3-r1", "draft": False, "target_commitish": "old"}
        args = ("v1.2.3", 1, "new", True)
        self.assertEqual(plan([[public]], *args), {"compare_tag": "zh-v1.2.3-r1"})
        self.assertEqual(plan([[public]], *args, overlay_changed=True),
                         {"build": True, "sync": False, "tag": "zh-v1.2.3-r2"})
        self.assertEqual(plan([[public]], *args, overlay_changed=False),
                         {"build": False, "sync": False, "tag": ""})
        r2 = dict(public, tag_name="zh-v1.2.3-r2")
        r10 = dict(public, tag_name="zh-v1.2.3-r10", target_commitish="new")
        stale = dict(public, tag_name="zh-v1.2.3-r11", draft=True)
        self.assertEqual(plan([[r10, stale], [r2, public]], *args), {"compare_tag": "zh-v1.2.3-r10"})

    def test_resume_and_manual(self):
        draft = {"tag_name": "zh-v1.2.3-r3", "draft": True, "target_commitish": "new"}
        public = dict(draft, tag_name="zh-v1.2.3-r1", draft=False, target_commitish="old")
        next_draft = dict(draft, tag_name="zh-v1.2.3-r2")
        self.assertEqual(plan([[draft]], "v1.2.3", 1, "new", True)["tag"], draft["tag_name"])
        self.assertEqual(plan([[next_draft, public]], "v1.2.3", 1, "new", True),
                         {"build": True, "sync": False, "tag": next_draft["tag_name"]})
        self.assertEqual(plan([[draft, public]], "v1.2.3", 1, "new", False)["tag"], draft["tag_name"])
        self.assertEqual(plan([[public]], "v1.2.3", 1, "new", False)["tag"], "zh-v1.2.3-r2")

    def test_invalid_inputs(self):
        for minimum in (0, -1, True, 1.5):
            with self.subTest(minimum=minimum), self.assertRaises(ValueError):
                plan([[]], "v1.2.3", minimum, "new", True)
        with self.assertRaisesRegex(ValueError, "tag_name"):
            plan([[{"tag_name": None}]], "v1.2.3", 1, "new", True)
        with self.assertRaisesRegex(ValueError, "stable upstream"):
            plan([[]], "v1.2.3-rc1", 1, "new", True)

    def test_empty_bump_duplicates(self):
        self.assertTrue(plan([[]], "v1.2.3", 1, "new", True)["sync"])
        public = {"tag_name": "zh-v1.2.3-r1", "draft": False, "target_commitish": "old"}
        self.assertEqual(plan([[public]], "v1.2.3", 2, "new", True)["tag"], "zh-v1.2.3-r2")
        with self.assertRaises(ValueError):
            plan([[public], [public]], "v1.2.3", 1, "new", True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--test"]:
        unittest.main(argv=[sys.argv[0]])
    elif sys.argv[1:] == ["--push-pathspecs"]:
        workflow = Path(__file__).resolve().parents[2] / ".github/workflows/zh-release.yml"
        sys.stdout.reconfigure(newline="\n")
        print(*push_pathspecs(workflow.read_text(encoding="utf-8")), sep="\n")
    else:
        version, minimum, sha, event, *comparison = sys.argv[1:]
        overlay_changed, = comparison or [None]
        changed = {None: None, "true": True, "false": False}[overlay_changed]
        print(json.dumps(plan(json.load(sys.stdin), version, int(minimum), sha, event == "schedule", changed)))
