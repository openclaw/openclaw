"""Check interrupted Talk ownership and independent audio reception."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="talk-turn-001"
PARENT="79a9f36471ad58b4837e4ae56d717ac8a101ee78"
PRODUCT="f0ebf9de1700fe9537d4c99e2d20c14c13d3ab28"
TREE="d8dc866582d6f3a181040779d921f7f271db7392"
SUITE="src/gateway/server.talk-turn-001.product.test.ts"
TITLE="keeps late interrupted output out of the active Talk response"
PRIOR=dict(run="53098059153",attempt=1,head=PARENT,authorization="164424461302",trial="164424493282",totalJobs=55,skippedJobs=53,artifact="18384978599",zipBytes=1762,zipSha256="63055895dbc84488ca25949081612eaa3a1eb16ceddda314d9db3bf14de11f7a",receiptSha256="3344b489d85a677b40d532e904524f424212da8f059d21dadf76ee6c85e27cac",outcome="pass")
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
    """Grades the owner relay receiver, not acoustic playback. Keep the separate selector/report gate."""
    import hashlib
    import os
    import re

    def need(ok):
        if not ok:
            raise ValueError("talk-turn-001: missing or contradictory evidence")

    def fields(x, names):
        need(type(x) is dict and set(x) == set(names.split()))

    def num(x):
        return type(x) is int and 0 <= x < 2**53

    def tag(x):
        return type(x) is str and re.fullmatch(r"[0-9a-f]{64}", x) is not None

    def sha(x):
        return hashlib.sha256(x).hexdigest()

    fields(e, "validation product tree run attempt relay owner connections updates bystander micCallAt mic sent rx")
    need(type(e["validation"]) is str and re.fullmatch(r"[0-9a-f]{40}", e["validation"]))
    need(e["validation"] == os.environ["GITHUB_SHA"])
    need(e["product"] == "f0ebf9de1700fe9537d4c99e2d20c14c13d3ab28")
    need(e["tree"] == "d8dc866582d6f3a181040779d921f7f271db7392")
    need(type(e["run"]) is str and re.fullmatch(r"[1-9][0-9]{0,18}", e["run"]))
    need(e["run"] == os.environ["GITHUB_RUN_ID"])
    need(e["attempt"] == os.environ["GITHUB_RUN_ATTEMPT"] == "1")
    need(tag(e["relay"]) and tag(e["owner"]) and e["relay"] != e["owner"])
    for k, expected in (("connections", 1), ("updates", 1), ("bystander", 0)):
        need(num(e[k]) and e[k] == expected)

    a0, mic, b0, late, b1 = [
        sha(bytes.fromhex(s)) for s in (
            "0100020003000400", "1100120013001400", "2100220023002400",
            "3100320033003400", "4100420043004400",
        )
    ]
    stale_text = sha(b"The interrupted folio was amber.")
    final_text = sha(b"The current folio is blue.")
    rx, sent = e["rx"], e["sent"]
    need(type(rx) is list and 1 <= len(rx) <= 30)
    need(type(sent) is list and len(sent) == 11)

    def select(kind):
        return [x for x in rx if x["kind"] == kind]

    for n, x in enumerate(rx, 1):
        fields(x, "n kind turn response item value bytes")
        need(num(x["n"]) and x["n"] == n and num(x["bytes"]))
        need(x["kind"] in ("ready", "responseStarted", "inputAudio", "audio", "mark",
                           "clear", "audioDone", "transcript", "close"))
        need(all(x[k] is None or tag(x[k]) for k in ("turn", "response", "item")))
        need(x["value"] not in (late, stale_text))
        if x["kind"] != "audio":
            need(x["item"] is None)
        if x["kind"] not in ("audio", "audioDone"):
            need(x["response"] is None)
        if x["kind"] not in ("inputAudio", "audio"):
            need(x["bytes"] == 0)
        if x["kind"] in ("ready", "mark", "close"):
            need(x["turn"] is None)
        if x["kind"] in ("ready", "mark", "inputAudio", "responseStarted"):
            need(x["value"] is None)

    ready, = select("ready")
    close, = select("close")
    need(ready["n"] == 1 and close["n"] == len(rx) and close["value"] == "completed")
    start_a, start_b = select("responseStarted")
    ta, tb = start_a["turn"], start_b["turn"]
    need(tag(ta) and tag(tb) and ta != tb)
    a, first_b, last_b = select("audio")
    ra, rb, ia, ib = a["response"], first_b["response"], a["item"], first_b["item"]
    need(all(tag(k) for k in (ra, rb, ia, ib)) and len({ra, rb, ia, ib}) == 4)
    need([(x["turn"], x["response"], x["item"], x["value"], x["bytes"])
          for x in (a, first_b, last_b)] ==
         [(ta, ra, ia, a0, 8), (tb, rb, ib, b0, 8), (tb, rb, ib, b1, 8)])
    clear, = select("clear")
    need((clear["turn"], clear["value"]) == (ta, "barge-in"))
    cancel, end = select("audioDone")
    need((cancel["turn"], cancel["response"], cancel["value"]) ==
         (ta, ra, "turn.cancelled:cancelled"))
    need((end["turn"], end["response"], end["value"]) ==
         (tb, rb, "turn.ended:completed"))
    transcript, = select("transcript")
    need((transcript["turn"], transcript["value"]) == (tb, final_text))
    inputs = select("inputAudio")
    need(all(x["turn"] in (ta, tb) and x["bytes"] in (0, 8) for x in inputs))
    speech, = [x for x in inputs if x["bytes"] != 0]
    need(speech["turn"] == ta)

    expected = [
        ("create-A", ra, None, None), ("audio-A", ra, ia, a0),
        ("vad", None, None, None), ("create-B", rb, None, None),
        ("audio-B-first", rb, ib, b0), ("late-audio-A", ra, ia, late),
        ("late-text-A", ra, ia, stale_text), ("late-done-A", ra, None, "cancelled"),
        ("audio-B-final", rb, ib, b1), ("text-B", rb, ib, final_text),
        ("done-B", rb, None, "completed"),
    ]
    for x, spec in zip(sent, expected, strict=True):
        fields(x, "kind seen response item value")
        need((x["kind"], x["response"], x["item"], x["value"]) == spec)
        need(num(x["seen"]) and ready["n"] <= x["seen"] < len(rx))
    seen = [x["seen"] for x in sent]
    need(seen == sorted(seen))

    # seen is the number of already decoded owner events when the peer sent
    # that frame. Receiver event numbers are one-based.
    need(seen[0] < start_a["n"] < a["n"] and seen[1] < a["n"])
    fields(e["mic"], "seen bytes digest")
    need(num(e["micCallAt"]) and num(e["mic"]["seen"]) and num(e["mic"]["bytes"]))
    need(e["mic"]["bytes"] == 8 and e["mic"]["digest"] == mic)
    need(a["n"] <= e["micCallAt"] < speech["n"] <= seen[2])
    need(e["micCallAt"] <= e["mic"]["seen"] <= seen[2])
    need(seen[2] < clear["n"] <= seen[3])
    need(clear["n"] < cancel["n"] < start_b["n"] <= seen[4])
    need(seen[3] < start_b["n"])
    need(seen[4] < first_b["n"] <= seen[5])
    need(seen[7] <= seen[8] < last_b["n"] <= seen[9])
    need(seen[9] < transcript["n"] <= seen[10] < end["n"] < close["n"])

    return {k: e[k] for k in ("relay", "owner", "connections", "updates", "bystander",
                               "micCallAt", "mic", "sent", "rx")}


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
        keys(d,"validation product tree run attempt stage")
        need(d["stage"] in ("setup","first-audio","speech","successor","late-input","final-output","drain","receiver","complete"))
        result["diagnostic"]={"stage":d["stage"]}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
