"""Verify the one selected collector test; publish only bounded hashes, states and intervals."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-049"
PARENT="e781fa8d6fbd8b41b71dd8682afd83f695250ffd"
PRODUCT="c022a501436c5b55ebd58417e41d122f72092623"
TREE="cff3052fc0589072a14ead5ddfec7e204239f9bf"
SUITE="src/gateway/server.agent-tools-049.product.test.ts"
TITLE="keeps a cell parked while one bounded collector join expires and the same pair settles"
PRIOR={"run":"52987477894","head":PARENT,"attempt":1,"authorization":"164061478021","trial":"164061563079","totalJobs":24,
       "skippedJobs":22,"artifact":"18340615011","zipSha256":"a0054661a0e406e9613ee08cd7167bbeb82435817f6869c4a9825b6c0d53f940"}
def need(ok):
    if not ok:raise ValueError("incomplete evidence")
def safe(x):return type(x) is int and 0<x<2**53
def tag(x):return type(x) is str and re.fullmatch("[0-9a-f]{32}",x) is not None
def two(x):return type(x) is list and len(x)==2 and all(tag(z) for z in x) and len(set(x))==2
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
    ids=e["ids"];keys=e["children"];owner=e["owner"];finals=e["finals"]
    need(two(ids) and two(keys) and two(finals) and tag(owner) and len(set(ids+keys+[owner]))==5)
    db=e["db"];need(set(db)=={"registered","mixed","expired","settled","reread"})
    def rows(name,states):
        pair=db[name];need(type(pair) is list and len(pair)==2)
        for i,row in enumerate(pair):
            need(type(row) is list and len(row)==7 and row[:3]==[ids[i],keys[i],owner] and tag(row[3]) and row[4]==states[i])
            need((row[5:]==[None,None]) if row[4]=="running" else (row[5]==finals[i] and tag(row[6])))
            need(row[3]==db["registered"][i][3])
    rows("registered",["running","running"])
    for phase in ("mixed","expired"):rows(phase,["done","running"])
    for phase in ("settled","reread"):rows(phase,["done","done"])
    need(db["registered"][1]==db["mixed"][1] and db["expired"]==db["mixed"] and
         db["settled"][0]==db["mixed"][0] and db["reread"]==db["settled"])
    all_done=[[ids[i],keys[i],"done",finals[i]] for i in range(2)]
    full={"completed":all_done,"pending":[],"errors":0};partial={"completed":all_done[:1],"pending":[ids[1]],"errors":0}
    calls=e["calls"];values=e["values"];need(set(calls)==set(values)=={"cell","nested","reread"})
    # Reject a correct-looking return from either layer without corresponding real native options/results.
    times={}
    for mode in ("cell","nested","reread"):
        c=calls[mode];expected=partial if mode=="nested" else full
        need(set(c)=={"ids","all","seconds","enter","exit","native"} and c["ids"]==ids and c["all"] is True and
             ((type(c["seconds"]) is int and c["seconds"]==1) if mode=="nested" else c["seconds"] is None) and
             safe(c["enter"]) and safe(c["exit"]) and c["enter"]<c["exit"] and same(c["native"],expected) and same(values[mode],expected))
        times[mode]={"enterUs":c["enter"],"exitUs":c["exit"],"awaitResults":True,"timeoutSeconds":c["seconds"]}
    tm=e["time"];need(set(tm)=={"aSaved","expiredRead","releaseB","end"} and all(safe(x) for x in tm.values()))
    c,n,r=(calls[k] for k in ("cell","nested","reread"))
    need(tm["aSaved"]<=c["enter"]<=n["enter"] and n["exit"]-n["enter"]>=1_000_000 and
         n["exit"]<=tm["expiredRead"]<=tm["releaseB"]<c["exit"]<=r["enter"] and r["exit"]<=tm["end"])
    return dict(ids=ids,childKeys=keys,owner=owner,finalDigests=finals,db=db,nativeAndCellResults=values,
                nativeAdmissions=times,eventsUs=tm,nestedElapsedUs=n["exit"]-n["enter"])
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
        e=obj(data/"case.json",7100);need(bound(e,env) and e["product"]==PRODUCT and e["tree"]==TREE and e["attempt"]=="1")
        result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=stage
    try:
        d=obj(data/"diagnostic.json",512)
        if (bound(d,env) and d["last"] in ("setup","register","mixed","cell-admitted","deadline","reread","complete") and
            type(d["observedCalls"]) is int and 0<=d["observedCalls"]<=3):
            result["diagnostic"]={"last":d["last"],"observedCalls":d["observedCalls"]}
    except (ValueError,KeyError,OSError,TypeError,RecursionError):pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    b=encode()
    if len(b)>8192 and "diagnostic" in result:del result["diagnostic"];b=encode()
    need(len(b)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as out:out.write(b)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
