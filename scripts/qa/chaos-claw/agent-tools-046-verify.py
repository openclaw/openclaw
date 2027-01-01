"""Check generation-bound local Stop and admission evidence."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-046"
PARENT="5c46f3849afe689299635bc8d9b1014df803e2a0"
PRODUCT="d99cd0bbb7bf0d1f7c336558f1378532db3a8363"
TREE="915a878f881070937af07253604757fb8db55ebc"
SUITE="src/gateway/server.worker-placement.agent-tools-046.test.ts"
TITLE="refuses the reserved pre-Stop attempt without reviving the reclaimed placement"
PRIOR=dict(run="53093723128",attempt=1,head=PARENT,authorization="164410905447",trial="164410958163",totalJobs=56,skippedJobs=54,artifact="18383471363",zipBytes=954,zipSha256="289e0c9d0acf2636b592b4b418e265e410695788a600ab3691ba5a6654e0fe46",receiptSha256="b726e847f98025ad18d3c0b3d0a9c5b3efb597a99fb728c40d7af5510ae58381",outcome="inconclusive",previous=dict(run="53092402007",attempt=1,head="6137084503845ac8ce10c9ebf0226945058d3934",authorization="164406725071",trial="164406761498",totalJobs=56,skippedJobs=54,artifact="18382982563",zipBytes=645,zipSha256="4b501fbbe8f702ca8871acd6424405ec42c9701e3d38101d09e7bf597ce6899d",receiptSha256="e1a1da6687dc6684c0174ed362903dd4a179759f2cda5680c26022cf53310380",outcome="inconclusive",previous=dict(run="53090125208",attempt=1,head="db10bf124d16f9e605a9789ae8824b288fcb4402",authorization="164399520593",authorizationStep=2,authorizationOutcome="failure",trial="164399556633",trialOutcome="skipped",totalJobs=57,skippedJobs=56,artifacts=0,outcome="authorization-stop")))
def need(value):
    if not value: raise ValueError("missing observation")
def keys(data,names):need(type(data) is dict and set(data)==set(names.split()))
def num(a,b):return type(a) is int and a==b
def raw(path,limit):
    need(path.resolve(strict=True)==path)
    with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as f:
        st=os.fstat(f.fileno());need(stat.S_ISREG(st.st_mode) and 0<st.st_size<=limit)
        b=f.read(limit+1);need(len(b)==st.st_size);return b
def obj(pairs):
    d=dict(pairs);need(len(d)==len(pairs));return d
def read(path,limit):return json.loads(raw(path,limit),object_pairs_hook=obj)
def tag(x):return type(x) is str and re.fullmatch(r"[0-9a-f]{64}",x) is not None
import hashlib
import os
import re


def _require(condition):
    if not condition:
        raise ValueError("agent-tools-046: missing or contradictory observation")


def _fields(value, names):
    _require(type(value) is dict and set(value) == set(names.split()))


def _int(value, minimum=0):
    return type(value) is int and minimum <= value <= 2**53 - 1


def _tag(value):
    return type(value) is str and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def _digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _placement(row, state):
    _fields(row, "session key agent state generation environment")
    _require(all(_tag(row[k]) for k in ("session", "key", "agent")))
    _require(row["state"] == state and _int(row["generation"]))
    _require(_tag(row["environment"]) or (state == "reclaimed" and row["environment"] is None))
    # These are the synthetic identities in the pinned stock REQUEST fixture.
    _require(row["session"] == _digest("session-1"))
    _require(row["key"] == _digest("agent:main:session-1"))
    _require(row["agent"] == _digest("main"))


def grade(e):
    """Case-witness grader; the runner's independent one-test/no-retry report gate still applies."""
    _fields(e, "validation product tree run attempt before after reservation stop refusal "
               "terminalRead fresh counts order")
    _require(e["product"] == "d99cd0bbb7bf0d1f7c336558f1378532db3a8363")
    _require(e["tree"] == "915a878f881070937af07253604757fb8db55ebc")
    _require(type(e["validation"]) is str and re.fullmatch(r"[0-9a-f]{40}", e["validation"]))
    _require(e["validation"] == os.environ["GITHUB_SHA"])
    _require(e["run"] == os.environ["GITHUB_RUN_ID"])
    _require(e["attempt"] == os.environ["GITHUB_RUN_ATTEMPT"] == "1")

    before, after = e["before"], e["after"]
    _placement(before, "active")
    _placement(after, "active")
    _require(before == after)

    r = e["reservation"]
    _fields(r, "status attempt run session key message nativeAttempt agent sourceBefore")
    _require(r["status"] == "accepted" and _tag(r["attempt"]) and _tag(r["run"]))
    _require(r["attempt"] == r["nativeAttempt"] and r["attempt"] != r["run"])
    _require(r["session"] == before["session"] and r["key"] == before["key"])
    _require(r["message"] == _digest("Read the first folio card."))
    _require(r["agent"] == before["agent"])
    sb = r["sourceBefore"]
    _fields(sb, "count registered settled indexedRun run session key agent aborted executing startedAt")
    _require(_int(sb["count"]) and sb["count"] == 1)
    _require(sb["registered"] is True and sb["settled"] is False)
    _require(sb["indexedRun"] == sb["run"] == r["run"])
    _require(all(sb[k] == r[k] == after[k] for k in ("session", "key", "agent")))
    _require(sb["aborted"] is False and sb["executing"] is False and sb["startedAt"] is None)

    stop = e["stop"]
    _fields(stop, "result disk")
    result, disk = stop["result"], stop["disk"]
    _fields(result, "session state generation")
    _placement(disk, "reclaimed")
    _require(result["session"] == disk["session"] == r["session"])
    _require(result["state"] == disk["state"])
    _require(_int(result["generation"]) and result["generation"] == disk["generation"])
    _require(disk["generation"] > after["generation"])

    f = e["refusal"]
    _fields(f, "attempt run session message ok attempts responses reason pending controller sourceAfter")
    _require(all(f[k] == r[k] for k in ("attempt", "run", "session", "message")))
    _require(f["ok"] is False and f["pending"] is False and f["controller"] is False)
    _require(_int(f["attempts"]) and f["attempts"] == 1)
    _require(_int(f["responses"]) and f["responses"] == 1)
    _require(f["reason"] in ("placement-reclaim", "placement-cancel", "cached-rpc-stop"))
    sa = f["sourceAfter"]
    _fields(sa, "sameRef sameSignal aborted registered retainedRefListed runCount")
    _require(sa["sameRef"] is True and sa["sameSignal"] is True and sa["aborted"] is True)
    _require(sa["registered"] is False and sa["retainedRefListed"] is False)
    _require(_int(sa["runCount"]) and sa["runCount"] == 0)
    _placement(e["terminalRead"], "reclaimed")
    _require(e["terminalRead"] == disk)

    fresh = e["fresh"]
    _fields(fresh, "run attempt session controllerSession message ok controllerJoined")
    _require(_tag(fresh["run"]) and _tag(fresh["attempt"]))
    _require(len({r["run"], r["attempt"], fresh["run"], fresh["attempt"]}) == 4)
    _require(fresh["session"] == fresh["controllerSession"] == r["session"])
    _require(fresh["message"] == _digest("Read the next folio card."))
    _require(fresh["ok"] is True and fresh["controllerJoined"] is True)

    _require(type(e["counts"]) is list and len(e["counts"]) == 3)
    for sample in e["counts"]:
        _fields(sample, "requests provisioning creates")
        _require(all(_int(n) and n == 1 for n in sample.values()))

    # These are observation points. The old promise can settle during Stop;
    # its result and the terminal generation must be inspected before the fresh send.
    sequence = ("activeBefore", "activeAfter", "allowStop", "stopRead",
                "oldRefusalRead", "terminalAfterOld", "freshRequest", "freshAdmitted")
    _fields(e["order"], " ".join(sequence))
    _require(all(_int(e["order"][k]) and e["order"][k] == n
                 for n, k in enumerate(sequence, 1)))

    return {k: e[k] for k in ("before", "after", "reservation", "stop", "refusal",
                               "terminalRead", "fresh", "counts", "order")}


def main():
    env=os.environ;root=Path(env["RUNNER_TEMP"]).resolve(strict=True)/PROFILE;out=root/"out"
    head=env["GITHUB_SHA"];run=env["GITHUB_RUN_ID"]
    need(re.fullmatch("[0-9a-f]{40}",head) and head!=PARENT and re.fullmatch("[1-9][0-9]{0,18}",run) and env["GITHUB_RUN_ATTEMPT"]=="1")
    result=dict(profile=PROFILE,validation=head,parent=PARENT,product=PRODUCT,tree=TREE,prior=PRIOR,run=run,attempt=1,suite=SUITE,title=TITLE,outcome="inconclusive")
    def bound(x):need(all(x[k]==v for k,v in dict(validation=head,run=run,attempt="1",product=PRODUCT,tree=TREE).items()))
    stage="selection"
    errors=(OSError,ValueError,KeyError,TypeError,IndexError,AttributeError,RecursionError)
    try:
        report=raw(out/"vitest.json",1_000_000);rep=json.loads(report,object_pairs_hook=obj);suite,=rep["testResults"];test,=suite["assertionResults"]
        need(num(rep["numTotalTests"],1) and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[] and test["fullName"]==test["title"]==TITLE and num(test.get("retryCount",0),0))
        result["reportSha256"]=hashlib.sha256(report).hexdigest();stage="application"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and not test["failureMessages"])
        need(num(rep["numPassedTests"],1) and all(num(rep[k],0) for k in ("numFailedTests","numFailedTestSuites","numPendingTests","numTodoTests")))
        e=read(out/"case.json",6000);bound(e);result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    try:
        d=read(out/"diagnostic.json",1024);bound(d)
        keys(d, "validation product tree run attempt stage reservation")
        need(d["stage"] in ("dispatch", "barrier", "reservation", "stop",
                            "old-settlement", "fresh", "complete"))
        s = d["reservation"]
        keys(s, "first trace promise sameGeneration sameTarget map")
        steps = (
            "prepare-source pending-key-empty sql-before before-active before-environment "
            "before-generation mark-before admit-call await-accepted pending-key-read entry-ok "
            "entry-payload sql-after mark-after same-active-row admission-still-pending "
            "source-count source-registered source-run source-session source-key source-agent source-not-aborted source-not-executing source-no-start factory-read factory-count owner-context owner-run owner-session "
            "owner-message attempt-join run-join session-join key-join request-join write-count "
            "write-entry provision-counts reservation-tags"
        ).split()
        first = s["first"]
        need(first in ("not-reached", "none") or first in steps)
        if first == "not-reached":
            pos = -1
            trace = "-" * len(steps)
        elif first == "none":
            pos = len(steps)
            trace = "+" * len(steps)
        else:
            pos = steps.index(first)
            trace = "+" * pos + "!" + "-" * (len(steps) - pos - 1)
        need(s["trace"] == trace)
        need((d["stage"] in ("dispatch", "barrier")) == (pos == -1))
        need((d["stage"] in ("stop", "old-settlement", "fresh", "complete")) == (first == "none"))

        phase = s["promise"]
        need(phase in ("not-called", "called", "pending", "fulfilled-ok",
                       "fulfilled-refused", "rejected"))
        admit = steps.index("admit-call")
        need((phase == "not-called") == (pos < admit))
        if pos == admit:
            need(phase == "called")
        if pos > admit:
            need(phase in ("pending", "fulfilled-ok", "fulfilled-refused", "rejected"))

        compared = pos >= steps.index("same-active-row")
        for k in ("sameGeneration", "sameTarget"):
            need(type(s[k]) is bool if compared else s[k] is None)
        if pos > steps.index("same-active-row"):
            need(s["sameGeneration"] is True and s["sameTarget"] is True)

        m = s["map"]
        if phase == "not-called":
            need(m is None)
        if m is not None:
            keys(m, "sets owners setReturned sameEntry accepted attempt run session key request")
            need(all(type(m[k]) is int and 0 <= m[k] <= 2 for k in ("sets", "owners")))
            flags = ("setReturned", "sameEntry", "accepted", "attempt", "run", "session", "key", "request")
            need(all(m[k] is None or type(m[k]) is bool for k in flags))
            if m["sets"] != 1:
                need(all(m[k] is None for k in flags))
            else:
                need(all(type(m[k]) is bool for k in ("setReturned", "sameEntry", "accepted")))
            if m["owners"] != 1:
                need(m["attempt"] is None)

        result["diagnostic"] = {"stage": d["stage"], "reservation": s}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
