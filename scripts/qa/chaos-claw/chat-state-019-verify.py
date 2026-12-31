"""Verify one real CLI import per source, one selected test, and the bounded copy evidence."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path

PROFILE="chat-state-019"
PARENT="e4f691be7cd00db513c43c53b3181b274757690a"
PRODUCT="bf2ee5290c44f2917b170b120c3aebe84d089105"
TREE="5c6a64da2520c5dc97095e2d9364e865c86360ee"
SUITE="src/gateway/server.chat-state-019.product.test.ts"
TITLE="reports the bounded Claude history import and preserves only the ordinary destination copy"
PRIOR=dict(run="53041389016",attempt=1,head="f6ee74cb990fe5e65f414f4cccba1585a2ee19a2",authorization="164241476370",trial="164241544417",totalJobs=36,skippedJobs=34,
           artifact="18360138827",zipSha256="5488adc9239906d22b168cb7416e3aae9d99f070723d1bb3a90e3984d265898f",outcome="inconclusive")
TRIAL1=dict(run="53045792549",attempt=1,head=PARENT,authorization="164255978357",trial="164256033569",totalJobs=38,skippedJobs=36,
            artifact="18363456295",zipSha256="11c0a91e04ee9bc1e65c3ba680d9d6437a8e926d5e0775718cb642587778b7a5",
            receiptSha256="82940e90c242d14e9a72733ac4e0ab1b2136f7801764d4c0c1cb61fc701f186e",outcome="inconclusive")
def need(value):
    if not value: raise ValueError("missing observation")
def keys(data,names):need(type(data) is dict and set(data)==set(names.split()))
def tag(s):return type(s) is str and re.fullmatch(r"[a-f0-9]{64}",s) is not None
def num(a,b):return type(a) is int and a==b
def raw(path,limit):
    need(path.resolve(strict=True)==path)
    with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as f:
        st=os.fstat(f.fileno());need(stat.S_ISREG(st.st_mode) and 0<st.st_size<=limit)
        b=f.read(limit+1);need(len(b)==st.st_size);return b
def obj(pairs):
    d=dict(pairs);need(len(d)==len(pairs));return d
def read(path,limit):return json.loads(raw(path,limit),object_pairs_hook=obj)
def grade(e):
    keys(e,"validation product tree run attempt cases imports forbidden agents")
    need(num(e["imports"],2) and num(e["forbidden"],0) and num(e["agents"],0))
    need(type(e["cases"]) is list and len(e["cases"])==2)
    unique=set()
    def distinct(values):
        need(all(tag(x) and x not in unique for x in values) and len(set(values))==len(values));unique.update(values)
    for index,case in enumerate(e["cases"]):
        small=index==1;n=3 if small else 2;total=4 if small else 50000;count=4 if small else 50001
        keys(case,"thread source wire stdout store")
        s,w,o,d=(case[k] for k in ("source","wire","stdout","store"))
        keys(s,"digest bytes count empty ids text");keys(w,"request reply key created imported total complete")
        keys(o,"key line warning imported failed");keys(d,"key sid count notice kept oldestCopies noBindings noUpstream")
        need(num(s["count"],count) and num(s["empty"],count-3) and type(s["bytes"]) is int and 0<s["bytes"]<64*1024*1024)
        need(type(s["ids"]) is list and type(s["text"]) is list and len(s["ids"])==len(s["text"])==3)
        distinct([case["thread"],s["digest"],*s["ids"],*s["text"],w["request"],w["key"],d["sid"],d["notice"]])
        need(w["request"]==w["reply"] and w["created"] is True and w["complete"] is small and num(w["imported"],n) and num(w["total"],total))
        need(o["key"]==d["key"]==w["key"] and o["line"] is True and num(o["warning"],int(not small)) and num(o["imported"],1) and num(o["failed"],0))
        need(num(d["count"],n+1) and num(d["oldestCopies"],int(small)) and d["noBindings"] is True and d["noUpstream"] is True)
        need(type(d["kept"]) is list and len(d["kept"])==n)
        for row,j in zip(d["kept"],([0,1,2] if small else [1,2]),strict=True):
            keys(row,"row id text role");distinct([row["row"]])
            need((row["id"],row["text"],row["role"])==(s["ids"][j],s["text"][j],("assistant" if j==2 else "user")))
    return {k:e[k] for k in ("cases","imports","forbidden","agents")}
def main():
    env=os.environ;root=Path(env["RUNNER_TEMP"]).resolve(strict=True)/PROFILE;out=root/"out"
    head=env["GITHUB_SHA"];run=env["GITHUB_RUN_ID"]
    need(re.fullmatch("[0-9a-f]{40}",head) and head!=PARENT and re.fullmatch("[1-9][0-9]{0,18}",run) and env["GITHUB_RUN_ATTEMPT"]=="1")
    result=dict(profile=PROFILE,validation=head,parent=PARENT,product=PRODUCT,tree=TREE,prior=PRIOR,trial1=TRIAL1,run=run,attempt=1,suite=SUITE,title=TITLE,outcome="inconclusive")
    def bound(x):need(all(x[k]==v for k,v in dict(validation=head,run=run,attempt="1",product=PRODUCT,tree=TREE).items()))
    stage="selection"
    errors=(OSError,ValueError,KeyError,TypeError,IndexError,AttributeError,RecursionError)
    try:
        report=raw(out/"vitest.json",1_000_000);rep=json.loads(report,object_pairs_hook=obj);suite,=rep["testResults"];test,=suite["assertionResults"]
        need(num(rep["numTotalTests"],1) and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[] and test["fullName"]==test["title"]==TITLE and num(test.get("retryCount",0),0))
        result["reportSha256"]=hashlib.sha256(report).hexdigest();stage="import"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and not test["failureMessages"])
        need(num(rep["numPassedTests"],1) and all(num(rep[k],0) for k in ("numFailedTests","numFailedTestSuites","numPendingTests","numTodoTests")))
        e=read(out/"case.json",6000);bound(e);result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    try:
        d=read(out/"diagnostic.json",1024);bound(d)
        stages=("state","source","gateway","cli","rpc","stdout","source-read","entry","transcript","effects","complete")
        stops=("none","cli-request-count","locator","promise","outbound-count","inbound-count","response-status","payload-match","result-fields","cli-return")
        need(d["stage"] in stages and d["firstStop"] in stages+stops and d["which"] in ("none","bounded","control") and type(d["done"]) is int and 0<=d["done"]<=2)
        a=d["rpc"];keys(a,"cli requests locator promise outbound wireLocator inbound status payload fields")
        need(all(type(a[k]) is int and 0<=a[k]<=2 for k in ("requests","outbound","inbound")))
        need(all(a[k] in ("unobserved","match","mismatch") for k in ("locator","wireLocator","payload","fields")))
        need(a["cli"] in ("unobserved","returned","threw") and a["promise"] in ("unobserved","threw","not-returned","resolved","rejected") and
             a["status"] in ("unobserved","ok","error","invalid"))
        result["diagnostic"]={k:d[k] for k in ("stage","which","done","firstStop","rpc")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
