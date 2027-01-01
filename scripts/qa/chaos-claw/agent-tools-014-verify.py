"""Check synchronous foreground completion and absence of a handle."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-014"
PARENT="3633f0a02b087bb1d7a00a33a46d3fa29b9fd261"
PRODUCT="02c79da5b549d68d79c3ed17ce113cfb33c9748b"
TREE="97eaadf46f789b6e07ad612cbee7ea595ab92044"
SUITE="src/agents/bash-tools.exec.agent-tools-014.test.ts"
TITLE="runs a background request synchronously when process is unavailable"
PRIOR=dict(run="53114035854",attempt=1,head=PARENT,authorization="164474137331",trial="164474185922",totalJobs=50,skippedJobs=48,artifact="18390299357",zipBytes=1367,zipSha256="9f3990b2f7d075a8e58939c6ff3452746aff4e60d7a338f9a31349ffcb6e08a8",receiptSha256="196833c23423c6155831d75dfc97ac0507111e344233468cc4aa09248975f17b",outcome="pass")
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
def check_observation(o):
    from hashlib import sha256

    def fields(x, names):
        need(type(x) is dict and set(x) == set(names.split()))

    def number(x, expected):
        need(type(x) is int and x == expected)

    def digest(x):
        need(type(x) is str and len(x) == 64 and
             all(c in "0123456789abcdef" for c in x))

    def h(s):
        return sha256(s.encode("utf-8")).hexdigest()

    fields(o, "version cases")
    number(o["version"], 1)
    need(type(o["cases"]) is list and len(o["cases"]) == 2)
    warning = h("Warning: continuation options are unavailable; running synchronously.")
    for mode, c in zip(("fallback", "control"), o["cases"]):
        fields(c, "mode keys processAvailable continuationAvailable launches exits sequence "
                  "status code reason signal timedOut nativeStatus nativeCode nativeReason "
                  "nativeSignal gone registered before after sessionIdPresent followUpPresent "
                  "visibleOutputs visibleWarnings structuredWarnings expected aggregate stream "
                  "markerPair")
        need(c["mode"] == mode)
        need(c["keys"] == (["background", "command"] if mode == "fallback" else ["command"]))
        need(c["processAvailable"] is False and c["continuationAvailable"] is False)
        number(c["launches"], 1)
        number(c["exits"], 1)
        need(c["sequence"] == ["live-start", "native-exit", "caller-return"])
        need(c["status"] == c["nativeStatus"] == "completed")
        number(c["code"], 0)
        number(c["nativeCode"], 0)
        need(c["reason"] == c["nativeReason"] == "exit")
        need(c["signal"] is None and c["nativeSignal"] is None and c["timedOut"] is False)
        need(c["gone"] is True and c["registered"] is False)
        number(c["before"], 0)
        number(c["after"], 0)
        need(c["sessionIdPresent"] is False and c["followUpPresent"] is False)
        number(c["visibleOutputs"], 1)
        warnings = [warning] if mode == "fallback" else []
        need(c["visibleWarnings"] == warnings and c["structuredWarnings"] == warnings)
        for k in ("expected", "aggregate", "stream", "markerPair"):
            digest(c[k])
        need(c["expected"] == c["aggregate"] == c["stream"])
        prefix = "FOLIO_" + mode.upper()
        need(c["markerPair"] == h(prefix + "_START:<pid>\n" + prefix + "_COMPLETE"))
    need(o["cases"][0]["aggregate"] != o["cases"][1]["aggregate"])
    return o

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
        e=read(out/"observation.json",5500);keys(e,"validation product tree run attempt observation");bound(e);result["witness"]=check_observation(e["observation"]);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    try:
        d=read(out/"diagnostic.json",1024);bound(d)
        keys(d,"validation product tree run attempt stage")
        need(d["stage"] in ("setup","fallback","control","readback","complete"))
        result["diagnostic"]={"stage":d["stage"]}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
