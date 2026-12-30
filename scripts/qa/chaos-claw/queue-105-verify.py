"""Validate bounded observations from one isolated queue-105 invocation; emit only the verified subset."""
import json
import os
import re
import runpy
import time
from pathlib import Path

# Immutable parent implementation: bounded regular-file reads, no symlinks or duplicate JSON keys.
read_observation = runpy.run_path(str(Path(__file__).with_name("chat-state-039-verify.py")))["read_observation"]
SUITE = "src/gateway/server.chat-queued-text-contract.product.test.ts"
TITLE = "delivers one source final for queued WebChat text with the answer in committed history"
PARENT = "ed13f1ce05929c59223944a685da05a03232ec51"
PRODUCT = "1d192703af089e713df2414981e343d5f0578b05"
TREE = "400dddbe6b38058dd77f82bb2daa14cbd61b638c"
KEY = "agent:main:queue-105"
A, B = "queue-text-first", "queue-text-second"
PROMPT = {A: "Read the amber card.", B: "Read the blue card."}
ANSWER = {A: "Amber card read.", B: "Blue card read."}


def need(ok, reason):
    if not ok:
        raise ValueError(reason)


def fields(d, names):
    need(type(d) is dict and set(d) == set(names.split()), "missing/unexpected observation fields")


def same(a, b):
    # JSON true and 1 must never be interchangeable in an evidence record.
    encode = lambda value: json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":"))
    need(encode(a) == encode(b), "observation mismatch")


def integer(n, lo=0, hi=256):
    need(type(n) is int and lo <= n <= hi, "invalid count or ordering")


def ident(value):
    need(type(value) is str and re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", value), "invalid identity")
    return value


def reporter(report):
    need(report["success"] is True, "Vitest did not pass")
    for k, n in [("numTotalTests", 1), ("numPassedTests", 1), ("numFailedTests", 0),
                 ("numPendingTests", 0), ("numTodoTests", 0), ("numFailedTestSuites", 0)]:
        same(report[k], n)
    suite, = report["testResults"]
    same(suite["name"], "/workspace/" + SUITE)
    same(suite["status"], "passed")
    assertion, = suite["assertionResults"]
    expected = dict(title=TITLE, fullName=TITLE, ancestorTitles=[], failureMessages=[], status="passed")
    same({k: assertion[k] for k in expected}, expected)
    if "retryCount" in assertion:
        same(assertion["retryCount"], 0)
    return {"suite": SUITE, **expected, "passed": 1, "retryLimit": 0}


def verify():
    root = Path(os.environ["RUNNER_TEMP"]) / "queue-105"
    out = root / "out"
    sha, run = os.environ["GITHUB_SHA"], os.environ["GITHUB_RUN_ID"]
    need(re.fullmatch(r"[a-f0-9]{40}", sha) and re.fullmatch(r"[1-9][0-9]{0,19}", run) and
         os.environ["GITHUB_RUN_ATTEMPT"] == "1", "invalid dispatch identity")
    need(re.fullmatch(r"[0-9]{10}", os.environ["DEADLINE"]) and
         time.time() < int(os.environ["DEADLINE"]) - 60, "dispatch budget expired")
    expected = {"harness": sha, "product": PRODUCT, "tree": TREE, "run": run, "attempt": "1"}
    entry, entry_hash = read_observation(out, "entry.json", 1024)
    same(entry, expected)
    raw, report_hash = read_observation(out, "vitest.json", 1_000_000)
    selected = reporter(raw)
    d, obs_hash = read_observation(out, "observations.json", 8192)
    fields(d, "identity key sessionId senderId observerId attached sends admission providers releaseAmber "
              "held releaseBlue finals atFinal stored settlementFence afterSettlement storedAfterSettlement detached")
    same(d["identity"], expected)
    same(d["key"], KEY)
    session = ident(d["sessionId"])
    writer, recipient = ident(d["senderId"]), ident(d["observerId"])
    need(writer != recipient, "not an independent recipient")
    ids, ticks = [], []
    def req(record):
        ids.append(ident(record["requestId"]))
    def stamp(n):
        integer(n, 1, 2**53 - 1)
        ticks.append(n)
        return n
    for label, state in [("attached", True), ("detached", False)]:
        x = d[label]
        fields(x, "requestId at key subscribed")
        req(x)
        stamp(x["at"])
        same([x["key"], x["subscribed"]], [KEY, state])
    sent_a, sent_b = d["sends"]
    for source, x in zip((A, B), (sent_a, sent_b), strict=True):
        fields(x, "requestId sent at key source status")
        req(x)
        need(stamp(x["sent"]) < stamp(x["at"]), "invalid send acknowledgment order")
        same([x["key"], x["source"], x["status"]], [KEY, source, "started"])
    admission = d["admission"]
    fields(admission, "at requestId key sessionId receipt row providers terminals")
    req(admission)
    stamp(admission["at"])
    same([admission["key"], admission["sessionId"], admission["providers"], admission["terminals"]],
         [KEY, session, 1, 0])
    same(admission["receipt"], {"runId": B, "state": "pending", "queued": True})
    row = admission["row"]
    same(row, {"id": ident(row["id"]), "runId": B, "state": "queued", "queued": True,
               "role": "user", "text": PROMPT[B]})
    p1, p2 = d["providers"]
    for i, (source, p) in enumerate(zip((A, B), (p1, p2), strict=True), 1):
        fields(p, "arrived ordinal prompt finish")
        same([p["ordinal"], p["prompt"]], [i, PROMPT[source]])
        need(stamp(p["arrived"]) < stamp(p["finish"]), "provider observation order")
    held = d["held"]
    fields(held, "at storageAt requestId historyAnswers storedAnswers terminals")
    req(held)
    stamp(held["at"])
    stamp(held["storageAt"])
    same([held["historyAnswers"], held["storedAnswers"], held["terminals"]], [0, 0, 0])
    release1, release2, fence = (stamp(d[k]) for k in ("releaseAmber", "releaseBlue", "settlementFence"))
    need(d["attached"]["at"] < sent_a["sent"] < p1["arrived"] < sent_b["sent"] and
         sent_a["at"] < sent_b["sent"] < sent_b["at"] < admission["at"] < release1 and
         release1 < p1["finish"] < p2["arrived"] < held["at"] < held["storageAt"] < release2 < p2["finish"],
         "queue admission / provider gates out of order")
    need(len(d["finals"]) == 2, "unexpected terminal count")
    finals = {}
    for f in d["finals"]:
        body = f["body"]
        need(body in ("inline-answer", "lifecycle-only"), "unknown final variant")
        fields(f, "at key source state seq body" + (" answer" if body == "inline-answer" else ""))
        source = f["source"]
        need(source in (A, B) and source not in finals, "wrong or duplicate terminal source")
        same([f["key"], f["state"]], [KEY, "final"])
        integer(f["seq"], 0, 2**53 - 1)
        need((p1 if source == A else p2)["finish"] < stamp(f["at"]) < d["detached"]["at"],
             "early terminal or observer detached")
        if body == "inline-answer":
            same(f["answer"], ANSWER[source])
        finals[source] = f
    before, stored, after = d["atFinal"], d["stored"], d["afterSettlement"]
    stored_after = d["storedAfterSettlement"]
    for s in (before, stored, after, stored_after):
        history = s is before or s is after
        fields(s, "at key sessionId matches user assistant" + (" requestId pendingCount consumed" if history else ""))
        same([s["key"], s["sessionId"]], [KEY, session])
        stamp(s["at"])
        same(s["matches"], {"users": 1, "answers": 1, "sources": 1})
        u, a = s["user"], s["assistant"]
        same(u, {"id": ident(u["id"]), "index": u["index"], "role": "user", "text": PROMPT[B], "inputKey": B + ":user"})
        same(a, {"id": ident(a["id"]), "index": a["index"], "role": "assistant", "text": ANSWER[B], "source": B})
        integer(u["index"])
        integer(a["index"])
        need(u["index"] < a["index"] and u["id"] != a["id"], "incorrect committed row order")
        if history:
            req(s)
            same(s["pendingCount"], 0)
            same(s["consumed"], {"runId": B, "state": "consumed", "consumedByEventId": u["id"]})
    for k in ("user", "assistant"):
        same([before[k]["id"], after[k]["id"], stored_after[k]["id"]], [stored[k]["id"]] * 3)
    need(finals[B]["at"] < before["at"] < stored["at"] < fence < after["at"] < stored_after["at"] < d["detached"]["at"],
         "final / storage / settlement observation order")
    need(len(ids) == len(set(ids)) and not set(ids).intersection((A, B, session, writer, recipient)) and
         len(ticks) == len(set(ticks)), "ambiguous observation joins")
    receipt = dict(profile="queue-105", signedParent=PARENT, priorRun="52847012999",
                   reporter=selected, reportSha256=report_hash, observationsSha256=obs_hash,
                   entrySha256=entry_hash, observations=d)
    encoded = (json.dumps(receipt, separators=(",", ":"), allow_nan=False) + "\n").encode("ascii")
    need(len(encoded) <= 8192, "oversized receipt")
    with (root / "receipt.json").open("xb") as dest:
        dest.write(encoded)


if __name__ == "__main__":
    verify()
