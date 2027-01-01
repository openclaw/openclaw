"""Verify adopted Telegram DM topic delivery through a clean ingress restart."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="telegram-ingress-001"
PARENT="34e437553aff62189d6b85c08fb6364aabf3d6a3"
PRODUCT="231bccc2313f90edca7c225c2227f3774639deff"
TREE="719fa20aa3e0878db97d47811de716bc81216b4f"
SUITE="extensions/telegram/src/telegram-ingress.telegram-ingress-001.test.ts"
TITLE="delivers the adopted Telegram topic once after a clean monitor restart"
PRIOR=dict(run="53105206066",attempt=1,head=PARENT,authorization="164446754670",authorizationStep=2,authorizationOutcome="failure",trial="164447481776",trialOutcome="skipped",totalJobs=53,skippedJobs=52,artifacts=0,outcome="authorization-stop")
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
    import hashlib
    import os
    import re

    def need(ok):
        if not ok:
            raise ValueError("telegram-ingress-001: missing or contradictory observation")

    def fields(x, names):
        need(type(x) is dict and set(x) == set(names.split()))

    def number(x, n=None):
        return type(x) is int and 0 <= x < 2**53 and (n is None or x == n)

    def sha(s):
        return hashlib.sha256(s.encode("utf-8")).hexdigest()

    fields(e, "validation product tree run attempt nonce account bot chat topic cut replay inbox "
              "modelInputs inputProofs order sameFile newHandle senderCalls monitorErrors")
    need(type(e["validation"]) is str and re.fullmatch(r"[0-9a-f]{40}", e["validation"]))
    need(e["validation"] == os.environ["GITHUB_SHA"])
    need(e["product"] == "231bccc2313f90edca7c225c2227f3774639deff")
    need(e["tree"] == "719fa20aa3e0878db97d47811de716bc81216b4f")
    need(type(e["run"]) is str and re.fullmatch(r"[1-9][0-9]{0,18}", e["run"]))
    need(e["run"] == os.environ["GITHUB_RUN_ID"] and e["attempt"] == os.environ["GITHUB_RUN_ATTEMPT"] == "1")
    nonce = e["nonce"]
    need(type(nonce) is str and re.fullmatch(r"[0-9a-f]{16}", nonce))
    need(e["account"] == "default" and number(e["chat"], 1001) and number(e["bot"], 9876543210))
    need(number(e["topic"], 500) and e["sameFile"] is True and e["newHandle"] is True)
    need(number(e["senderCalls"], 2) and number(e["monitorErrors"], 0))
    incoming = [sha("Folio adopted " + nonce), sha("Folio default " + nonce)]
    outgoing = [sha("Filed adopted " + nonce), sha("Filed default " + nonce)]
    need(e["modelInputs"] == incoming)
    proofs = e["inputProofs"]
    need(type(proofs) is list and len(proofs) == 2)
    for i, p in enumerate(proofs):
        fields(p, "update message chat thread run physical key request authored recorded wire projected slot items")
        need(number(p["update"], 4301+i) and number(p["message"], 501+i) and number(p["chat"], e["chat"]))
        need(number(p["thread"], e["topic"]) if i == 0 else p["thread"] is None)
        key = "agent:main:main:thread:1001:500" if i == 0 else "agent:main:main"
        need(p["key"] == sha(key))
        need(p["authored"] == p["recorded"] == e["modelInputs"][i] == incoming[i])
        need(all(type(p[k]) is str and re.fullmatch(r"[0-9a-f]{64}", p[k])
                 for k in ("run", "physical", "request", "wire", "projected")))
        need(p["wire"] == p["projected"])
        need(number(p["slot"]) and number(p["items"]) and p["slot"] < p["items"])
    need(all(proofs[0][k] != proofs[1][k] for k in ("run", "request", "physical", "key")))


    def check_row(r, i):
        fields(r, "id update account channel queue lane message chat from text nativeThread adopted")
        need(r["id"] == str(4301+i).zfill(16) and number(r["update"], 4301+i))
        need(r["account"] == e["account"] and r["channel"] == "telegram")
        need(r["queue"] == '["telegram","default"]')
        need(number(r["chat"], e["chat"]) and number(r["from"], e["chat"]))
        need(number(r["message"], 501+i) and r["text"] == incoming[i])
        need(r["nativeThread"] is False)
        if i == 0:
            need(number(r["adopted"], e["topic"]) and r["lane"] == "telegram:1001:topic:500")
        else:
            need(r["adopted"] is None and r["lane"] == "telegram:1001")

    cut, rep = e["cut"], e["replay"]
    fields(cut, "service serviceLane kind accepted disk inv posts dispatched")
    fields(rep, "disk adopted after control final sender dispatched")
    need(number(cut["service"], 4300) and cut["serviceLane"] == "telegram:1001:topic:500")
    need(cut["kind"] == "durable" and number(cut["posts"], 0))
    need(type(cut["dispatched"]) is list and len(cut["dispatched"]) == 1 and
         number(cut["dispatched"][0], 4300))
    for r in (cut["accepted"], cut["disk"], rep["disk"]):
        check_row(r, 0)
    need(cut["accepted"] == cut["disk"] == rep["disk"])
    need(cut["inv"] == {"pending": [cut["disk"]["id"]], "claims": [], "failed": []})
    need(number(rep["adopted"], e["topic"]))
    check_row(rep["control"], 1)
    empty = {"pending": [], "claims": [], "failed": []}
    need(rep["after"] == rep["final"] == empty)
    need(type(rep["dispatched"]) is list and len(rep["dispatched"]) == 2 and
         all(number(u, 4301+i) for i, u in enumerate(rep["dispatched"])))

    inbox, sends = e["inbox"], rep["sender"]
    need(type(inbox) is list and type(sends) is list and len(inbox) == len(sends) == 2)
    for i, (post, result) in enumerate(zip(inbox, sends, strict=True)):
        fields(post, "bot chat hasThread thread text id received issued")
        fields(result, "id chat bot thread text matches at")
        need(number(post["id"]) and post["id"] > 0 and number(result["id"], post["id"]))
        for r in (post, result):
            need(number(r["chat"], e["chat"]) and number(r["bot"], e["bot"]))
            need(r["text"] == outgoing[i])
            need(number(r["thread"], e["topic"]) if i == 0 else r["thread"] is None)
        need(post["hasThread"] is (i == 0) and number(result["matches"], 1))
    need(inbox[0]["id"] != inbox[1]["id"])

    o = e["order"]
    fields(o, "serviceDrained admitAndStop pendingRead closed reopened reopenedPending "
              "replaySettled controlAdmitted controlSettled")
    timeline = [o["serviceDrained"], o["admitAndStop"], o["pendingRead"], o["closed"],
                o["reopened"], o["reopenedPending"], inbox[0]["received"], inbox[0]["issued"],
                sends[0]["at"], o["replaySettled"], o["controlAdmitted"], inbox[1]["received"],
                inbox[1]["issued"], sends[1]["at"], o["controlSettled"]]
    need(all(number(t) and t > 0 for t in timeline))
    need(all(a < b for a, b in zip(timeline, timeline[1:])))
    return {k: e[k] for k in ("nonce", "account", "bot", "chat", "topic", "cut", "replay",
                               "inbox", "modelInputs", "inputProofs", "order", "sameFile", "newHandle",
                               "senderCalls", "monitorErrors")}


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
        need(d["stage"] in ("setup","topic","pending","reopen","replay","control","receipt","complete"))
        result["diagnostic"]={"stage":d["stage"]}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
