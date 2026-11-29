import tempfile
import unittest
from pathlib import Path
from reflect.store import Store


class Flow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "demo.sqlite"
        self.s = Store(self.path, "Jack", "RestSets")
        self.addCleanup(self.s.close)
        self.s.ingest(
            [
                dict(id="a", text="Use 完成 from now on"),
                dict(id="b", text="A repeats this decision", origin="a"),
            ]
        )

    def decision(self, kind="merge", ids=None):
        return dict(
            action=kind,
            evidence=ids or ["a", "b"],
            reason="Explicit continuing decision",
            key="label",
            value="完成",
            base=0,
        )

    def test_atomic_replay_and_versions(self):
        batch = self.s.activity()["batch"]
        with self.assertRaises(ValueError):
            self.s.submit(batch, [self.decision("synthesize")])
        self.assertEqual(self.s.activity()["batch"], batch)
        result = self.s.submit(batch, [self.decision()])
        pid = result["proposals"][0]
        self.assertEqual(self.s.submit(batch, [self.decision()]), result)
        self.assertEqual(self.s.memory(), {})
        self.assertIsNone(self.s.activity()["batch"])
        self.s.apply(pid)
        self.assertEqual(self.s.memory()["label"]["value"], "完成")
        self.s.apply(pid)
        self.assertEqual(len(self.s.history()), 1)
        self.s.revert("label", 1)
        self.assertIsNone(self.s.memory()["label"]["value"])
        self.assertEqual(len(self.s.history()), 2)

    def test_binding(self):
        for agent, scope in [("Betty", "RestSets"), ("Jack", "Other")]:
            with self.assertRaises(ValueError):
                Store(self.path, agent, scope)

    def test_new_evidence_and_conflicts(self):
        batch = self.s.activity()["batch"]
        self.s.ingest([dict(id="c", text="Only for this build")])
        p = self.s.submit(batch, [self.decision()])["proposals"][0]
        page = self.s.activity()
        self.assertEqual([m["id"] for m in page["messages"]], ["c"])
        p2 = self.s.submit(page["batch"], [self.decision(ids=["c"])])["proposals"][0]
        self.s.apply(p)
        with self.assertRaises(ValueError):
            self.s.apply(p2)

    def test_coverage_rollback_and_page_limit(self):
        self.s.ingest([dict(id=str(i), text="sample") for i in range(30)])
        page = self.s.activity()
        self.assertEqual(len(page["messages"]), 25)
        with self.assertRaises(ValueError):
            self.s.submit(page["batch"], [self.decision()])
        self.assertEqual(self.s.review(), [])
        self.assertEqual(self.s.activity()["cursor"], 0)
        record = dict(
            action="record",
            reason="One-off request",
            evidence=[m["id"] for m in page["messages"]],
        )
        self.s.submit(page["batch"], [record])
        self.assertEqual(len(self.s.activity()["messages"]), 7)
        self.assertEqual(self.s.records()[0]["decision"], record)

    def test_restart_and_idempotent_ingest(self):
        first = self.s.activity()
        self.s.ingest([dict(id="a", text="Use 完成 from now on")])
        other = Store(self.path, "Jack", "RestSets")
        self.addCleanup(other.close)
        self.assertEqual(other.activity(), first)
        with self.assertRaises(ValueError):
            self.s.ingest([dict(id="a", text="different")])
        pid = other.submit(first["batch"], [self.decision()])["proposals"][0]
        self.assertEqual(self.s.review()[0]["id"], pid)

    def test_synthesis_and_supersession(self):
        self.s.ingest([dict(id="c", text="Independent confirmation")])
        page = self.s.activity()
        first = self.s.submit(
            page["batch"], [self.decision("synthesize", ["a", "b", "c"])]
        )["proposals"][0]
        self.s.apply(first)
        self.s.ingest([dict(id="d", text="Replace label with 下一组")])
        update = dict(self.decision("supersede", ["d"]), value="下一组", base=1)
        second = self.s.submit(self.s.activity()["batch"], [update])["proposals"][0]
        self.assertEqual(self.s.review()[-1]["before"], "完成")
        self.s.apply(second)
        self.assertEqual(self.s.memory()["label"]["value"], "下一组")
        self.s.revert("label", 2)
        self.assertEqual(self.s.memory()["label"]["value"], "完成")
