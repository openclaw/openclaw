"""Validate one stock reader selection across three local discovery states."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="skill-snapshot-002"
PARENT="fc4415ba5c02e88df6f8399051cabdd6feb32aea"
PRODUCT="077811f8e202396cec284b79c31e7197cd58c017"
TREE="ba4f46669950c6df5dcf5374976c206ea13dc58f"
SUITE="src/skills/runtime/session-snapshot-content.skill-snapshot-002.test.ts"
TITLE="reads the selected skill bytes across a shadow edit and a precedence fallback"
PRIOR=dict(run="53047376026",attempt=1,head=PARENT,authorization="164261180333",trial="164261242652",totalJobs=38,skippedJobs=36,
           artifact="18363253480",zipSha256="79e1df5f9f6bc5dc7ccc560f2b2d50d2ec4917a90f308963957b3dc1e52a498d",
           receiptSha256="4736fe5b92b2b6ac99c68271ca3b0035198d1358ed07e55385038c99a9a46e77",outcome="pass")
KNOWN={"winner":{"bytes":99,"sha256":"6e1bae983db87d3b55935dd5610999803665fc798a3cabc1dab3eaab294e2a7e"},"shadow":{"bytes":98,"sha256":"2087b1a80bcbb86938077deff001c4afbe21ade0947129c4685280f4e2ebaefb"},"edited":{"bytes":117,"sha256":"b43a6e52dede523864e1b2ce254ee63fd63bab01f364e307c0453ccfc9e9a00d"},"control":{"bytes":98,"sha256":"8ec928788e977e0b5cd20ce819054c4a003b1a7d23c75aeb691839078fa34413"}}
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
def checkstamp(value,k):
    keys(value,"bytes sha256");need(num(value["bytes"],KNOWN[k]["bytes"]) and value["sha256"]==KNOWN[k]["sha256"])
def grade(e):
    keys(e,"validation product tree run attempt states")
    states=e["states"];need(type(states) is list and len(states)==3)
    for i,(name,st) in enumerate(zip(("baseline","shadow-edit","winner-parked"),states,strict=True)):
        keys(st,"phase prior refreshes publications files selected control")
        need(st["phase"]==name and st["prior"] is (i>0) and num(st["refreshes"],i) and num(st["publications"],i))
        f=st["files"];keys(f,"winner shadow control parked")
        if i==2:need(f["winner"] is None);checkstamp(f["parked"],"winner")
        else:checkstamp(f["winner"],"winner");need(f["parked"] is None)
        checkstamp(f["shadow"],"edited" if i else "shadow");checkstamp(f["control"],"control")
        for rec,k,source in [(st["selected"],"edited" if i==2 else "winner","execution-target" if i==2 else "agent-target"),
                             (st["control"],"control","agent-control")]:
            keys(rec,"snapshot catalog location disk tool exact finalLf")
            need(rec["snapshot"]==rec["catalog"]==rec["location"]==source and rec["exact"] is True and rec["finalLf"] is True)
            checkstamp(rec["disk"],k);checkstamp(rec["tool"],k)
    return {"states":states}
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
        result["reportSha256"]=hashlib.sha256(report).hexdigest();stage="discovery"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and not test["failureMessages"])
        need(num(rep["numPassedTests"],1) and all(num(rep[k],0) for k in ("numFailedTests","numFailedTestSuites","numPendingTests","numTodoTests")))
        e=read(out/"case.json",6000);bound(e);result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    try:
        d=read(out/"diagnostic.json",1024);bound(d)
        need(d["stage"] in ("setup","mutation","source-files","refresh","snapshot","catalog","selected","reader","bytes","witness","complete") and
             d["phase"] in ("baseline","shadow-edit","winner-parked") and all(type(d[k]) is int and 0<=d[k]<=3 for k in ("done","refreshes","publications")))
        result["diagnostic"]={k:d[k] for k in ("stage","phase","done","refreshes","publications")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
