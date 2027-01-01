"""Verify account-scoped hot reload against the manager snapshot and the adapter lifetime trace."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="config-reload-002"
PARENT="3632a3512f034c17bda57c37af5a64ff542571ea"
PRODUCT="9fc9fdfdf08d492774a9582d31ff6b7aab563c49"
TREE="749b5f9429e4f877c20583ecd9dab936f6eb5ad9"
SUITE="src/gateway/server.config-reload-002.product.test.ts"
TITLE="stops only the disabled account and preserves its running sibling through suppressed reload"
PRIOR=dict(run="53067437652",attempt=1,head=PARENT,authorization="164326782736",trial="164326840561",totalJobs=48,skippedJobs=46,
           artifact="18371069302",zipBytes=1919,zipSha256="f8b1b4ea3ed76cf5d7cbc70cc1075c4a62bf8ec491b6c81dec85eabf48d52d96",
           receiptSha256="450cd2e4d5aeecdff88d79c99f69abffeaa90c0f629096eaf8ff5e0ae0e9efea",outcome="pass")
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
    keys(e,"validation product tree run attempt base openings steps")
    def snapshot(rows,enabled,running):
        need(type(rows) is list and len(rows)==2)
        for row,i,en,on in zip(rows,("amber","birch"),(enabled,True),(running,True),strict=True):
            keys(row,"id enabled running task aborted retry")
            need(row["id"]==i and row["enabled"] is en and row["running"] is on and row["task"] is on and row["aborted"] is (not on) and row["retry"] is False)
    snapshot(e["base"],True,True)
    need(sorted(e["openings"])==["startup:start:amber","startup:start:birch"])
    need(type(e["steps"]) is list and len(e["steps"])==2)
    last=e["base"]
    for step,label in zip(e["steps"],("disable","suppressed"),strict=True):
        keys(step,"label paths scopes whole applied reason before after managerCalls managerResults adapterCalls sameSiblingSignal")
        sup=label=="suppressed"
        need(step["label"]==label and step["paths"]==["channels.telegram.accounts.amber.enabled"] and step["scopes"]==[["telegram",["amber"]]] and step["whole"]==[])
        need(step["applied"]=="applied" and step["reason"]==("crash-loop-breaker" if sup else None) and step["sameSiblingSignal"] is True)
        need(last==step["before"]);snapshot(step["before"],not sup,not sup);snapshot(step["after"],sup,False)
        need(step["managerCalls"]==([label+":stop:telegram:amber"] if sup else [label+":stop:telegram:amber",label+":start:telegram:amber"]))
        need(step["managerResults"]==([] if sup else ["disable:amber:skipped:disabled"]))
        calls=step["adapterCalls"]
        need(sorted(calls)==(["suppressed:stop:amber"] if sup else ["disable:abort:amber","disable:exit:amber","disable:stop:amber"]))
        if not sup:need(calls.index("disable:abort:amber")<calls.index("disable:exit:amber"))
        last=step["after"]
    return {k:e[k] for k in ("base","openings","steps")}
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
        keys(d,"validation product tree run attempt stage observed adapterCount")
        need(d["stage"] in ("setup","startup","disable","suppressed","complete") and type(d["observed"]) is int and 0<=d["observed"]<=2 and type(d["adapterCount"]) is int and 0<=d["adapterCount"]<=20)
        result["diagnostic"]={k:d[k] for k in ("stage","observed","adapterCount")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
