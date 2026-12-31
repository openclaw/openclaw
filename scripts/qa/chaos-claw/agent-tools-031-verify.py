"""Verify the one selected foreground survivor test; publish only bounded hashes, states and intervals."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-031"
PARENT="85298f061f02f1586d964f4ee551b44445df3994"
PRODUCT="b4cca98b424fe37bf1e99c485fe1d58db181b6ae"
TREE="6f194c758ddafd02633e623348db448ffd1b5b4b"
SUITE="src/agents/bash-tools.exec.agent-tools-031.product.test.ts"
TITLE="hands a confirmed finite survivor to a separate process session after its foreground root exits"
PRIOR={"run":"52995519841","head":"15caa9091cf33cb4634def09d779712a16c3cd41","attempt":1,"authorization":"164088572503","trial":"164088653101","totalJobs":28,
       "skippedJobs":26,"artifact":"18341992888","zipSha256":"53ec3faf564f021329dece3e313934816fae69fc788190423327bccfc6a78901"}
FIRST_TRIAL={"run":"52999231761","head":PARENT,"attempt":1,"authorization":"164100959509","trial":"164101019243","totalJobs":30,
             "skippedJobs":28,"artifact":"18343333493","zipSha256":"0ecd0b3aa25e00e3e9c66c419015b2ec5e927152763a4294315851e1131a6a61",
             "retainedReceiptSha256":"045ecb56f2bde702cd5b687da3edff2a76d35cf3e1278cba8e08912b8bf14085","outcome":"inconclusive"}
def need(ok):
    if not ok:raise ValueError("incomplete evidence")
def safe(x):return type(x) is int and 0<x<2**53
def tag(x):return type(x) is str and re.fullmatch("[0-9a-f]{32}",x) is not None
def raw(p,limit):
    need(p.resolve(strict=True)==p)
    with os.fdopen(os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as fd:
        st=os.fstat(fd.fileno());need(stat.S_ISREG(st.st_mode) and 0<st.st_size<=limit)
        b=fd.read(limit+1);need(len(b)==st.st_size);return b
def obj(p,cap):
    def unique(pairs):
        d=dict(pairs);need(len(d)==len(pairs));return d
    x=json.loads(raw(p,cap),object_pairs_hook=unique);need(type(x) is dict);return x
def same(a,b):
    return json.dumps(a,sort_keys=True,allow_nan=False)==json.dumps(b,sort_keys=True,allow_nan=False)
def bound(c,env):
    return c["validation"]==env["GITHUB_SHA"] and c["run"]==env["GITHUB_RUN_ID"]
def grade(e):
    def exact(d,fields):
        need(type(d) is dict and set(d)==set(fields.split()))
    def tagged(*v):need(all(tag(x) for x in v))
    a,b,c,d,f=e["relation"],e["root"],e["running"],e["gone"],e["terminal"];owner=e["owner"]
    exact(a,"owner rootHandle rootPid rootIdentity childPid childIdentity parentPid directChildren group session")
    tagged(owner,a["rootHandle"],a["rootPid"],a["rootIdentity"],a["childPid"],a["childIdentity"],a["parentPid"])
    need(a["owner"]==owner and a["rootPid"]==a["parentPid"] and a["rootPid"]!=a["childPid"] and
         a["rootIdentity"]!=a["childIdentity"] and a["directChildren"]==[a["childPid"]])
    for k in ("group","session"):
        x=a[k];need(type(x) is list and len(x)==2 and tag(x[0]) and x[0]==x[1])
    exact(b,"status code reason signal printedRoot printedChild warningPid warningHandle visiblePid visibleHandle warningKind detail content")
    need(b["status"]=="completed" and type(b["code"]) is int and b["code"]==0 and b["reason"]=="exit" and b["signal"] is None)
    tagged(b["warningHandle"],b["detail"]);h=b["warningHandle"];pid=a["childPid"]
    need(b["printedRoot"]==a["rootPid"] and b["printedChild"]==b["warningPid"]==b["visiblePid"]==pid and
         h!=a["rootHandle"] and h==b["visibleHandle"] and b["warningKind"]=="confirmed-survivor" and b["detail"]==b["content"])
    exact(c,"handle listedHandle scope owner pid registryPid kernelPid actual status rootAbsent adopted")
    need(c["handle"]==c["listedHandle"]==h and c["scope"]==c["owner"]==owner and
         c["pid"]==c["registryPid"]==c["kernelPid"]==pid and c["actual"]==a["childIdentity"] and
         c["status"]=="running" and c["rootAbsent"] is True and c["adopted"] is True)
    exact(d,"pid observedAbsent naturalEnd");need(d["pid"]==pid and d["observedAbsent"] is True and d["naturalEnd"] is True)
    exact(f,"handle owner scope status reason signal childCodeRecorded")
    need(f["handle"]==h and f["owner"]==f["scope"]==owner and f["status"]=="completed" and f["reason"]=="exit" and
         f["signal"] is None and f["childCodeRecorded"] is False)
    tm=e["time"];names=("launch","related","returned","running","gone","terminal","clean")
    need(set(tm)==set(names));stamps=[tm[k] for k in names];need(all(safe(x) for x in stamps) and stamps==sorted(set(stamps)))
    need(same(e["cleanup"],{"callerJoined":True,"liveOwned":0,"intervened":False}))
    return {k:e[k] for k in ("owner","relation","root","running","gone","terminal","time","cleanup")}
def root_diagnostic(x):
    enums={
        "firstUnmet":(None,"policy-hold","caller-rejected","caller-returned-early","marker","pid","argv","identity",
                      "registry-count","registry-owner","full-handle","foreground","start-child"),
        "caller":("not-called","pending","rejected","returned"),
        "callerStatus":("unobserved","completed","failed","running","approval-pending","approval-unavailable","unrecognized"),
        "rejection":("unobserved","policy-denied","aborted","timeout","unclassified"),
        "policy":("unobserved","not-indicated","denied","approval-pending","approval-unavailable"),
        "marker":("unobserved","absent","malformed","nonce-mismatch","nonce-matched","unreadable"),
        "pid":("unobserved","invalid","absent","zombie","live","unreadable"),
        "argv":("unobserved","absent","match","mismatch","unreadable"),
        "identity":("unobserved","absent","match","mismatch","unreadable"),
        "ownerMatch":("unobserved","match","mismatch"),"handle":("unobserved","full","not-full"),
        "foreground":("unobserved","match","mismatch"),"startChild":("unobserved","attempted","written","failed")}
    counts=("commandMatches","registryMatches");times=("firstUnmetUs","callerUs","snapshotUs")
    if type(x) is not dict or set(x)!=set(enums)|set(counts)|set(times):return None
    if any(x[k] not in allowed for k,allowed in enums.items()):return None
    if any(x[k] is not None and (type(x[k]) is not int or not 0<=x[k]<=2) for k in counts):return None
    snap=x["snapshotUs"]
    if type(snap) is not int or not 1<=snap<=120_000_000:return None
    if any(x[k] is not None and (type(x[k]) is not int or not 1<=x[k]<=snap) for k in times[:2]):return None
    if (x["firstUnmet"] is None)!=(x["firstUnmetUs"] is None):return None
    if (x["caller"] in ("pending","not-called"))!=(x["callerUs"] is None):return None
    if (x["caller"]=="returned")!=(x["callerStatus"]!="unobserved"):return None
    if (x["caller"]=="rejected")!=(x["rejection"]!="unobserved"):return None
    return {**{k:x[k] for k in enums},**{k:x[k] for k in counts+times}}

def main():
    env=os.environ;root=Path(env["RUNNER_TEMP"]).resolve(strict=True)/PROFILE;data=root/"out"
    need(env["GITHUB_RUN_ATTEMPT"]=="1" and re.fullmatch("[0-9a-f]{40}",env["GITHUB_SHA"]) and env["GITHUB_SHA"]!=PARENT and
         re.fullmatch("[1-9][0-9]{0,18}",env["GITHUB_RUN_ID"]))
    result=dict(profile=PROFILE,validation=env["GITHUB_SHA"],parent=PARENT,product=PRODUCT,tree=TREE,run=env["GITHUB_RUN_ID"],
                attempt=1,prior=PRIOR,firstTrial=FIRST_TRIAL,suite=SUITE,title=TITLE,outcome="inconclusive")
    stage="selection"
    try:
        p=data/"vitest.json";b=raw(p,1_000_000);rep=json.loads(b);suite,=rep["testResults"];test,=suite["assertionResults"]
        need(rep["numTotalTests"]==1 and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[] and
             test["fullName"]==test["title"]==TITLE and type(test.get("retryCount",0)) is int and test.get("retryCount",0)==0)
        result["reportSha256"]=hashlib.sha256(b).hexdigest();stage="trial"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and
             rep["numPassedTests"]==1 and rep["numFailedTests"]==rep["numFailedTestSuites"]==rep["numPendingTests"]==rep["numTodoTests"]==0 and not test["failureMessages"])
        e=obj(data/"case.json",6500);need(bound(e,env) and e["product"]==PRODUCT and e["tree"]==TREE and e["attempt"]=="1")
        result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=stage
    try:
        d=obj(data/"diagnostic.json",2048)
        if (bound(d,env) and d.get("last") in ("setup","launch","root","relation","return","handoff","disappearance","completed","complete") and
            type(d.get("joined")) is bool and type(d.get("intervened")) is bool):
            result["diagnostic"]={"last":d["last"],"joined":d["joined"],"intervened":d["intervened"]}
            root_obs=root_diagnostic(d.get("root"))
            if root_obs is not None:result["diagnostic"]["beforeCleanup"]=root_obs
    except (ValueError,KeyError,OSError,TypeError,RecursionError):pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    b=encode()
    if len(b)>8192 and "diagnostic" in result:del result["diagnostic"];b=encode()
    need(len(b)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as out:out.write(b)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
