"""Verify a local Discord thread reply precedes its generated rename."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="discord-001"
PARENT="35c49f46e792492ac275bebd2bf9285f16629c37"
PRODUCT="49217f7f8a7f92176d84cec989fb96b956acc6a6"
TREE="baf10afcafa261cd74af3e53e2efcbca1852cfa6"
SUITE="extensions/discord/src/monitor/threading.discord-001.test.ts"
TITLE="delivers the reply to the new thread before its generated title arrives"
PRIOR=dict(run="53099824314",attempt=1,head=PARENT,authorization="164430095348",authorizationStep=2,authorizationOutcome="failure",trial="164430149966",trialOutcome="skipped",totalJobs=54,skippedJobs=53,artifacts=0,outcome="authorization-stop")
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
    """Grade this finite planner/REST case; retain the independent Vitest selector and no-retry gate."""
    import hashlib
    import os
    import re

    def need(ok):
        if not ok:
            raise ValueError("discord-001: missing or contradictory evidence")

    def fields(x, names):
        need(type(x) is dict and set(x) == set(names.split()))

    def integer(x):
        return type(x) is int and 0 <= x < 2**53

    def tag(x):
        return type(x) is str and re.fullmatch(r"[0-9a-f]{64}", x) is not None

    def sha(s):
        return hashlib.sha256(s.encode("utf-8")).hexdigest()

    fields(e, "validation product tree run attempt input calls fetches threadIssuedAt "
              "messageIssuedAt planAt plan model receipt final")
    need(type(e["validation"]) is str and re.fullmatch(r"[0-9a-f]{40}", e["validation"]))
    need(e["validation"] == os.environ["GITHUB_SHA"])
    need(e["product"] == "49217f7f8a7f92176d84cec989fb96b956acc6a6")
    need(e["tree"] == "baf10afcafa261cd74af3e53e2efcbca1852cfa6")
    need(type(e["run"]) is str and re.fullmatch(r"[1-9][0-9]{0,18}", e["run"]))
    need(e["run"] == os.environ["GITHUB_RUN_ID"])
    need(e["attempt"] == os.environ["GITHUB_RUN_ATTEMPT"] == "1")

    source = "Please sort the blue folio cards"
    reply = "The blue cards are sorted."
    title = "Sorting the blue cards"
    i = e["input"]
    fields(i, "parent original human bot guild channelType source")
    need(all(tag(i[k]) for k in ("parent", "original", "human", "guild")))
    need(i["bot"] is False and integer(i["channelType"]) and i["channelType"] == 0)
    need(i["source"] == sha(source))

    calls = e["calls"]
    need(type(calls) is list and len(calls) == 5 and integer(e["fetches"]) and e["fetches"] == 5)
    for c in calls:
        fields(c, "kind method channel source value returned at")
        need(tag(c["channel"]) and tag(c["returned"]) and integer(c["at"]) and c["at"] > 0)
    lookup, create, metadata, post, patch = calls
    need([(c["kind"], c["method"]) for c in calls] ==
         [("lookup", "GET"), ("create", "POST"), ("channel", "GET"),
          ("message", "POST"), ("rename", "PATCH")])
    need(lookup["channel"] == create["channel"] == i["parent"])
    need(lookup["source"] == lookup["returned"] == create["source"] == i["original"])
    need(lookup["value"] == create["value"] == i["source"])
    thread, message = create["returned"], post["returned"]
    need(thread == i["original"])
    need(len({i["parent"], i["original"], i["human"], i["guild"], message}) == 5)
    need(metadata["channel"] == metadata["returned"] == post["channel"] ==
         patch["channel"] == patch["returned"] == thread)
    need(all(c["source"] is None for c in (metadata, post, patch)))
    need(metadata["value"] is None and post["value"] == sha(reply) and patch["value"] == sha(title))

    plan, model, r, final = e["plan"], e["model"], e["receipt"], e["final"]
    fields(plan, "thread target matchesReturnedThread")
    need(plan["thread"] == thread and tag(plan["target"]) and plan["matchesReturnedThread"] is True)
    fields(model, "count model source at output releaseAt")
    need(integer(model["count"]) and model["count"] == 1)
    need(model["model"] == sha("folio-title-model"))
    need(model["source"] == sha("Channel: folio\n\nMessage:\n" + source))
    need(model["output"] == patch["value"])

    fields(r, "visible ids primary platform parts held renames at")
    need(r["visible"] is True and r["held"] is True)
    need(type(r["renames"]) is int and r["renames"] == 0)
    need(r["primary"] == message and r["ids"] == r["platform"] == r["parts"] == [message])
    fields(final, "thread name at replyPosts parentPosts patches")
    need(final["thread"] == thread and final["name"] == patch["value"])
    for k, n in (("replyPosts", 1), ("parentPosts", 0), ("patches", 1)):
        need(type(final[k]) is int and final[k] == n)

    # The planner may return before or after the model receives its request.
    # Both must precede delivery; the sender's receipt must precede release.
    times = [*(c["at"] for c in calls), e["threadIssuedAt"], e["messageIssuedAt"],
             e["planAt"], model["at"], r["at"], model["releaseAt"], final["at"]]
    need(all(integer(t) and t > 0 for t in times) and len(set(times)) == len(times))
    need(lookup["at"] < create["at"] < e["threadIssuedAt"] <
         min(e["planAt"], model["at"]))
    need(max(e["planAt"], model["at"]) < metadata["at"] < post["at"] <
         e["messageIssuedAt"] < r["at"] < model["releaseAt"] < patch["at"] < final["at"])

    return {k: e[k] for k in ("input", "calls", "fetches", "threadIssuedAt", "messageIssuedAt",
                               "planAt", "plan", "model", "receipt", "final")}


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
        need(d["stage"] in ("setup","plan","held-title","delivery","title-release","rename","complete"))
        result["diagnostic"]={"stage":d["stage"]}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
