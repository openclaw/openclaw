"""Verify accepted and unattempted broadcast targets against independent local recipient logs."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="broadcast-fanout-001"
PARENT="7db8f5a9499b00446126a8908d614f245bc2f012"
PRODUCT="4392ef206b1ce2be0e052f99f6ac336201760318"
TREE="d9582e68942b7807be62f20d8eae80df09046daa"
SUITE="src/infra/outbound/message-action-runner.broadcast-fanout-001.test.ts"
TITLE="retains the accepted recipient receipt and leaves untouched broadcast targets unattempted after caller abort"
PRIOR=dict(run="53071459668",attempt=1,head=PARENT,authorization="164339711366",trial="164339759438",totalJobs=52,skippedJobs=50,
           artifact="18374710117",zipBytes=1708,zipSha256="29b3fed371283a136e3b2b7bcfc3dfae8ea152f4f5fc45494f070e3129492834",
           receiptSha256="0908019765804595bc3d77d3eec999b34c6a7419c79ba570c5b2314eea0b5077",assessment="successful-pair-only")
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
    keys(e,"validation product tree run attempt partial complete beforeAbort final calls skippedCalls ack order drained")
    targets=["amber","birch","coral"]
    body=[hashlib.sha256(x).hexdigest() for x in (b"The amber card is ready.",b"The control card is ready.")]
    before,receipts,calls=e["beforeAbort"],e["final"],e["calls"]
    need(type(receipts) is list and type(calls) is list and len(receipts)==len(calls)==4 and before==receipts[:1] and e["drained"] is True)
    counts=e["skippedCalls"];need(type(counts) is list and len(counts)==3 and all(num(x,n) for x,n in zip(counts,(1,0,0),strict=True)))
    ids=set();stamp=[]
    for i,(r,c,dst) in enumerate(zip(receipts,calls,["amber",*targets],strict=True)):
        keys(r,"target body receipt at");keys(c,"target body at")
        need(r["target"]==c["target"]==dst and r["body"]==c["body"]==body[int(i>0)] and tag(r["receipt"]) and r["receipt"] not in ids)
        ids.add(r["receipt"]);stamp.append([c["at"],r["at"]])
    need(tag(e["ack"]) and e["ack"]==before[0]["receipt"])
    o=e["order"];keys(o,"readAt abortedAt ackAt returnAt controlAt controlReturn checkedAt")
    ordered=[*stamp[0],o["readAt"],o["abortedAt"],o["ackAt"],o["returnAt"],o["controlAt"],*stamp[1],*stamp[2],*stamp[3],o["controlReturn"],o["checkedAt"]]
    need(all(type(t) is int and 0<t<=2**53-1 for t in ordered) and ordered==sorted(set(ordered)))
    for k,part,observed in (("partial",True,before),("complete",False,receipts[1:])):
        x=e[k];keys(x,"rows status partial primary");need(x["status"]=="settled" and x["partial"] is part and x["primary"]==observed[0]["receipt"])
        rows=x["rows"];need(type(rows) is list and len(rows)==3)
        for i,(row,dst) in enumerate(zip(rows,targets,strict=True)):
            if i<len(observed):
                keys(row,"target ok to payloadId receipt part")
                a=observed[i];need(row["ok"] is True and row["target"]==row["to"]==dst==a["target"] and row["payloadId"]==row["receipt"]==row["part"]==a["receipt"])
            else:
                keys(row,"target ok attempted receipt")
                need(row["target"]==dst and row["ok"] is False and row["attempted"] is False and row["receipt"] is None)
                need(not any(z["body"]==body[0] and z["target"]==dst for z in calls+receipts))
    return {k:e[k] for k in ("beforeAbort","ack","calls","partial","skippedCalls","complete","final","order","drained")}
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
        keys(d,"validation product tree run attempt stage aborted broken calls accepts")
        need(d["stage"] in ("setup","first-accept","cancel","control","drain","complete"))
        need(all(type(d[k]) is bool for k in ("aborted","broken")) and all(type(d[k]) is int and 0<=d[k]<=8 for k in ("calls","accepts")))
        result["diagnostic"]={k:d[k] for k in ("stage","aborted","broken","calls","accepts")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
