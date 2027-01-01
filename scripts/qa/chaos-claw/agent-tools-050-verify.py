"""Verify the scoped service census before and after a stock session-cap refusal and all natural exits."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-050"
PARENT="a47c2616fa22001667fc42775d2fa81a2185fbb0"
PRODUCT="a087293e11c1bc874dfb8d4365f554db84df1791"
TREE="ad9dc12deb0d2656ce30b8b9ccf51ea1fbc9a256"
SUITE="src/agents/bash-tools.agent-tools-050.test.ts"
TITLE="refuses a seventeenth service without evicting any of the sixteen running services"
PRIOR=dict(run="53077598663",attempt=1,head=PARENT,authorization="164359557944",trial="164359589949",totalJobs=58,skippedJobs=56,
           artifact="18376890948",zipBytes=1464,zipSha256="76192283dde38e86f1dbd5f0f4f77e5934b456dcc6db5238bf66b8d5acafdd9c",
           receiptSha256="2394237f656e415a9322f0a2384ab5bd24f7befed5ba2ce4250616c604a283e3",outcome="pass")
ARCHIVE=dict(trial="plugin_lifecycle_001",head="6910553b4f9c31516a7fbe9f38ec4e71fa308852",workflowSha256="9142833eb3cc547a6a3f92b0da754c12ce1060bf25c765fae08c3ac963e1cccf",run="53055914038",artifact="18366932766")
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
    import base64
    def digest(data):return base64.urlsafe_b64encode(hashlib.sha256(data.encode("utf8")).digest()).decode("ascii").rstrip("=")
    def measure(v):return digest(json.dumps(v,ensure_ascii=False,separators=(",",":"),allow_nan=False))
    def d(x):return type(x) is str and re.fullmatch(r"[A-Za-z0-9_-]{43}",x) is not None
    keys(e,"validation product tree run attempt owner rows before after exitJoin polled requested refusal rejected noHandle absent boundaries intervened clocks")
    need(d(e["owner"]) and d(e["requested"]) and e["intervened"] is False and num(e["polled"],16))
    rows=e["rows"];need(type(rows) is list and len(rows)==16)
    for x in rows:
        need(type(x) is list and len(x)==6 and all(d(x[i]) for i in (0,3,4)) and all(type(x[i]) is int and 0<x[i]<2**53 for i in (1,2,5)))
    for i in (0,1,3,4):need(len({x[i] for x in rows})==16)
    need(e["requested"] not in {x[3] for x in rows})
    need(e["before"]==e["after"]==measure(sorted(rows,key=lambda x:x[0])))
    need(e["exitJoin"]==measure([[x[0],"0","exit","absent"] for x in rows]))
    need(e["refusal"]==digest("Cannot start another background service. This session runs 16 of 16 allowed services (Gateway: 16 of 64). Use process list to see them and process kill <sessionId> to stop ones you no longer need."))
    need(e["rejected"]=="rejected" and e["noHandle"] is True)
    need(type(e["absent"]) is list and len(e["absent"])==3 and all(x is True for x in e["absent"]))
    need(type(e["boundaries"]) is list and len(e["boundaries"])==3 and all(type(x) is list and len(x)==2 and all(num(n,16) for n in x) for x in e["boundaries"]))
    seq="filled before requested refused after release collected end".split()
    keys(e["clocks"]," ".join(seq));need(all(num(e["clocks"][k],i) for i,k in enumerate(seq,1)))
    return {k:e[k] for k in ("owner","rows","before","after","exitJoin","polled","requested","refusal","rejected","noHandle","absent","boundaries","intervened","clocks")}
def main():
    env=os.environ;root=Path(env["RUNNER_TEMP"]).resolve(strict=True)/PROFILE;out=root/"out"
    head=env["GITHUB_SHA"];run=env["GITHUB_RUN_ID"]
    need(re.fullmatch("[0-9a-f]{40}",head) and head!=PARENT and re.fullmatch("[1-9][0-9]{0,18}",run) and env["GITHUB_RUN_ATTEMPT"]=="1")
    result=dict(profile=PROFILE,validation=head,parent=PARENT,product=PRODUCT,tree=TREE,prior=PRIOR,archivedTrial=ARCHIVE,run=run,attempt=1,suite=SUITE,title=TITLE,outcome="inconclusive")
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
        keys(d,"validation product tree run attempt stage launched polled intervened denial")
        need(d["stage"] in ("setup","start","before","refusal","after","release","completion","complete"))
        need(all(type(d[k]) is bool for k in ("intervened","denial")) and all(type(d[k]) is int and 0<=d[k]<=16 for k in ("launched","polled")))
        result["diagnostic"]={k:d[k] for k in ("stage","launched","polled","intervened","denial")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
