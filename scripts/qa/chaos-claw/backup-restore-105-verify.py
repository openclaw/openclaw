"""Verify command-level refusal and unchanged empty destination."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="backup-restore-105"
PARENT="a3f25acbb684cf65e204c9419b67a6f55e6b7490"
PRODUCT="0c5b79ecece149ea162ff80d4b38a95709bcd3c3"
TREE="dd0bb343f1ffb73f5d37e8954a0bd30e39b7c3d1"
SUITE="src/commands/backup-restore.backup-restore-105.test.ts"
TITLE="rejects an invalid backup manifest without changing the existing empty target"
PRIOR=dict(run="53119288878",attempt=1,head=PARENT,authorization="164490666487",trial="164490714304",totalJobs=47,skippedJobs=45,artifact="18393796093",zipBytes=1524,zipSha256="62b6f6be1d650412db7a592beb6c4e0160fe952e071e47b315b9443313637386",receiptSha256="37a11fdf8c91dd19275cb161f4e06fc6aa052fb5122c5a761638957a01182b88",outcome="pass")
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
    import hashlib
    import json

    def fields(value, names):
        need(type(value) is dict and set(value) == set(names.split()))

    def number(value, expected):
        need(type(value) is int and value == expected)

    def matches_bytes(value, expected):
        fields(value, "length sha256")
        number(value["length"], len(expected))
        need(type(value["sha256"]) is str)
        need(value["sha256"] == hashlib.sha256(expected).hexdigest())

    root = "2026-08-12T00-00-00.000Z-openclaw-backup"
    manifest = {
        "schemaVersion": 1,
        "createdAt": "2026-08-12T00:00:00.000Z",
        "archiveRoot": root,
        "runtimeVersion": "test",
        "platform": "linux",
        "nodeVersion": "v24.0.0",
        "assets": [{
            "kind": "config",
            "sourcePath": "/tmp/openclaw.json",
            "archivePath": root + "/payload/posix/tmp/openclaw.json",
        }],
    }
    valid = (json.dumps(manifest, separators=(",", ":")) + "\n").encode("utf-8")

    fields(o, "version invalid control")
    number(o["version"], 1)

    bad = o["invalid"]
    fields(bad, "manifest classLabel exactMessage causeAbsent before after sameDirectory")
    matches_bytes(bad["manifest"], b"{not-json}\n")
    need(bad["classLabel"] == "Error")
    need(bad["exactMessage"] is True and bad["causeAbsent"] is True)
    number(bad["before"], 0)
    number(bad["after"], 0)
    need(bad["sameDirectory"] is True)

    good = o["control"]
    fields(good, "before distinctTarget returnedTarget ok assets entries "
                 "manifest payload manifestMatched payloadMatched")
    number(good["before"], 0)
    need(good["distinctTarget"] is True and good["returnedTarget"] is True)
    need(good["ok"] is True)
    number(good["assets"], 1)
    number(good["entries"], 2)
    need(good["manifestMatched"] is True and good["payloadMatched"] is True)
    matches_bytes(good["manifest"], valid)
    matches_bytes(good["payload"], b"{}\n")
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
        need(d["stage"] in ("setup","invalid","control","readback","complete"))
        result["diagnostic"]={"stage":d["stage"]}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
