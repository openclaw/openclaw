"""Read only the selected Vitest report and bounded synthetic observations."""
import base64,hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-003"
PARENT="f27096c8216fe49ff6c33b2b76d80bcc4e02487d"
PRODUCT="6103ff30fed8e906b5b1f86cd35d9762acf2e74d"
TREE="b19f4fe10f3dd3abae571ab461adf46c26f24081"
SUITE="src/gateway/server.agent-tools-003.product.test.ts"
TITLE="reports an earlier paused child without yielding and delivers its resumed task result to the parent"
PRIOR={"run":"53031245052","head":"074f0d6023693e10bbb96b345e2c7246261bc934","attempt":1,"authorization":"164207945936","trial":"164208028526","totalJobs":34,"skippedJobs":32,
       "artifact":"18357004382","zipSha256":"757e592ef95077275bc110215e0e88fbdba2f4a2883b75a279dc79ae066ad8cf","outcome":"pass"}
TRIAL1={"run":"53036952935","head":"9f20df7cf8df5ea91e850f24190728cba31f51c7","attempt":1,"authorization":"164226838793","trial":"164226912002","totalJobs":36,"skippedJobs":34,
       "artifact":"18359034959","zipSha256":"5e697d056b26dec2a74c7da046022a06f78db6c70d93340cad247c853410b52a",
       "receiptSha256":"0e7207c7bd915c82f2b6d9c695f3c0753586860933c931594da0343dcfbdfab1","outcome":"inconclusive"}
TRIAL2={"run":"53038668712","head":PARENT,"attempt":1,"authorization":"164232469614","trial":"164232531175","totalJobs":36,"skippedJobs":34,
        "artifact":"18361060117","zipSha256":"aa4e331ea27303aaac47d755866d816eb2daaae1c2d60b6fe68ec3353d7f9dde",
        "receiptSha256":"af521511126fc209939a0fd7c58032d2d472373e6726dc4084284eac5f0a162f","outcome":"inconclusive"}
CHECKS=("child-terminal","pause-vs-final","final-run","typed-event","current-carrier","data-range","wire-result")
def need(x):
    if not x:raise ValueError("incomplete evidence")
def h(s):return base64.urlsafe_b64encode(hashlib.sha256(s.encode()).digest()).rstrip(b"=").decode()
def tag(x):return type(x) is str and re.fullmatch(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]",x) is not None
def exact(o,keys):need(type(o) is dict and set(o)==set(keys.split()))
def same(a,b):return json.dumps(a,sort_keys=True,allow_nan=False)==json.dumps(b,sort_keys=True,allow_nan=False)
def grade(e):
    key,sid,root,probe,resume=[e[k] for k in ("key","sid","root","probe","resume")]
    spawn,cy,py=e["calls"]
    child,ck,csid,taskrun,owner,issuer,sc,task=e["spawn"]
    ids=[key,sid,root,probe,resume,spawn,cy,py,child,ck,csid]
    need(all(tag(x) for x in ids) and len(set(ids))==len(ids) and (taskrun,owner,issuer,sc,task)==(child,key,root,spawn,e["task"]) and tag(task))
    need(e["rootAck"]==root and e["probeAck"]==probe and e["resumeAck"]==[resume,ck])
    need(e["childStart"]==[child,cy,"message",h("I need the remaining folio detail.")] and e["childYield"]==[child,cy,"yielded",e["childStart"][3]])
    need(e["probeStart"]==[probe,py,[],key] and same(e["before"],e["after"]) and len(e["before"])==8)
    wake=e["before"][-1];need(type(wake) is bool and same(e["before"],[child,ck,child,"sessions_yield",True,"terminal",None,wake]))
    need(same(e["wakeStart"],wake))
    rr=e["roster"];need(len(rr)==11 and same(rr[:9],[probe,py,"already_pending",1,child,ck,"paused",wake,wake]) and tag(rr[9]) and rr[9]==rr[10])
    need(same(e["pair"],[probe,py,rr[9],wake]))
    pr=e["probeInput"];restarted=e["resumed"];fields="run key sid row source canonical typed wire"
    exact(pr,fields);exact(restarted,fields+" marker task owner answer model")
    for msg,run,k,session,source,canonical in ((pr,probe,key,sid,e["probeSource"],e["question"]),(restarted,resume,ck,csid,e["resumeSource"],e["marker"])):
        need(all(tag(x) for x in msg.values()) and (msg["run"],msg["key"],msg["sid"],msg["source"],msg["canonical"])==(run,k,session,source,canonical) and msg["typed"]==msg["wire"])
    need(pr["row"]!=restarted["row"] and e["probeSource"]!=e["resumeSource"] and e["question"]!=e["marker"] and restarted["marker"]==e["marker"] and
        (restarted["task"],restarted["owner"],restarted["model"])==(child,key,h("folio-child")) and restarted["answer"]!=e["marker"])
    n=e["normal"];exact(n,"run session phase wait answer row")
    need((n["run"],n["session"],n["phase"],n["wait"],n["answer"])==(probe,key,"completed","ok",h("A continuation is needed; this turn is complete.")) and
        tag(n["row"]) and tag(e["firstRow"]) and n["row"]!=e["firstRow"])
    rd=e["delivery"];exact(rd,"target sid model run expectedRun source child childSid current event")
    need(all(tag(x) for x in rd.values()) and (rd["target"],rd["sid"],rd["model"],rd["source"],rd["child"],rd["childSid"])==
        (key,sid,h("folio-parent"),resume,ck,csid) and rd["run"]==rd["expectedRun"] and rd["run"] not in ids and rd["current"]==restarted["answer"])
    need(e["dispatch"]==[rd["run"],key,sid,resume])
    if "pauseNotice" in e:
        pause=e["pauseNotice"];need(isinstance(pause,list) and len(pause)==3 and pause[0]==child and all(tag(x) for x in pause) and pause[1]!=rd["run"])
    f=e["fence"];exact(f,"child task terminal recipient starts results samples changes")
    need((f["child"],f["task"],f["terminal"],f["recipient"])==(resume,child,rd["current"],rd["run"]) and
         same([f["starts"],f["results"]],[1,1]) and type(f["samples"]) is int and 4<=f["samples"]<=10000 and type(f["changes"]) is int and 0<=f["changes"]<=10000)
    tm=e["time"];exact(tm,"spawnIssue spawnStart spawnAccepted spawnBound childOpening spawnPair firstDone pauseIssue pauseStart pauseResult publishedPause paused probeIssue probeStart roster pair normal continuation resumed delivered end")
    need(all(type(x) is int and 0<x<2**53 for x in tm.values()) and len(set(tm.values()))==len(tm))
    for order in ("spawnIssue spawnStart spawnAccepted spawnBound spawnPair firstDone pauseIssue pauseStart pauseResult paused",
                  "spawnBound childOpening pauseIssue publishedPause paused","paused probeIssue probeStart roster pair normal continuation resumed delivered end"):
        ts=[tm[k] for k in order.split()];need(ts==sorted(ts))
    return {k:e[k] for k in ("key","sid","root","probe","resume","task","calls","spawn","childStart","childYield","rootAck","firstRow","before","probeAck","probeInput","probeStart","wakeStart",
                              "roster","pair","normal","after","marker","resumeAck","resumed","delivery","fence","time","probeSource","resumeSource","question","dispatch",*(("pauseNotice",) if "pauseNotice" in e else ()))}
def raw(p,limit):
    need(p.resolve(strict=True)==p)
    with os.fdopen(os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as fd:
        st=os.fstat(fd.fileno());need(stat.S_ISREG(st.st_mode) and 0<st.st_size<=limit)
        b=fd.read(limit+1);need(len(b)==st.st_size);return b
def obj(p,cap):
    def unique(pairs):
        d=dict(pairs);need(len(d)==len(pairs));return d
    x=json.loads(raw(p,cap),object_pairs_hook=unique);need(type(x) is dict);return x
def bound(c,env):
    return c["validation"]==env["GITHUB_SHA"] and c["run"]==env["GITHUB_RUN_ID"]
def main():
    env=os.environ;root=Path(env["RUNNER_TEMP"]).resolve(strict=True)/PROFILE;data=root/"out"
    need(env["GITHUB_RUN_ATTEMPT"]=="1" and re.fullmatch("[0-9a-f]{40}",env["GITHUB_SHA"]) and env["GITHUB_SHA"]!=PARENT and
         re.fullmatch("[1-9][0-9]{0,18}",env["GITHUB_RUN_ID"]))
    result=dict(profile=PROFILE,validation=env["GITHUB_SHA"],parent=PARENT,product=PRODUCT,tree=TREE,run=env["GITHUB_RUN_ID"],
                attempt=1,prior=PRIOR,trial1=TRIAL1,trial2=TRIAL2,suite=SUITE,title=TITLE,outcome="inconclusive")
    stage="selection"
    try:
        p=data/"vitest.json";b=raw(p,1_000_000);rep=json.loads(b);suite,=rep["testResults"];test,=suite["assertionResults"]
        need(rep["numTotalTests"]==1 and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[] and
             test["fullName"]==test["title"]==TITLE and type(test.get("retryCount",0)) is int and test.get("retryCount",0)==0)
        result["reportSha256"]=hashlib.sha256(b).hexdigest();stage="trial"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and
             rep["numPassedTests"]==1 and rep["numFailedTests"]==rep["numFailedTestSuites"]==rep["numPendingTests"]==rep["numTodoTests"]==0 and not test["failureMessages"])
        e=obj(data/"case.json",6000);need(bound(e,env) and e["product"]==PRODUCT and e["tree"]==TREE and e["attempt"]=="1")
        result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=stage
    try:
        d=obj(data/"diagnostic.json",1024)
        stages=("startup","bootstrap","pause","probe","continue","delivery","complete")
        sites=stages+CHECKS+("none","http","unstable-roster","registry","native-tool","child-admission","child-opening","resumed-input","parent-opening","spawn-receipt","probe-input","probe-pair","pause-notice","parent-delivery")
        need(bound(d,env) and d["product"]==PRODUCT and d["tree"]==TREE and d["attempt"]=="1" and d["stage"] in stages and d["firstStop"] in sites)
        need(all(type(d[k]) is bool for k in ("broken","published","parked","paired","resumed","delivered")) and all(type(d[k]) is int and 0<=d[k]<=2 for k in ("starts","results")))
        need(type(d["observed"]) is dict and set(d["observed"])==set(CHECKS) and all(x in ("unobserved","matched","mismatch") for x in d["observed"].values()))
        need(all(type(d[k]) is bool for k in ("dispatchSeen","recipientHTTP","terminalRead","pausePrepared")))
        result["diagnostic"]={k:d[k] for k in ("stage","firstStop","broken","published","parked","starts","results","paired","resumed","delivered",
                                               "observed","dispatchSeen","recipientHTTP","terminalRead","pausePrepared")}
    except (ValueError,KeyError,OSError,TypeError,RecursionError):pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    b=encode()
    if len(b)>8192 and "diagnostic" in result:del result["diagnostic"];b=encode()
    need(len(b)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as out:out.write(b)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
