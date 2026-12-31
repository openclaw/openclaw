"""Verify the one selected steered-yield test; publish only bounded hashes, states and intervals."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-004"
PARENT="18ff074435694c202a16d39b8b557b102c72b4a1"
PRODUCT="7e0abb30e02045424ff7743fe956a0bd7d0aa5cc"
TREE="ee589efcd10d7158f831a5952ffe2787b751ef18"
SUITE="src/gateway/server.agent-tools-004.product.test.ts"
TITLE="asks once before yielding an unanswered WebChat steer and delivers only the public waiting reply"
PRIOR={"run":"53001377439","head":PARENT,"attempt":1,"authorization":"164108197652","trial":"164108274696","totalJobs":30,
       "skippedJobs":28,"artifact":"18345211125","zipSha256":"df0ad6b347ce94c86990773bc9725ef686bd80b5b497383a7ef6c1ca40147113","outcome":"inconclusive"}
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
    def exact(x,fields):need(type(x) is dict and set(x)==set(fields.split()))
    def tagged(*xs):need(all(tag(x) for x in xs))
    k,sid,sender,recipient=e["scope"];root,steer=e["root"],e["steer"];pub,priv=e["publicHash"],e["privateHash"]
    spawn,first,second=e["calls"];child,childKey,owner,parent=e["child"]
    tagged(k,sid,sender,recipient,root,steer,pub,priv,spawn,first,second,child,childKey,e["steerText"])
    need(len(set([k,sid,sender,recipient,root,steer,pub,priv,spawn,first,second,child,childKey]))==13 and (k,root)==(owner,parent))
    need(e["rootAck"]==root and e["steerAck"]==steer)
    a=e["accepted"];exact(a,"source row target text operationSource operationRow session unanswered")
    need(a["source"]==a["operationSource"]==steer and tag(a["row"]) and a["row"]==a["operationRow"] and a["target"]==root and
        a["text"]==e["steerText"] and a["session"]==k and a["unanswered"] is True)
    nxt=e["next"];need(nxt=={"run":root,"call":first,"result":"acknowledgment_required"})
    barrier=e["barrier"];exact(barrier,"run child state wake hasActive early receipts")
    need(barrier["run"]==root and barrier["child"]==child and barrier["state"]=="running" and barrier["wake"] is True and
        barrier["hasActive"] is True and same([barrier["early"],barrier["receipts"]],[0,0]))
    begin1,begin2=e["starts"];one,two=e["tools"];tm=e["time"];names="subscribed spawn spawnReceipt childHeld steerSent accepted firstIssue armedChild afterGateStep noHandoff secondIssue release childResponse settled historyStart historyRead fence".split()
    need(set(tm)==set(names) and all(safe(tm[x]) for x in names))
    for obj,call,status,ack in [(one,first,"acknowledgment_required",None),(two,second,"yielded",pub)]:
        exact(obj,"id run status ack at");need(obj["id"]==call and obj["run"]==root and obj["status"]==status and obj["ack"]==ack and safe(obj["at"]))
    for record,call,keys,ack,note in [(begin1,first,[],None,None),(begin2,second,["acknowledgment","message"],pub,priv)]:
        exact(record,"id run at keys ack private")
        need(record["id"]==call and record["run"]==root and safe(record["at"]) and record["keys"]==keys and record["ack"]==ack and record["private"]==note)
    need(tm["firstIssue"]<begin1["at"]<one["at"] and tm["secondIssue"]<begin2["at"]<two["at"])
    need(tm["subscribed"]<tm["spawn"]<tm["spawnReceipt"]<tm["childHeld"]<tm["steerSent"]<tm["accepted"]<tm["firstIssue"] and
        tm["firstIssue"]<one["at"]<tm["noHandoff"] and tm["firstIssue"]<tm["afterGateStep"]<tm["noHandoff"] and
        tm["spawnReceipt"]<=tm["armedChild"]<=one["at"] and tm["noHandoff"]<tm["secondIssue"]<two["at"]<tm["release"] and
        tm["release"]<tm["childResponse"]<tm["settled"]<tm["historyStart"]<tm["historyRead"]<tm["fence"])
    live=e["recipient"];need(type(live) is list and 1<=len(live)<=5)
    for obs in live:
        exact(obs,"kind at source session recipient text")
        need(obs["kind"] in ("chat","session.message") and safe(obs["at"]) and tm["secondIssue"]<obs["at"]<tm["fence"] and
            obs["source"]==root and obs["session"]==k and obs["recipient"]==recipient and obs["text"]==pub)
    need(live[0]["at"]<tm["release"] and [r["at"] for r in live]==sorted(set(r["at"] for r in live)))
    settled=e["settlement"];exact(settled,"run child status final expected")
    need(settled["run"]==child and settled["child"]==childKey and settled["status"]=="ok" and tag(settled["final"]) and settled["final"]==settled["expected"])
    hp=e["historyPrivacy"]
    exact(hp,"recipient session sid marker limit offset total rows distinct rendered rootRows steerRows openingSeq exhausted unclipped privateMatches")
    need(hp["recipient"]==recipient and hp["session"]==k and hp["sid"]==sid and hp["marker"]==priv)
    need(all(type(hp[n]) is int for n in ("limit","offset","total","rows","distinct","rendered","rootRows","steerRows","openingSeq","privateMatches")) and
        hp["limit"]==200 and hp["offset"]==0 and hp["openingSeq"]==1 and 2<=hp["rendered"]<=hp["rows"]==hp["distinct"]<=hp["total"]<=hp["limit"] and
        hp["rootRows"]==hp["steerRows"]==1 and hp["privateMatches"]==0 and hp["exhausted"] is True and hp["unclipped"] is True)
    frames=e["frames"];exact(frames,"early earlyRootTerminal private chat messages agent closes")
    need(all(type(n) is int and 0<=n<=10000 for n in frames.values()) and frames["early"]==frames["earlyRootTerminal"]==frames["private"]==frames["closes"]==0 and
        frames["chat"]+frames["messages"]>=len(live))
    return {x:e[x] for x in ("scope","root","steer","rootAck","steerAck","steerText","child","calls","accepted","next","barrier","starts","tools",
        "publicHash","privateHash","recipient","settlement","historyPrivacy","frames","time")}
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
        e=obj(data/"case.json",6500);need(bound(e,env) and e["product"]==PRODUCT and e["tree"]==TREE and e["attempt"]=="1")
        result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=stage
    try:
        d=obj(data/"diagnostic.json",512)
        if (bound(d,env) and d.get("stage") in ("setup","opening","steer","first-yield","second-yield","release","fence","complete") and
            type(d.get("broken")) is bool and type(d.get("native")) is int and 0<=d["native"]<=3 and
            type(d.get("live")) is int and 0<=d["live"]<=5):
            result["diagnostic"]={k:d[k] for k in ("stage","broken","native","live")}
    except (ValueError,KeyError,OSError,TypeError,RecursionError):pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    b=encode()
    if len(b)>8192 and "diagnostic" in result:del result["diagnostic"];b=encode()
    need(len(b)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as out:out.write(b)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
