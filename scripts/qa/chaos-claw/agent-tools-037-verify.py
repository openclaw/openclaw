"""Verify real TUI decisions, original ask_user results and the native reader observations."""
import base64,hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-037"
PARENT="6910553b4f9c31516a7fbe9f38ec4e71fa308852"
PRODUCT="d40fad6d435f9504b832ed8d0d7a3c4226139e22"
TREE="ccd9edb34ca283ae5f1b2d54806ed80194777d0f"
SUITE="src/tui/local.agent-tools-037.test.ts"
TITLE="requires a fresh owning read after a manual action and keeps unresolved TUI handoffs blocked"
PRIOR=dict(run="53055914038",attempt=1,head=PARENT,authorization="164289085566",trial="164289137203",totalJobs=44,skippedJobs=42,
           artifact="18366932766",zipBytes=1230,zipSha256="985f9cfa1114f26ee914f8423df4157b9ef7941ec0d6b8d4f4f037980f80f6c7",
           receiptSha256="7b222ade95e872e8ad05eabaea4dc803ea3393d6725402b072b90130177bb85b",outcome="pass")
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
def h(s):return base64.urlsafe_b64encode(hashlib.sha256(s.encode()).digest()).rstrip(b"=").decode()
def tag(x):return type(x) is str and re.fullmatch(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]",x) is not None
def stamp(x):return type(x) is int and 0<x<2**53
def grade(e):
    keys(e,"validation product tree run attempt tags rows");tags=e["tags"];packed=e["rows"]
    need(type(tags) is list and 1<=len(tags)<=37 and all(tag(x) for x in tags) and len(set(tags))==len(tags))
    need(type(packed) is list and len(packed)==5);used=set()
    def fields(data,columns):
        ks=columns.split();need(type(data) is list and len(data)==len(ks));out={}
        for k,x in zip(ks,data,strict=True):
            if k=="reads":
                need(type(x) is list and 1<=len(x)<=3);x=[fields(o,"name call path content start end") for o in x]
            elif k=="decision" and x is not None:x=fields(x,"question action at")
            elif type(x) is str and x.startswith("~"):
                need(re.fullmatch(r"~(?:0|[1-9][0-9]?)",x));i=int(x[1:]);need(i<len(tags));used.add(i);x=tags[i]
            else:need(x is None or type(x) in (str,int,bool));need(not tag(x))
            out[k]=x
        return out
    rows=[fields(x,"kind run call question computed terminalQuestion pendingRun terminalRun session result reason broker completed button start pending resultAt ttlMs elapsedUs decision flagPath dependentPath uiQuestion action keys visible change highlight enter finalFile reads") for x in packed];need(len(used)==len(tags))
    need(type(rows) is list and len(rows)==5)
    ids=set();last=0
    def distinct(x):need(tag(x) and x not in ids);ids.add(x)
    for k,row in zip(("changed","unchanged","stop","skip","timeout"),rows,strict=True):
        keys(row,"kind run call question computed terminalQuestion pendingRun terminalRun session result reason broker completed button start pending resultAt ttlMs elapsedUs reads decision flagPath dependentPath uiQuestion action keys visible change highlight enter finalFile")
        need(row["kind"]==k and row["completed"] is False and row["session"]==h("agent:main:folio-manual"))
        for field in ("run","call","question","flagPath","dependentPath"):distinct(row[field])
        need(row["question"]==row["computed"]==row["terminalQuestion"]==row["uiQuestion"] and row["run"]==row["pendingRun"]==row["terminalRun"])
        ready=k in ("changed","unchanged")
        reason={"stop":"declined","skip":"cancelled","timeout":"expired"}.get(k)
        button="Ready to recheck" if ready else "Stop this task" if k=="stop" else None
        need(row["result"]==("ready_to_verify" if ready else "action_unresolved") and row["reason"]==reason and row["button"]==button)
        need(row["broker"]==("answered" if ready or k=="stop" else "cancelled" if k=="skip" else "expired"))
        need(all(stamp(row[f]) for f in ("start","pending","visible","resultAt")) and row["start"]<=row["pending"]<=row["visible"]<=row["resultAt"])
        need(num(row["ttlMs"],30000 if k=="timeout" else 90000) and num(row["elapsedUs"],row["resultAt"]-row["start"]))
        if k=="timeout":
            need(row["elapsedUs"]>=30000000 and row["decision"] is None and row["highlight"] is None and row["enter"] is None and
                 row["action"]=="none" and num(row["keys"],0))
        else:
            d=row["decision"];keys(d,"question action at")
            need(row["action"]==d["action"]==("Skip" if k=="skip" else button) and d["question"]==row["question"] and
                 num(row["keys"],1 if ready else 2) and all(stamp(x) for x in (row["highlight"],row["enter"],d["at"])) and
                 row["visible"]<=row["highlight"]<=row["enter"]<=d["at"]<=row["resultAt"])
        if k=="changed":need(stamp(row["change"]) and row["visible"]<=row["change"]<=row["highlight"])
        else:need(row["change"] is None)
        need(row["finalFile"]==h("ready" if k=="changed" else "pending"))
        reads=row["reads"];need(type(reads) is list and len(reads)==(3 if k=="changed" else 2 if ready else 1))
        for j,obs in enumerate(reads):
            keys(obs,"name call path start content end");distinct(obs["call"])
            need(stamp(obs["start"]) and stamp(obs["end"]) and last<=obs["start"]<=obs["end"])
            last=obs["end"];dep=j==2
            need(obs["name"]==("dependent" if dep else "prerequisite") and obs["path"]==row["dependentPath" if dep else "flagPath"])
            need(obs["content"]==h("reference-"+k if dep else ("ready" if k=="changed" and j==1 else "pending")))
            if j==0:need(last<=row["start"])
            else:need(obs["start"]>=row["resultAt"])
        last=max(last,row["resultAt"])
    return {"format":"manual-action-1","tags":tags,"rows":packed}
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
        result["reportSha256"]=hashlib.sha256(report).hexdigest();stage="manual"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and not test["failureMessages"])
        need(num(rep["numPassedTests"],1) and all(num(rep[k],0) for k in ("numFailedTests","numFailedTestSuites","numPendingTests","numTodoTests")))
        e=read(out/"case.json",6000);bound(e);result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    try:
        d=read(out/"diagnostic.json",1024);bound(d)
        need(d["phase"] in ("startup","changed","unchanged","stop","skip","timeout") and d["stage"] in ("setup","pty","pending","visible","select","result","exit","complete") and
             d["childStage"] in ("unobserved","tui","initial-read","question","native-result","dependent-check","complete","other") and type(d["done"]) is int and 0<=d["done"]<=5)
        result["diagnostic"]={k:d[k] for k in ("phase","stage","childStage","done")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
