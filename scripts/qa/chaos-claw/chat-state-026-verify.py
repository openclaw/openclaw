"""Verify the selected TUI history and visible session after Home resolves."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="chat-state-026"
PARENT="100cf524bb4d7e1def7892b2573a65a63cad9dfc"
PRODUCT="21686a58476d54c2f595f7442c0d279f7601e399"
TREE="146f99176ee0516284a709dbe1634b677a61d0ea"
SUITE="src/tui/tui.chat-state-026.test.ts"
TITLE="keeps keyboard-selected Notes when the legacy Home history settles"
PRIOR=dict(run="53109136331",attempt=1,head=PARENT,authorization="164458928598",authorizationStep=2,authorizationOutcome="failure",trial="164458972719",trialOutcome="skipped",totalJobs=52,skippedJobs=51,artifacts=0,outcome="authorization-stop")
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
    def fields(x, names):
        need(type(x) is dict and set(x) == set(names.split()))

    def integer(x, lo, hi):
        need(type(x) is int and lo <= x <= hi)

    def check_screen(s, key, ready):
        fields(s, "frame header footer ready notes home selected physical")
        integer(s["frame"], 1, 8192)
        need(all(s[n] == key for n in ("header", "footer", "selected", "physical")))
        need(s["ready"] is ready)
        for marker in ("notes", "home"):
            integer(s[marker], 0, 1)
            need(s[marker] == int(marker == key))

    fields(o, "version cases")
    integer(o["version"], 1, 1)
    need(type(o["cases"]) is list and len(o["cases"]) == 3)

    modes = ("switch", "control", "existing")
    traces = (
        "ask-literal return-literal ask-home keyboard ask-notes return-notes "
        "pre-frame release return-home reader-settled post-frame",
        "ask-literal return-literal ask-home release return-home reader-settled post-frame",
        "ask-literal return-literal reader-settled post-frame",
    )
    # Backend returns are in completion order, not request order: Notes must
    # return while Home is still held. The literal control must not request Home.
    returned = (("literal", "notes", "home"), ("literal", "home"), ("literal",))

    for i, c in enumerate(o["cases"]):
        fields(c, "mode trace reads pre settled post sends unexpected")
        mode = modes[i]
        need(c["mode"] == mode and c["trace"] == traces[i].split())
        integer(c["sends"], 0, 0)
        integer(c["unexpected"], 0, 0)
        need(type(c["reads"]) is list and len(c["reads"]) == len(returned[i]))
        for r, key in zip(c["reads"], returned[i]):
            fields(r, "key agent count top nested")
            need(r["key"] == key)
            need(r["agent"] == ("research" if key == "home" else "implicit"))
            integer(r["count"], int(key != "literal"), int(key != "literal"))
            identity = None if key == "literal" and mode != "existing" else key
            need(r["top"] == identity and r["nested"] == identity)

        fields(c["settled"], "disposition frame")
        need(c["settled"]["disposition"] == ("superseded", "home", "literal")[i])
        settled_frame = c["settled"]["frame"]
        integer(settled_frame, 0, 8192)
        if mode == "switch":
            check_screen(c["pre"], "notes", False)
            need(c["pre"]["frame"] <= settled_frame)
        else:
            need(c["pre"] is None)

        check_screen(c["post"], ("notes", "home", "literal")[i], True)
        if mode != "existing":
            need(c["post"]["frame"] > settled_frame)
        else:
            need(c["post"]["frame"] >= settled_frame)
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
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
