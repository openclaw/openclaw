"""Verify independent outbound accounts against live attempt counters, stock settlement and recipient-issued IDs."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="outbound-delivery-004"
PARENT="b088a13cafea9f40ee46bff247b9977846355627"
PRODUCT="8e76ddd374e1318416d2979f84f077a5fe14ab47"
TREE="51622de7c34d5bbaaba109781d6ce5df7314d045"
SUITE="src/infra/outbound/delivery-queue.outbound-delivery-004.test.ts"
TITLE="settles the independent account once while the first recovery acknowledgment is held"
PRIOR=dict(run="53075137999",attempt=1,head=PARENT,authorization="164351592847",trial="164351630839",totalJobs=56,skippedJobs=54,
           artifact="18376045555",zipBytes=1701,zipSha256="b9742327ba57aa63322aa7abb4b698a54567e5acee81bd416523a6a3fd96f52d",
           receiptSha256="3901d3585d996ed06a15ce73d26583f4c1348e902cacd04b327044064cefc4c2",outcome="pass")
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
    keys(e,"validation product tree run attempt fresh reserved mid afterScoped midBirch midAmber final inboxes calls commits audit scans clock")
    lanes=["amber","birch"];ch="folio-mail"
    def by(k,fields):
        rows=e[k];need(type(rows) is list and len(rows)==2)
        for x in rows:keys(x,fields)
        need(sorted(x["account"] for x in rows)==lanes)
        return {x["account"]:x for x in rows}
    fields="key channel account target body attempts failures error"
    fresh=by("fresh",fields);reserved=by("reserved",fields)
    inbox=by("inboxes","account target body platform")
    call=by("calls","account target body")
    commit=by("commits","account target body platform part")
    audit=by("audit","account key target platform status outcome count")
    for a in lanes:
        f,p,d,c,t,u=(m[a] for m in (fresh,reserved,inbox,call,commit,audit))
        expectedBody=hashlib.sha256(("The "+a+" note.").encode()).hexdigest()
        need(f["channel"]==ch and tag(f["key"]) and f["key"]==u["key"] and num(f["attempts"],0) and num(f["failures"],0) and f["error"] is False)
        need(num(p["attempts"],1) and num(p["failures"],0) and p["error"] is False and p=={**f,"attempts":1})
        need(f["body"]==c["body"]==d["body"]==t["body"]==expectedBody)
        need(f["target"]==c["target"]==d["target"]==t["target"]==u["target"]=="room-"+a)
        need(tag(d["platform"]) and d["platform"]==t["platform"]==t["part"]==u["platform"])
        need(u["status"]=="succeeded" and u["outcome"]=="sent" and num(u["count"],1))
    need(len({fresh[a]["key"] for a in lanes}|{inbox[a]["platform"] for a in lanes})==4)
    need(e["mid"]==e["afterScoped"]==[reserved["amber"]] and e["midBirch"]==inbox["birch"] and e["midAmber"]==[inbox["amber"]] and e["final"]==[])
    for row in (e["mid"][0],e["afterScoped"][0]):need(num(row["attempts"],1) and num(row["failures"],0) and row["error"] is False)
    s=e["scans"];keys(s,"all reconnect");need(s["reconnect"]==["amber:skip"] and type(s["all"]) is list and 2<=len(s["all"])<=10 and set(s["all"])=={"amber:match","birch:match"})
    orders=["bothFresh scan amberCall amberReserved amberAccepted birchCommit birchTerminal onlyAmber joinedBirch scoped scopedDone release amberAck amberCommit amberTerminal drained checked",
            "scan birchCall birchReserved birchAccepted birchAck birchCommit"]
    stamps=e["clock"];need(type(stamps) is dict and set(stamps)==set(" ".join(orders).split()) and all(type(n) is int for n in stamps.values()))
    need(sorted(stamps.values())==list(range(1,len(stamps)+1)))
    for order in orders:
        values=[stamps[k] for k in order.split()];need(values==sorted(set(values)))
    return {k:e[k] for k in ("fresh","reserved","mid","afterScoped","midBirch","midAmber","calls","commits","audit","inboxes","final","scans","clock")}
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
        keys(d,"validation product tree run attempt stage released broken sends terminals")
        need(d["stage"] in ("setup","admission","overlap","reconnect","release","complete") and type(d["broken"]) is bool and type(d["released"]) is bool)
        need(all(type(d[k]) is int and 0<=d[k]<=3 for k in ("sends","terminals")))
        result["diagnostic"]={k:d[k] for k in ("stage","released","broken","sends","terminals")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
