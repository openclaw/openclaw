"""Verify two successful monitor outcomes against one independently subscribed recipient."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="scheduled-monitor-001"
PARENT="deda27ede5ef42dfa37b1451483013a4e61d8aab"
PRODUCT="9f170ae932ed5500f7beaf374b4be1fe5dd75aac"
TREE="eae22358945913a0a86aca0711092fd5cb7cfc7e"
SUITE="src/gateway/server.scheduled-monitor-001.product.test.ts"
TITLE="delivers one progress notification and no quiet notification to the same subscribed receiver"
PRIOR=dict(run="53069607151",attempt=1,head=PARENT,authorization="164333775897",trial="164333830523",totalJobs=50,skippedJobs=48,
           artifact="18372872826",zipBytes=1080,zipSha256="4c24354b76833a66f0545598c346bc48d794c1ea7293f36c14c13e10c0c67383",
           receiptSha256="a898519c208c37bf2b3b3d582bd0a93d15882c71d96f16d0adaf3b6c40e70736",outcome="pass")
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
    keys(e,"validation product tree run attempt route physical receiver steps joined finalCount connections")
    need(num(e["finalCount"],1) and num(e["connections"],1) and all(tag(e[k]) for k in ("route","physical","receiver")))
    need(type(e["steps"]) is list and len(e["steps"])==2)
    final=hashlib.sha256(b"The local status card is blue.").hexdigest()
    for row,kind in zip(e["steps"],("no_change","progress"),strict=True):
        keys(row,"outcome job historyJob requestRun historyRun agentRun session physical receiver deliveryRun modelSession mode status completion delivery suppression delivered final tool arrivals paired finished pushCount")
        need(all(tag(row[k]) for k in ("job","historyJob","requestRun","historyRun","agentRun","session","physical","receiver","deliveryRun","modelSession","tool")))
        need(row["job"]==row["historyJob"] and row["requestRun"]==row["historyRun"] and row["modelSession"]!=row["physical"])
        need((row["session"],row["physical"],row["receiver"])==(e["route"],e["physical"],e["receiver"]))
        need((row["outcome"],row["mode"],row["status"],row["completion"],row["final"])==(kind,"announce","ok","succeeded",final))
        quiet=kind=="no_change"
        need(row["delivery"]==("not-delivered" if quiet else "delivered") and row["delivered"] is (not quiet) and row["suppression"]==("silent" if quiet else None))
        for k,n in (("arrivals",2),("paired",1),("finished",1),("pushCount",0 if quiet else 1)):need(num(row[k],n))
    a,b=e["steps"]
    for k in ("job","requestRun","agentRun","deliveryRun","modelSession","tool"):need(a[k]!=b[k])
    j=e["joined"];keys(j,"pushedId storedId historyId pushJob diskJob pushRun diskRun body")
    need(all(tag(x) for x in j.values()) and j["pushedId"]==j["storedId"]==j["historyId"] and j["pushJob"]==j["diskJob"]==b["job"])
    need(j["pushRun"]==j["diskRun"]==b["deliveryRun"] and j["body"]==b["final"])
    return {k:e[k] for k in ("route","physical","receiver","steps","joined","finalCount","connections")}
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
        keys(d,"validation product tree run attempt stage which done arrivals pushes broken")
        need(d["stage"] in ("startup","subscribed","create","run","settlement","recipient","fence","complete") and d["which"] in ("none","no_change","progress"))
        need(type(d["broken"]) is bool and all(type(d[k]) is int and 0<=d[k]<=cap for k,cap in (("done",2),("arrivals",3),("pushes",4))))
        result["diagnostic"]={k:d[k] for k in ("stage","which","done","arrivals","pushes","broken")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
