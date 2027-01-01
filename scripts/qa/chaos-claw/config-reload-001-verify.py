"""Verify two real, conflicting writes and their independently observed terminal application receipts."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="config-reload-001"
PARENT="cc409c275669a5b0154dacace5deaeb2a74378b3"
PRODUCT="dee258b09ed4964254520c6ba3df0f2d5dbc22f6"
TREE="f3ef2d6bb6e5ed5804fb7327ec15209a788dc6b6"
SUITE="src/gateway/server.config-reload-001.product.test.ts"
TITLE="supersedes the first saved seam color while hot reload waits for the plugin lease"
PRIOR=dict(run="53063403610",attempt=1,head=PARENT,authorization="164313588126",trial="164313653783",totalJobs=46,skippedJobs=44,
           artifact="18371155248",zipBytes=1135,zipSha256="ff8286441f0dd6d36c02d93343c59270b96a207afae2e5bfa86b6fb6eb48763a",
           receiptSha256="09aa8c0884d769fa81f0b9f21df76c3d5baea2f446afab56d2fe0519e45b26ac",outcome="inconclusive")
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
    keys(e,"validation product tree run attempt baseline savedA savedB final a b terminalA terminalB wait time")
    s,a,b,f=[e[k] for k in ("baseline","savedA","savedB","final")]
    base,one,two="#102030","#426486","#bd8642"
    for x,saved,applied in ((s,base,base),(a,one,base),(b,two,base),(f,two,two)):
        keys(x,"req cas rev applied saved runtime")
        need(x["saved"]==saved and x["runtime"]==applied and all(tag(x[k]) for k in ("req","cas","rev","applied")))
    need(s["rev"]==s["applied"]==a["applied"]==b["applied"] and f["rev"]==f["applied"]==b["rev"] and b["cas"]==f["cas"])
    need(len({s["cas"],s["rev"],a["cas"],a["rev"],b["cas"],b["rev"]})==6)
    reads=[x["req"] for x in (s,a,b,f)]
    for x,previous,current,color in ((e["a"],s,a,one),(e["b"],a,b,two)):
        keys(x,"request connection base cas revision disk color claimed original");reads.append(x["request"])
        need(all(tag(x[k]) for k in ("request","connection","disk")) and x["base"]==previous["cas"] and x["cas"]==current["cas"] and x["revision"]==current["rev"])
        need(x["color"]==color and x["claimed"] is True and x["original"] is True)
    need(len(set(reads))==6 and e["a"]["connection"]!=e["b"]["connection"] and e["a"]["disk"]!=e["b"]["disk"])
    for k,r,snap,state,rpc in (("terminalA","a",a,"superseded","UNAVAILABLE"),("terminalB","b",b,"applied","success")):
        x=e[k];keys(x,"request status rpc cas");need((x["request"],x["status"],x["rpc"],x["cas"])==(e[r]["request"],state,rpc,snap["cas"]))
    h=e["wait"];keys(h,"database holder reportedHolder contender sameLease epoch kind")
    need(all(tag(h[k]) for k in ("database","holder","reportedHolder","contender")) and h["holder"]==h["reportedHolder"]!=h["contender"] and
         h["sameLease"] is True and h["kind"]=="held" and type(h["epoch"]) is int and 0<=h["epoch"]<2**53)
    tm=e["time"];keys(tm,"baselineSent baseline holder patchASent writeA held midASent checkedA patchBSent writeB receiptA midBSent checkedB release receiptB rpcB finalSent done")
    need(all(type(x) is int for x in tm.values()) and sorted(tm.values())==list(range(1,len(tm)+1)))
    for order in ("baselineSent baseline holder patchASent writeA held midASent checkedA patchBSent writeB midBSent checkedB release receiptB rpcB finalSent done","patchBSent receiptA midBSent"):
        stamps=[tm[k] for k in order.split()];need(stamps==sorted(stamps))
    return {k:e[k] for k in ("baseline","a","wait","savedA","b","terminalA","savedB","terminalB","final","time")}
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
        outcomes=("unobserved","pending","applied","applied-restart-required","restart-pending","superseded","failed","stopped","unclaimed","deferred","error")
        need(d["stage"] in ("setup","gateway","baseline","holder","write-A","held","saved-A","write-B","saved-B","release","applied","final","complete") and
             all(type(d[k]) is bool for k in ("heldSeen","released","duplicate")) and all(d[k] in outcomes for k in ("a","b")))
        result["diagnostic"]={k:d[k] for k in ("stage","heldSeen","released","duplicate","a","b")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
