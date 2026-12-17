"""Frozen selector cases; the oracle is the supplied expectation, never a second parser."""
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from worker.contract import F, TITLE
from worker.stream_receipt import Logs
from worker.selector_mapper import selector_observation


def exercise(check, group, base, case, result):
    check.assertEqual((base["expectedFile"], base["expectedTitle"]), (F, TITLE))
    fields = {"ownerLines", "caseLines", "caseCountsFromVerbose", "summary"}
    if group == "mapper":
        check.assertFalse(set(case) - fields - {"id", "expectedSelectorExit"})
        inputs = {k: case.get(k, base[k]) for k in fields}
    else:
        check.assertEqual(set(case), {"name", "caseTitleSuffix", "expectedSelectorExit"})
        inputs = {"ownerLines": [base["ownerStderr"]], "caseLines": [base["row"] + case["caseTitleSuffix"]],
                  "caseCountsFromVerbose": base["caseCountsFromVerbose"], "summary": base["summary"]}
    with TemporaryDirectory() as tmp:
        rd = Path(tmp).resolve()
        logs = Logs(rd, "test")
        stderr = ("\n".join(inputs["ownerLines"]) + "\n").encode("utf-8")
        stdout = ("\n".join([*inputs["caseLines"], *inputs["summary"]]) + "\n").encode("utf-8")
        for channel,raw in [("stdout",stdout),("stderr",stderr)]:
            logs.push(channel,raw[:7]);logs.push(channel,raw[7:])
        logs.close()
        sha = hashlib.sha256(stderr).hexdigest()
        terminal = {"streamBytes": {"stderr": len(stderr), "stdout": len(stdout)},
                    "caseCountsFromVerbose": inputs["caseCountsFromVerbose"], "vitestStartSeen": True,
                    "signals": [], "launchSignal": None, "primaryError": None, "secondaryErrors": [],
                    "monitorDisposition": "completed", "stopReason": None, "deadlineReached": False,
                    "wrapperExit": 0, "stockContainerAgreedExit": 0}
        observed = selector_observation(rd, terminal, {"monitorExit": 0})
    result.update(actual=observed, causal={"owner": "worker.selector_mapper.selector_observation",
                  "ownerLines": inputs["ownerLines"], "caseLines": inputs["caseLines"],
                  "counts": inputs["caseCountsFromVerbose"], "totals": inputs["summary"], "stderrSha256": sha})
    check.assertEqual(observed.get("stderrSha256"), sha)
    check.assertEqual(observed["exit"], case["expectedSelectorExit"])
    if case["expectedSelectorExit"] is not None:
        check.assertIs(type(observed["exit"]), int)
        check.assertEqual(observed["provenance"], "project-runner single-shard completion")
        check.assertEqual(observed["completionLineCount"], 1)
    elif "summary" in case:
        check.assertIn(observed.get("reason"), ("ambiguous Test Files", "ambiguous Tests"))
    elif "ownerLines" in case and "caseLines" not in case:
        check.assertEqual(observed.get("reason"), "no unique normal single-shard completion")
    else:
        check.assertEqual(observed.get("reason"), "selector identity/count mismatch")
