"""Check archive rejection, current SQLite readback, and active bundled registration."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="plugin-lifecycle-001"
PARENT="2a811acae5461c378cded8f7024487ba50d3fae5"
PRODUCT="571f9ba8d3ca6104a87d249dc0f7b62c36627614"
TREE="9c8edcd4fce0e54ab841fd8077c4462b7e9f2825"
SUITE="src/plugins/install.plugin-lifecycle-001.test.ts"
TITLE="rejects an incompatible local plugin archive without changing installed records or the active registry"
PRIOR=dict(run="53053590787",attempt=1,head=PARENT,authorization="164281546819",authorizationStep=2,authorizationOutcome="failure",
           trial="164281607875",trialOutcome="skipped",totalJobs=42,skippedJobs=41,artifacts=0,outcome="authorization-stop")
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
def tag(x):return type(x) is str and re.fullmatch(r"[a-f0-9]{64}",x) is not None
def grade(e):
    keys(e,"validation product tree run attempt archive rejection before after fence")
    a=e["archive"];keys(a,"id sha256 bytes files readable validManifest dependencies host min apiRange hostAllowed apiAllowed")
    need(a["id"]=="folio-test-dial" and tag(a["sha256"]) and type(a["bytes"]) is int and 0<a["bytes"]<=8192 and num(a["files"],3) and num(a["dependencies"],0))
    need(a["host"]=="2026.12.25" and a["min"]==">=2026.1.0" and a["apiRange"]==">=9999.1.0" and a["readable"] is True and a["validManifest"] is True and a["hostAllowed"] is True and a["apiAllowed"] is False)
    r=e["rejection"];keys(r,"attempts source managed stock sameArchive")
    need(num(r["attempts"],1) and r["source"]=="local-archive" and r["managed"]==r["stock"]=="incompatible_plugin_api" and r["sameArchive"] is True)
    for s in (e["before"],e["after"]):
        keys(s,"database records recordCount valid indexCandidate destination destinationExists configEntry registered control origin status enabled imported tool toolOwner toolCount source")
        need(all(tag(s[k]) for k in ("database","records","destination","source")) and len({s["database"],s["destination"],s["source"]})==3)
        need(type(s["recordCount"]) is int and 0<=s["recordCount"]<=1000 and s["valid"] is True)
        need(all(s[k] is False for k in ("indexCandidate","destinationExists","configEntry","registered")))
        need(s["control"]==s["toolOwner"]=="talk-voice" and s["origin"]=="bundled" and s["status"]=="loaded" and s["enabled"] is True and s["imported"] is True)
        need(s["tool"]=="talk_voice" and num(s["toolCount"],1))
    need(e["before"]==e["after"]);f=e["fence"];keys(f,"indexReads registryReads sameRecords sameDatabase")
    need(num(f["indexReads"],2) and num(f["registryReads"],2) and f["sameRecords"] is True and f["sameDatabase"] is True)
    return {k:e[k] for k in ("archive","rejection","before","after","fence")}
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
        result["reportSha256"]=hashlib.sha256(report).hexdigest();stage="install"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and not test["failureMessages"])
        need(num(rep["numPassedTests"],1) and all(num(rep[k],0) for k in ("numFailedTests","numFailedTestSuites","numPendingTests","numTodoTests")))
        e=read(out/"case.json",6000);bound(e);result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    try:
        d=read(out/"diagnostic.json",1024);bound(d)
        need(d["stage"] in ("home","archive","index-init","activate","before","install","installer-result","after","complete") and
             d["outcome"] in ("unobserved","accepted","other","consent-or-policy","incompatible_plugin_api") and
             all(type(d[k]) is int and 0<=d[k]<=n for k,n in (("attempts",1),("indexReads",2),("registryReads",2))))
        result["diagnostic"]={k:d[k] for k in ("stage","outcome","attempts","indexReads","registryReads")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
