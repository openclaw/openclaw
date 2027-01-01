"""Verify serialized Teams personal-image activity and receiver-issued ID joins without contacting Teams."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="teams-001"
PARENT="21adb2e757bd65e473b93142d2d648c6c4e11f94"
PRODUCT="981de05177721e7f78804b1f0a0f6d19b0bd19a5"
TREE="ce1c9079d16fb0840ed1922a3b9da6d98dbe8634"
SUITE="extensions/msteams/src/messenger.teams-001.test.ts"
TITLE="joins personal caption and local image posts to their SDK receiver IDs"
PRIOR=dict(run="53088037217",attempt=1,head=PARENT,authorization="164392902454",trial="164392950998",totalJobs=58,skippedJobs=56,
           artifact="18380524557",zipBytes=1657,zipSha256="c31eae9a229a09df8dfa2caaf62ea385398b91382d6ceb2b8e98688794eec98b",
           receiptSha256="57ff390622ff0283915810a5f87b4ed89e3eff8596942ba84f886b8ac29995c5",outcome="pass")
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
    keys(e,"validation product tree run attempt file frames dispatch checks retries traffic issued callbacks returned returnedAt")
    def digest(s):return hashlib.sha256(s.encode("utf8")).hexdigest()
    expectedGif=bytes.fromhex("47494638396101000100800000000000ffffff2c00000000010001000002024401003b")
    expectedHash=hashlib.sha256(expectedGif).hexdigest()
    f=e["file"];keys(f,"name length digest loads")
    need(f["name"]=="folio.gif" and num(f["length"],len(expectedGif)) and f["digest"]==expectedHash and num(f["loads"],1))
    need(type(e["checks"]) is int and 2<=e["checks"]<=1024 and num(e["retries"],0))
    traffic=e["traffic"];keys(traffic,"prepare card site upload drive guarded");need(all(num(v,0) for v in traffic.values()))
    for k in ("frames","dispatch","issued","callbacks","returned"):need(type(e[k]) is list and len(e[k])==2)
    cid="a:folio-inbox";url=digest("https://smba.trafficmanager.net/amer/v3/conversations/"+cid+"/activities")
    for i,x in enumerate(e["frames"]):
        keys(x,"method url type channel chat kind from to text attachments image serial receivedAt")
        need(x["method"]=="POST" and x["url"]==url and x["kind"]=="personal" and x["type"]=="message" and x["channel"]=="msteams")
        need(x["chat"]==digest(cid) and x["from"]==digest("28:folio-agent") and x["to"]==digest("29:folio-reader") and tag(x["serial"]))
        need(x["text"]==digest("The folio tile is ready." if i==0 else "") and num(x["attachments"],i))
        if i==0:need(x["image"] is None)
        else:
            im=x["image"];keys(im,"name mime bytes digest");need(im["mime"]=="image/gif" and im["name"]==f["name"] and num(im["bytes"],f["length"]) and im["digest"]==expectedHash==f["digest"])
        issued=e["issued"][i];cb=e["callbacks"][i];keys(issued,"id at");keys(cb,"id index at")
        need(tag(issued["id"]) and issued["id"]==cb["id"]==e["returned"][i] and num(cb["index"],i))
        need(all(num(x,y) for x,y in zip([e["dispatch"][i],x["receivedAt"],issued["at"],cb["at"]],range(1+4*i,5+4*i),strict=True)))
    need(num(e["returnedAt"],9) and len(set(e["returned"]))==2 and e["frames"][0]["serial"]!=e["frames"][1]["serial"])
    return {k:e[k] for k in ("file","frames","dispatch","issued","callbacks","returned","returnedAt","checks","retries","traffic")}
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
        keys(d,"validation product tree run attempt stage posts issued callbacks dispatch")
        need(d["stage"] in ("file","sdk","render","send","wire","joins","complete"))
        need(all(type(d[k]) is int and 0<=d[k]<=3 for k in ("posts","issued","callbacks","dispatch")))
        result["diagnostic"]={k:d[k] for k in ("stage","posts","issued","callbacks","dispatch")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
