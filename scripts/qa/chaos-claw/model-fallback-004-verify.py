"""Verify one reserved model recovery attempt with overlapping turns."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="model-fallback-004"
PARENT="379eda2c9cc2323529cbf2fd46f0594af5f9273c"
PRODUCT="cb938a4632f9c1d48490d3cc782e02b658cc2fed"
TREE="f8fc69d3807b289eaf4f14c895ec33df06872366"
SUITE="src/agents/model-fallback.model-fallback-004.test.ts"
TITLE="reserves one cooldown probe per agent directory while the first response is pending"
PRIOR=dict(run="53116395753",attempt=1,head=PARENT,authorization="164481572876",trial="164481650993",totalJobs=49,skippedJobs=47,artifact="18391424634",zipBytes=1238,zipSha256="190b8c47e2805b59a5ed15597c2d3f175af39f353c582faae67b90b0ddb57978",receiptSha256="df306fa6960e650b52b6aa705744618445deb9fbcd3136ae62e260ada6b08f4b",outcome="pass")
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
def check_observation(o):
    from hashlib import sha256

    def fields(x, names):
        need(type(x) is dict and set(x) == set(names.split()))

    def integer(x, lo, hi):
        need(type(x) is int and lo <= x <= hi)

    def digest(x):
        need(type(x) is str and len(x) == 64
             and all(c in "0123456789abcdef" for c in x))

    fields(o, "provider model selected expiry wallMs elapsedUs pairSeed beforeB pairEnd "
              "before after first aCompletion second control decisions chainCounts arrivals "
              "inputs replies order")
    need((o["provider"], o["model"], o["selected"]) == ("ollama", "folio-probe", "ollama:folio"))
    integer(o["expiry"], 1, 2**53 - 1)
    integer(o["wallMs"], 0, 29999)
    integer(o["elapsedUs"], 0, 29999999)
    integer(o["decisions"], 3, 3)
    integer(o["arrivals"], 2, 2)
    fields(o["chainCounts"], "A B C")
    for n in o["chainCounts"].values():
        integer(n, 1, 1)

    def profile(p):
        fields(p, "profile provider model reason expiry at markerMatched")
        need((p["profile"], p["provider"], p["model"]) ==
             (o["selected"], o["provider"], o["model"]))
        need(p["reason"] == "rate_limit" and p["markerMatched"] is True)
        integer(p["expiry"], o["expiry"], o["expiry"])
        integer(p["at"], 1, p["expiry"] - 1)

    def probe(p, symbol):
        fields(p, "profile expectedKey key symbol callbackJoined probe")
        profile(p["profile"])
        digest(p["expectedKey"])
        digest(p["key"])
        need(p["key"] == p["expectedKey"])
        integer(p["symbol"], symbol, symbol)
        need(p["callbackJoined"] is True and p["probe"] is True)

    def completed(c, role, prompt):
        fields(c, "role input answer result outcome attempts")
        need(c["role"] == role and c["outcome"] == "completed")
        integer(c["attempts"], 0, 0)
        need(c["input"] == sha256(prompt.encode("utf-8")).hexdigest())
        digest(c["answer"])
        digest(c["result"])
        need(c["answer"] == c["result"])

    for k in ("pairSeed", "beforeB", "pairEnd"):
        profile(o[k])
    for k in ("before", "after"):
        h = o[k]
        fields(h, "arrivals replies held")
        integer(h["arrivals"], 1, 1)
        integer(h["replies"], 0, 0)
        need(h["held"] is True)

    a = o["first"]
    probe(a, 1)
    completed(o["aCompletion"], "A", "Read the amber folio.")
    b = o["second"]
    fields(b, "profile expectedKey skipped attempted reservationPresent optionsPresent "
              "callbacks code reason attempts expiry")
    profile(b["profile"])
    digest(b["expectedKey"])
    need(b["expectedKey"] == a["key"])
    need(b["skipped"] is True and b["attempted"] is False)
    need(b["reservationPresent"] is False and b["optionsPresent"] is False)
    integer(b["callbacks"], 0, 0)
    integer(b["attempts"], 1, 1)
    integer(b["expiry"], o["expiry"], o["expiry"])
    need(b["code"] == "MODEL_FALLBACK_SKIPPED" and b["reason"] == "rate_limit")
    need(o["pairSeed"]["at"] <= a["profile"]["at"] <= o["beforeB"]["at"]
         <= b["profile"]["at"] <= o["pairEnd"]["at"])

    c = o["control"]
    fields(c, "seed fresh end probe completion differentKey differentToken differentRelease")
    for k in ("seed", "fresh", "end"):
        profile(c[k])
    probe(c["probe"], 2)
    need(c["seed"]["at"] <= c["fresh"]["at"] <= c["probe"]["profile"]["at"] <= c["end"]["at"])
    need(c["differentKey"] is True and c["differentToken"] is True
         and c["differentRelease"] is True)
    need(c["probe"]["key"] != a["key"])
    completed(c["completion"], "C", "Read the copper folio.")
    need(c["completion"]["answer"] != o["aCompletion"]["answer"])
    need(o["inputs"] == ["A", "C"] and o["replies"] == ["A", "C"])
    need(o["order"] == ["call-A", "http-A", "B-skipped", "release-A", "reply-A",
                        "done-A", "call-C", "http-C", "reply-C", "done-C"])
    return o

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
        e=read(out/"observation.json",5500);keys(e,"validation product tree run attempt observation");bound(e);result["witness"]=check_observation(e["observation"]);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    try:
        d=read(out/"diagnostic.json",1024);bound(d)
        keys(d,"validation product tree run attempt stage")
        need(d["stage"] in ("setup","seed","first","second","control","readback","complete"))
        result["diagnostic"]={"stage":d["stage"]}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
