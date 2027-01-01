"""Verify HTTP readiness, account status and service of a core request across one ordinary reconnect."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="gateway-health-001"
PARENT="50bce3a020b67818a959d10a972ca162789e92fc"
PRODUCT="6f0eceeb7941aefdf97f8573b33ad187296e5d08"
TREE="73b5fcc6f2356eb305fcb7734802f36687be9d5c"
SUITE="src/gateway/server.gateway-health-001.product.test.ts"
TITLE="serves core requests during a previously connected account reconnect and clears degraded readiness on recovery"
PRIOR=dict(run="53073337017",attempt=1,head=PARENT,authorization="164345728830",trial="164345775786",totalJobs=54,skippedJobs=52,
           artifact="18373224929",zipBytes=1371,zipSha256="50d9b8f47ce896b3f251741261fdbfdfbb16a681bdfc5b0a8d20ab22fb35407c",
           receiptSha256="3c9bb9396f18e7a1b28df31efaf68895c5eeb23fcd6de83f69dee74f65e1c07e",outcome="pass")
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
    keys(e,"validation product tree run attempt order channel account starts upgrades clientCode peerCode disconnectAt peers requests received initial base during degraded still recovered healthy core")
    channel,account="folio-link","amber"
    need(e["channel"]==channel and e["account"]==account and num(e["starts"],1) and num(e["upgrades"],2))
    need(num(e["clientCode"],1000) and num(e["peerCode"],1000))
    for pair in (e["peers"],e["requests"],e["received"]):
        need(type(pair) is list and len(pair)==2 and all(tag(x) for x in pair) and pair[0]!=pair[1])
    need(e["requests"]==e["received"] and len(set(e["peers"]+e["requests"]))==4)
    d=e["disconnectAt"]
    valid=lambda x:type(x) is int and 0<x<2**53
    need(valid(d));reqs=[]
    for k in ("initial","during","still","recovered"):
        row=e[k];keys(row,"account request connected running lifecycle health start connectedAt disconnectedAt")
        up=k in ("initial","recovered")
        need(row["account"]==account and row["connected"] is up and row["running"] is True and tag(row["request"]))
        reqs.append(row["request"])
        need(row["lifecycle"]==("ready" if up else "recovering") and
             (row["health"] in (None,"healthy") if up else row["health"]=="reconnect-grace"))
        need((row["disconnectedAt"] is None) if up else (valid(row["disconnectedAt"]) and row["disconnectedAt"]==d))
        need(valid(row["start"]) and valid(row["connectedAt"]) and row["start"]==e["initial"]["start"]<=row["connectedAt"])
    need(e["initial"]["connectedAt"]==e["during"]["connectedAt"]==e["still"]["connectedAt"]<=d<e["recovered"]["connectedAt"])
    for k in ("base","degraded","healthy"):
        probe=e[k];keys(probe,"status ready coreReady failing degraded cache waitUs epoch begin end uptime")
        need(num(probe["status"],200) and probe["ready"] is True and probe["coreReady"] is True and probe["failing"]==[])
        need(probe["degraded"]==([channel] if k=="degraded" else []) and probe["cache"]=="no-store")
        need(all(valid(probe[x]) for x in ("waitUs","epoch","begin","end","uptime")) and probe["waitUs"]>=1000000 and probe["epoch"]+1000<=probe["begin"]<=probe["end"])
    a,b,c=(e[k] for k in ("base","degraded","healthy"))
    need(e["initial"]["connectedAt"]<=a["epoch"] and a["end"]<=d<=b["epoch"] and b["end"]-d<120000)
    need(b["end"]<=e["recovered"]["connectedAt"]<=c["epoch"] and a["uptime"]<b["uptime"]<c["uptime"])
    core=e["core"];keys(core,"method request key returnedKey session returnedSession rows");reqs.append(core["request"])
    need(all(tag(v) for v in reqs) and len(set(reqs))==5 and core["method"]=="chat.history" and num(core["rows"],0))
    need(tag(core["key"]) and tag(core["session"]) and core["key"]==core["returnedKey"] and core["session"]==core["returnedSession"])
    seq="connected baseline rotate disconnected upgradeHeld graceStatus graceHttp coreBegin coreEnd stillGrace release reconnected final".split()
    order=e["order"];keys(order," ".join(seq));need(all(num(order[k],i) for i,k in enumerate(seq,1)))
    return {k:e[k] for k in ("channel","account","starts","upgrades","peers","requests","received","clientCode","peerCode","disconnectAt","initial","base","during","degraded","core","still","recovered","healthy","order")}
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
        keys(d,"validation product tree run attempt stage starts upgrades broken")
        need(d["stage"] in ("startup","channel-start","baseline","reconnect","traffic","recovery","complete") and type(d["broken"]) is bool)
        need(all(type(d[k]) is int and 0<=d[k]<=3 for k in ("starts","upgrades")))
        result["diagnostic"]={k:d[k] for k in ("stage","starts","upgrades","broken")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
