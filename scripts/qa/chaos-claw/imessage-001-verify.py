"""Verify outgoing SQLite receipt selection and successful no-ID polling without a native send."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="imessage-001"
PARENT="9fd8b198f99c2a2bb5f7027db98fd0cbb4288693"
PRODUCT="dcdafb8d5c255e21292dd44c3ba23fda4cf7f920"
TREE="a1c99ab7cca8df46275386dad10744d900d88274"
SUITE="extensions/imessage/src/send.imessage-001.test.ts"
TITLE="reads the inclusive outgoing chat cutoff and recovers a sent approval GUID through one polling reader"
EARLIER=dict(run="53083047259",attempt=1,head="6f018268ce634a919fd722beea2326305a5fa602",authorization="164377040768",trial="164378393755",totalJobs=59,skippedJobs=57,
           artifact="18378817287",zipBytes=1224,zipSha256="987f7b504b97bb2cc79e3ffd29045602f63eed079333a2fdc68b3b65f570736d",
           receiptSha256="af72d40b6266866e3466afeee6ac362733fc2291bcb403e93b2eead0cbbb4a7b",outcome="inconclusive")
PRIOR=[dict(run="53086431586",attempt=1,head=PARENT,authorization="164387787603",trial="164387826438",totalJobs=58,skippedJobs=56,
            artifact="18379424260",zipBytes=772,zipSha256="2c023c8c7bf06c2c44be71b4327bf91780b070e573a23dd8d115b3fc5725614c",
            receiptSha256="c19cf2bd7db700c0fdef841317d47d16bb889a864d4ddbbea17bd7550b14b8f9",outcome="inconclusive"),EARLIER]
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
    keys(e,"validation product tree run attempt boundary poll order")
    b,p,o=e["boundary"],e["poll"],e["order"]
    keys(b,"sentAfterMs cutoff text before after queries")
    need(num(b["sentAfterMs"],978307206005));cut=max(0,(b["sentAfterMs"]-978307200000-5000)*1000000)
    need(b["cutoff"]==str(cut) and b["text"]==hashlib.sha256(b"The folio card is ready.").hexdigest())
    rows=b["after"];need(type(rows) is list and len(rows)==4 and b["before"]==rows[:3])
    def checkrow(r,i,chat,out,date,text):
        keys(r,"id chat out date text guid")
        need(num(r["id"],i) and num(r["chat"],chat) and num(r["out"],out) and r["date"]==str(date) and r["text"]==text and tag(r["guid"]))
    for i,(chat,out,delta) in enumerate(((42,1,-1),(42,0,2),(43,1,3),(42,1,0)),1):
        checkrow(rows[i-1],i,chat,out,cut+delta,b["text"])
    need(len({r["guid"] for r in rows})==4 and b["queries"]==[rows[0]["guid"],None,rows[0]["guid"],rows[3]["guid"]])
    keys(p,"target opens reads closes readers rpcs starts response rpcText formatted sentText sendBefore sentAfter rpcAt noFile noReply committed miss hit guid messageId platformMessageIds closeOk")
    for k,n in (("target",42),("opens",1),("reads",2),("closes",1),("rpcs",1),("starts",0)):need(num(p[k],n))
    need(type(p["readers"]) is list and len(p["readers"])==3 and all(num(v,1) for v in p["readers"]))
    need(p["response"]=="sent" and p["noFile"] is True and p["noReply"] is True and p["miss"] is None and p["closeOk"] is True)
    need(tag(p["rpcText"]) and p["rpcText"]==p["formatted"]==p["sentText"] and p["rpcText"]!=hashlib.sha256(b"Review the folio card.").hexdigest())
    need(all(type(p[k]) is int and 0<p[k]<2**53 for k in ("sendBefore","sentAfter","rpcAt")) and p["sendBefore"]<=p["sentAfter"]<=p["rpcAt"])
    # The stock calculation uses JavaScript Number arithmetic, not arbitrary precision, for this contemporary date.
    pollcut=max(0,int(float(p["sentAfter"]-978307200000-5000)*1000000))
    checkrow(p["committed"],1,p["target"],1,pollcut,p["rpcText"])
    need(p["guid"]==p["hit"]==p["committed"]["guid"] and p["messageId"]=="ok" and p["platformMessageIds"]==[])
    seq="control1 cutoffMiss control2 cutoffCommit cutoffHit cutoffClosed rpc reader query1 realMiss pollCommit query2 realHit closing closed published".split()
    keys(o," ".join(seq));need(all(num(o[k],i) for i,k in enumerate(seq,1)))
    return {k:e[k] for k in ("boundary","poll","order")}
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
        keys(d,"validation product tree run attempt stage firstUnmet broken opens reads closes rpcs starts")
        need(d["stage"] in ("setup","cutoff","poll-miss","poll-hit","receipt","complete") and type(d["broken"]) is bool)
        need(all(type(d[k]) is int and 0<=d[k]<=n for k,n in (("opens",3),("reads",4),("closes",3),("rpcs",3),("starts",2))))
        need(d["firstUnmet"] in ('none', 'main-thread', 'seed-databases', 'seed-commit', 'seed-readback', 'open', 'control-before', 'query-miss', 'control-after', 'commit', 'query-hit', 'close', 'readback'))
        result["diagnostic"]={k:d[k] for k in ("stage","firstUnmet","broken","opens","reads","closes","rpcs","starts")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
