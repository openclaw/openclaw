"""Check natural command completion before the requester waits on its helper."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-029"
PARENT="f5e00c639af2f95b71f7c4fa59b6c80834645a57"
PRODUCT="b90c972f2652962af2388d13d90bfd5c72586b5f"
TREE="21ddc61c9e8507e656a02c83e573cbde88959961"
SUITE="src/gateway/server.agent-tools-029.product.test.ts"
TITLE="returns the natural command exit before yielding for the pending helper"
PRIOR=dict(run="53094918660",attempt=1,head=PARENT,authorization="164414633752",trial="164414681714",totalJobs=56,skippedJobs=54,artifact="18382809118",zipBytes=1950,zipSha256="8be11692b4112b89a8f948d642b9dd51ca8df8502911b76001769e08b010a09f",receiptSha256="1ffb859f80b482ebbac3eeb1b3f516a47d561b5ec0fa90ec9b17fed6142f1ef8",outcome="pass")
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
def grade(e):
    """Witness grading only; retain the independent exact-selector, report and zero-retry gates."""
    import hashlib
    import os
    import re

    def need(ok):
        if not ok:
            raise ValueError("agent-tools-029: missing or contradictory witness")

    def fields(x, names):
        need(type(x) is dict and set(x) == set(names.split()))

    def tag(x):
        return type(x) is str and re.fullmatch(r"[0-9a-f]{64}", x) is not None

    def sha(s):
        return hashlib.sha256(s.encode("utf-8")).hexdigest()

    def integer(x):
        return type(x) is int and 0 <= x < 2**53

    fields(e, "validation product tree run attempt root requester helper command before after "
              "first appended continued paired ackAt second wake releaseAt calls results")
    need(type(e["validation"]) is str and re.fullmatch(r"[0-9a-f]{40}", e["validation"]))
    need(e["validation"] == os.environ["GITHUB_SHA"])
    need(e["product"] == "b90c972f2652962af2388d13d90bfd5c72586b5f")
    need(e["tree"] == "21ddc61c9e8507e656a02c83e573cbde88959961")
    need(type(e["run"]) is str and re.fullmatch(r"[1-9][0-9]{0,18}", e["run"]))
    need(e["run"] == os.environ["GITHUB_RUN_ID"])
    need(e["attempt"] == os.environ["GITHUB_RUN_ATTEMPT"] == "1")

    m, h, x = e["requester"], e["helper"], e["command"]
    need(tag(e["root"]))
    for r in (m, h):
        fields(r, "run key session issuer spawn")
        need(all(tag(v) for v in r.values()))
    need(m["issuer"] == e["root"] and h["issuer"] == m["run"])
    need(len({e["root"], m["run"], h["run"]}) == 3)
    need(m["key"] != h["key"] and m["session"] != h["session"])

    fields(x, "run call handle output code reason signal returnedAt exitAt")
    need(x["run"] == m["run"] and tag(x["call"]) and tag(x["handle"]))
    marker = "folio-029-command-finished"
    need(x["output"] == sha(marker) and integer(x["code"]) and x["code"] == 0)
    need(x["reason"] == "exit" and x["signal"] is None)

    for r in (e["before"], e["after"]):
        fields(r, "helper key issuer running claimed waitBatch at")
        need(r["helper"] == h["run"] and r["key"] == h["key"] and r["issuer"] == m["run"])
        need(r["running"] is True and r["claimed"] is False and r["waitBatch"] is False)

    a, saved, b = e["first"], e["appended"], e["second"]
    fields(a, "run call status count handle code output details result start end")
    need(a["run"] == m["run"] and tag(a["call"]) and a["status"] == "exec_exited")
    need(integer(a["count"]) and a["count"] == 1)
    need(a["handle"] == x["handle"] and integer(a["code"]) and a["code"] == x["code"])
    need(a["output"] == sha(marker + "\n\nProcess exited with code 0."))
    fields(saved, "entry call session result at")
    need(tag(saved["entry"]) and saved["call"] == a["call"] and saved["session"] == m["session"])
    need(tag(a["result"]) and saved["result"] == a["result"])
    need(tag(a["details"]) and e["paired"] == a["details"] and e["continued"] == m["run"])

    fields(b, "run call status repeat issue start end")
    need(b["run"] == a["run"] and b["status"] == "yielded" and b["repeat"] is False)
    ids = [m["spawn"], h["spawn"], x["call"], a["call"], b["call"]]
    need(all(tag(i) for i in ids) and len(set(ids)) == 5)
    need(all(integer(e[k]) and e[k] == 4 for k in ("calls", "results")))

    w = e["wake"]
    fields(w, "helper key requester cohort status running at")
    need(w["helper"] == h["run"] and w["key"] == h["key"])
    need(w["requester"] == b["run"] and w["cohort"] == [h["run"]])
    need(w["status"] == "pending" and w["running"] is True)

    # Observation order, not an assumption about which producer publishes first.
    order = [x["returnedAt"], x["exitAt"], e["before"]["at"], a["start"], a["end"],
             e["after"]["at"], saved["at"], e["ackAt"], b["issue"], b["start"],
             b["end"], w["at"], e["releaseAt"]]
    need(all(integer(n) and n > 0 for n in order))
    need(all(l < r for l, r in zip(order, order[1:])))
    return {k: e[k] for k in ("root", "requester", "helper", "command", "before", "after",
                               "first", "appended", "continued", "paired", "ackAt", "second",
                               "wake", "releaseAt", "calls", "results")}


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
        keys(d,"validation product tree run attempt stage")
        need(d["stage"] in ("setup","requester","command","helper-admission","natural-exit","yield-one","saved-first","yield-two","helper-wake","complete"))
        result["diagnostic"]={"stage":d["stage"]}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
