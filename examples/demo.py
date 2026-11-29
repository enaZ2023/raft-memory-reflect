"""Scripted caller for a reproducible MCP demo. No model, network or Raft history."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def demo():
    with tempfile.TemporaryDirectory() as tmp:
        cmd = [
            sys.executable,
            "-m",
            "reflect",
            "--db",
            str(Path(tmp) / "demo.db"),
            "--agent",
            "demo-agent",
            "--scope",
            "RestSets",
        ]

        def admin(*args):
            return json.loads(
                subprocess.check_output(cmd + list(args), cwd=ROOT, text=True)
            )

        admin("ingest", str(ROOT / "examples/evidence.json"))
        with subprocess.Popen(
            cmd + ["serve"],
            cwd=ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        ) as proc:

            def send(req):
                proc.stdin.write(json.dumps(dict(jsonrpc="2.0", **req)) + "\n")
                proc.stdin.flush()

            def request(method, params):
                send(dict(id=1, method=method, params=params))
                return json.loads(proc.stdout.readline())["result"]

            def call(name, **args):
                result = request("tools/call", dict(name=name, arguments=args))
                if result.get("isError"):
                    raise ValueError(result["content"][0]["text"])
                return json.loads(result["content"][0]["text"])

            try:
                request(
                    "initialize",
                    dict(
                        protocolVersion="2025-06-18",
                        capabilities={},
                        clientInfo=dict(name="demo", version="1"),
                    ),
                )
                send(dict(method="notifications/initialized"))
                assert len(request("tools/list", {})["tools"]) == 7
                page = call("activity")
                token = page["batch"]
                assert [m["id"] for m in page["messages"]] == [
                    "demo-1",
                    "demo-2",
                    "demo-3",
                ]
                record = dict(
                    action="record", evidence=["demo-1"], reason="仅限本轮试用"
                )
                proposal = dict(
                    action="merge",
                    base=0,
                    key="home.button",
                    value="完成",
                    evidence=["demo-2", "demo-3"],
                    reason="用户明确规定后续文案；第三条仅为复述",
                )
                try:
                    call(
                        "submit",
                        batch=token,
                        decisions=[record, dict(proposal, action="synthesize")],
                    )
                except ValueError as e:
                    assert "independent origins" in str(e)
                else:
                    raise AssertionError("Retelling counted as a second source")
                assert call("activity")["cursor"] == 0
                result = call("submit", batch=token, decisions=[record, proposal])
                assert (
                    call("submit", batch=token, decisions=[record, proposal]) == result
                )
                assert call("memory") == {}
                assert call("activity")["batch"] is None
                print("Notes (not durable facts):", call("records"))
                print("Review:", call("review"))
                pid = result["proposals"][0]
                print("Operator accepts:", admin("apply", pid))
                assert call("memory")["home.button"]["value"] == "完成"
                print("Operator reverts:", admin("revert", "home.button", "1"))
                print("History:", call("history"))
            finally:
                proc.stdin.close()
    print(
        "Demo passed: one record, one pending proposal, duplicate replay unchanged, explicit approval and rollback."
    )


if __name__ == "__main__":
    demo()
