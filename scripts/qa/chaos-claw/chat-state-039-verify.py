import hashlib
import json
import os
import re
import stat
import time
from pathlib import Path

SUITE = "src/gateway/server.sessions.store-rpc.test.ts"
TITLE = "chat-state-039 correlates three unkeyed public writes with finals and transcript rows"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def read_observation(directory, name, limit):
    flags = os.O_NOFOLLOW | os.O_RDONLY | os.O_NONBLOCK
    base = os.open(directory, flags | os.O_DIRECTORY)
    try:
        with os.fdopen(os.open(name, flags, dir_fd=base), "rb") as source:
            meta = os.fstat(source.fileno())
            require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, "not a regular observation")
            data = source.read(limit + 1)
            require(0 < len(data) <= limit, "unexpected observation size")
    finally:
        os.close(base)
    def unique(pairs):
        record = dict(pairs)
        require(len(record) == len(pairs), "duplicate JSON key")
        return record

    return json.loads(data, object_pairs_hook=unique), hashlib.sha256(data).hexdigest()


KEY = "agent:main:chat-state-039"
UUID4 = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"


def matches(pattern, value):
    return type(value) is str and re.fullmatch(pattern, value) is not None


def fields(record, names):
    require(type(record) is dict and set(record) == set(names.split()), "unexpected observation fields")


def count(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def reporter_assertion(report):
    require(report["success"] is True and count(report["numPassedTests"], 1, 1) and
            count(report["numFailedTests"], 0, 0) and count(report["numFailedTestSuites"], 0, 0),
            "exactly one passing test required")
    suite, = report["testResults"]
    require(suite["name"] == "/workspace/" + SUITE and suite["status"] == "passed", "wrong suite")
    active = [t for t in suite["assertionResults"] if t["status"] not in ("skipped", "pending", "todo", "disabled")]
    test, = active
    require(test["title"] == TITLE and test["status"] == "passed" and test["ancestorTitles"] == [] and
            test["fullName"] == TITLE and test["failureMessages"] == [], "wrong reporter assertion")
    assertion = {k: test[k] for k in ("title", "fullName", "ancestorTitles", "status", "failureMessages")}
    if "retryCount" in test:
        require(count(test["retryCount"], 0, 0), "retried test")
        assertion["retryCount"] = test["retryCount"]
    return {"name": suite["name"], "status": suite["status"], "assertion": assertion}


def validate_message(message, text):
    fields(message, "role content")
    require(message["role"] == "assistant" and type(message["content"]) is list and
            len(message["content"]) == 1, "unexpected message body")
    part, = message["content"]
    fields(part, "type text")
    require(part["type"] == "text" and part["text"] == text, "unexpected text part")


def verify():
    root = Path(os.environ["RUNNER_TEMP"]) / "chat-state-039"
    report, report_digest = read_observation(root / "out", "vitest.json", 1_000_000)
    reporter = reporter_assertion(report)
    data, observation_digest = read_observation(root / "out", "observations.json", 8192)
    fields(data, "connections subscribe unsubscribe writes finals rows before after")
    require(all(type(data[k]) is list and len(data[k]) == n for k, n in
                (("connections", 2), ("writes", 3), ("finals", 3), ("rows", 3))), "unexpected record count")
    writer, observer = data["connections"]
    for connection in (writer, observer):
        fields(connection, "method id")
        require(connection["method"] == "token" and matches(UUID4, connection["id"]), "wrong connection")
    require(writer["id"] != observer["id"], "two authenticated connections required")
    for name, subscribed in (("subscribe", True), ("unsubscribe", False)):
        ack = data[name]
        fields(ack, "requestId ok subscribed key")
        require(ack["ok"] is True and ack["subscribed"] is subscribed and ack["key"] == KEY and
                matches(UUID4, ack["requestId"]), "wrong subscription acknowledgement")

    writes, finals, rows = data["writes"], data["finals"], data["rows"]
    for write, text in zip(writes, ("A", "A", "B"), strict=True):
        fields(write, "requestId messageId text ok accepted")
        require(write["ok"] is True and write["accepted"] is True and write["text"] == text and
                matches(UUID4, write["requestId"]) and matches(UUID4, write["messageId"]), "unexpected write")
    ids = [w["messageId"] for w in writes]
    requests = [w["requestId"] for w in writes]
    require(len(set(ids)) == 3 and len(set(requests + [data["subscribe"]["requestId"],
            data["unsubscribe"]["requestId"]])) == 5, "non-distinct request or message IDs")
    joins = []
    for index, (write, final, row) in enumerate(zip(writes, finals, rows, strict=True)):
        fields(final, "event state key seq runId message")
        fields(row, "type id message")
        require(final["event"] == "chat" and final["state"] == "final" and final["key"] == KEY and
                count(final["seq"], 0, 0) and final["runId"] == "inject-" + write["messageId"], "unmatched final")
        require(row["type"] == "message" and row["id"] == write["messageId"], "unmatched stored row")
        validate_message(final["message"], write["text"])
        validate_message(row["message"], write["text"])
        joins.append({"index": index, "requestId": write["requestId"], "messageId": write["messageId"],
                      "finalRunId": final["runId"], "rowId": row["id"]})
    require(count(data["before"], 1, 64) and count(data["after"], 4, 67) and
            data["after"] == data["before"] + 3, "incorrect transcript length")
    sha, run = os.environ["GITHUB_SHA"], os.environ["GITHUB_RUN_ID"]
    require(matches(r"[a-f0-9]{40}", sha) and matches(r"[1-9][0-9]{0,19}", run) and
            os.environ["GITHUB_RUN_ATTEMPT"] == "1", "invalid workflow identity")
    deadline = os.environ["DEADLINE"]
    require(matches(r"[0-9]{10}", deadline) and time.time() < int(deadline) - 60,
            "dispatch evidence deadline exceeded")
    receipt = {
        "profile": "chat-state-039", "source": "b74d23f2ad61390eb4c42a1c26bdc5d1b244cbc0",
        "signedParent": "979cca2bdf0aedbd9c1e6aea887506cc202d6da3", "harness": sha,
        "run": run, "attempt": 1, "suite": SUITE, "title": TITLE, "reporter": reporter,
        "passed": report["numPassedTests"], "failed": report["numFailedTests"],
        "reportSha256": report_digest, "observationsSha256": observation_digest,
        "connections": {"writer": writer, "observer": observer},
        "subscription": {"subscribe": data["subscribe"], "unsubscribe": data["unsubscribe"]},
        "requestCount": len(requests), "writes": writes, "messageIds": ids,
        "finalRunIds": [f["runId"] for f in finals], "observedFinals": finals,
        "orderedAssistantRows": rows, "joins": joins,
        "transcriptCountBefore": data["before"], "transcriptCountAfter": data["after"],
        "scope": "One sequential public unkeyed A,A,B sequence in the stock test fixture; final events through unsubscribe acknowledgement. Independent in-process transcript accessor, not a restart or separate storage engine. No model or channel. Internal keyed replay is not an input of chat.inject and was not exercised.",
    }
    encoded = (json.dumps(receipt, separators=(",", ":"), allow_nan=False) + "\n").encode("ascii")
    require(len(encoded) <= 8192, "oversized receipt")
    with (root / "receipt.json").open("xb") as dest:
        dest.write(encoded)


if __name__ == "__main__":
    verify()
