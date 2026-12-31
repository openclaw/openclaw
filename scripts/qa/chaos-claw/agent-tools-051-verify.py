"""Verify the one selected collector test; publish only bounded hashes, states and intervals."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-051"
PARENT="eabf6a6a7e49724e40ac26af7039c0044ddc7faf"
PRODUCT="b8c932ceae05036b9c3fdc46553131b0dc3d637e"
TREE="5137c0024cf35ebca3eaf8be6adce17f0efb8378"
SUITE="src/agents/bash-tools.process.agent-tools-051.product.test.ts"
TITLE="resets the writable PTY idle hint on new output without reading stdin"
PRIOR={"run":"52992395490","head":PARENT,"attempt":1,"authorization":"164078025577","trial":"164078086396","totalJobs":26,
       "skippedJobs":24,"artifact":"18342150528","zipSha256":"17713bd49d8861891159f4c45db1c69fcc7fa795070009e0d71ae39a4a9c8cbf"}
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
    tag=lambda x:type(x) is str and re.fullmatch("[0-9a-f]{64}",x) is not None
    whole=lambda x:type(x) is int and 0<=x<2**53
    same=lambda a,b:json.dumps(a,sort_keys=True,allow_nan=False)==json.dumps(b,sort_keys=True,allow_nan=False)
    package={"wrapper":"1.2.0-beta.19","platformPackage":"@lydell/node-pty-linux-x64","platformVersion":"1.2.0-beta.19","os":"linux","arch":"x64"}
    need(same(e["package"],package) and type(e["preparations"]) is int and e["preparations"]==1)
    handle=e["handle"];owner=e["owner"];markers=e["markers"];need(tag(handle) and tag(owner) and type(markers) is list and len(markers)==2 and
        all(tag(x) for x in markers) and len(set([owner,handle,*markers]))==4)
    a,b=markers;s=e["samples"];names=("aLog","aPoll","idleLog","idlePoll","bPoll","bLog")
    need(type(s) is dict and set(s)==set(names));empty=hashlib.sha256(b"(no new output)").hexdigest()
    end=e["launchUs"];need(safe(end))
    for k,action,payload,retained,idle in (
        ("aLog","log",[a],[a],False),("aPoll","poll",[a],[a],False),
        ("idleLog","log",[a],[a],True),("idlePoll","poll",[empty],[a],True),
        ("bPoll","poll",[b],[a,b],False),("bLog","log",[a,b],[a,b],False)):
        x=s[k];need(set(x)=={"action","handle","status","stdinWritable","waitingForInput","hint","payload","retained","empty","enterUs","returnUs","wallAgeMs","lastOutputMs","idleMs"})
        need(x["handle"]==handle and x["action"]==action and x["status"]=="running" and x["stdinWritable"] is True and
            x["waitingForInput"] is idle and x["hint"]==("may-be-waiting" if idle else "absent") and
            x["empty"] is (k=="idlePoll") and x["payload"]==payload and x["retained"]==retained)
        need(all(whole(x[n]) for n in ("wallAgeMs","lastOutputMs","idleMs")) and
            x["wallAgeMs"]-x["lastOutputMs"]==x["idleMs"] and (x["idleMs"]>=15200 if idle else x["idleMs"]<3000))
        need(safe(x["enterUs"]) and safe(x["returnUs"]) and end<=x["enterUs"]<=x["returnUs"]);end=x["returnUs"]
    a_ms=s["aLog"]["lastOutputMs"];b_ms=s["bPoll"]["lastOutputMs"]
    need(a_ms>18000 and s["aLog"]["returnUs"]-e["launchUs"]>18_000_000 and all(s[k]["lastOutputMs"]==a_ms for k in names[:4]))
    need(safe(e["drainedUs"]) and s["aPoll"]["returnUs"]<=e["drainedUs"] and
        s["idleLog"]["enterUs"]-e["drainedUs"]>=15_200_000 and b_ms>s["idlePoll"]["wallAgeMs"] and s["bLog"]["lastOutputMs"]==b_ms)
    terminal=e["end"];need(set(terminal)=={"handle","logHandle","status","code","reason","signal","aggregate","log","outcome","atUs"} and
        terminal["handle"]==terminal["logHandle"]==handle and terminal["status"]=="completed" and type(terminal["code"]) is int and terminal["code"]==0 and
        terminal["reason"]=="exit" and terminal["signal"] is None and terminal["aggregate"]==terminal["log"]==terminal["outcome"]==markers and
        safe(terminal["atUs"]) and end<=terminal["atUs"])
    return {k:e[k] for k in ("owner","handle","markers","package","preparations","launchUs","samples","drainedUs","end")}
def main():
    env=os.environ;root=Path(env["RUNNER_TEMP"]).resolve(strict=True)/PROFILE;data=root/"out"
    need(env["GITHUB_RUN_ATTEMPT"]=="1" and re.fullmatch("[0-9a-f]{40}",env["GITHUB_SHA"]) and env["GITHUB_SHA"]!=PARENT and
         re.fullmatch("[1-9][0-9]{0,18}",env["GITHUB_RUN_ID"]))
    result=dict(profile=PROFILE,validation=env["GITHUB_SHA"],parent=PARENT,product=PRODUCT,tree=TREE,run=env["GITHUB_RUN_ID"],
                attempt=1,prior=PRIOR,suite=SUITE,title=TITLE,outcome="inconclusive")
    stage="selection"
    try:
        p=data/"vitest.json";b=raw(p,1_000_000);rep=json.loads(b);suite,=rep["testResults"];test,=suite["assertionResults"]
        need(rep["numTotalTests"]==1 and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[] and
             test["fullName"]==test["title"]==TITLE and type(test.get("retryCount",0)) is int and test.get("retryCount",0)==0)
        result["reportSha256"]=hashlib.sha256(b).hexdigest();stage="trial"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and
             rep["numPassedTests"]==1 and rep["numFailedTests"]==rep["numFailedTestSuites"]==rep["numPendingTests"]==rep["numTodoTests"]==0 and not test["failureMessages"])
        e=obj(data/"case.json",7000);need(bound(e,env) and e["product"]==PRODUCT and e["tree"]==TREE and e["attempt"]=="1")
        result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=stage
    try:
        d=obj(data/"diagnostic.json",512)
        if (bound(d,env) and d.get("last") in ("package","launch","await-A","aLog","aPoll","silence","idleLog","idlePoll","await-B","bPoll","bLog","exit","complete") and
            d.get("hold") in (None,"pty-unavailable","pty-fallback","pty-launch","pty-unwritable","not-a-tty")):
            result["diagnostic"]={"last":d["last"],"eligibilityHold":d.get("hold")}
    except (ValueError,KeyError,OSError,TypeError,RecursionError):pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    b=encode()
    if len(b)>8192 and "diagnostic" in result:del result["diagnostic"];b=encode()
    need(len(b)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as out:out.write(b)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
