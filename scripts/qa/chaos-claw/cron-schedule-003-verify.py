"""Check the scheduled receipt, observed start and successful recipient independently."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="cron-schedule-003"
PARENT="df3e0190fba3fa2181eb5f3d0e7f3331f3e3d2b8"
PRODUCT="ee71eef59b083a85b6ff064d050ad26522fa05b3"
TREE="f708f2aae406022ebf96d89f16a52289c5570fc7"
SUITE="src/cron/service.cron-schedule-003.test.ts"
TITLE="honors a persisted rate limit floor before running the exact scheduled slot"
PRIOR=dict(run="53112007438",attempt=1,head=PARENT,authorization="164467831555",trial="164467879929",totalJobs=52,skippedJobs=50,artifact="18390269991",zipBytes=982,zipSha256="c872e1777762179851847d3f86a5c521217637399942ed24824fd2cabaee0e80",receiptSha256="6704b50025ba403ee1be0dc95263b07c60cd1ee1e4c1d043f39b4c0057df4c08",outcome="pass")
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

    def integer(x, lo=0, hi=2**53-1):
        need(type(x) is int and lo <= x <= hi)

    def digest(x):
        need(type(x) is str and len(x) == 64
             and all(c in "0123456789abcdef" for c in x))

    def only(xs):
        need(type(xs) is list and len(xs) == 1)
        return xs[0]

    job = "folio-retry-003"
    minute = 60000
    fields(o, "seedAt missed F next startCall startedService seed seedReceipts early "
              "expectedReceipt accepted starts inbox finishes order rows finalJob readAt "
              "reservationLateMs callbackLateMs extraRoutes")
    for k in ("seedAt", "missed", "F", "next", "startCall", "startedService", "readAt"):
        integer(o[k], 1)
    seed_at, missed, floor, next_slot = (o[k] for k in ("seedAt", "missed", "F", "next"))
    need(missed == (seed_at - 1) // minute * minute)
    need(floor % minute == 10000 and 16000 <= floor - seed_at < 76000)
    need(next_slot == (floor // minute + 1) * minute)
    need(seed_at <= o["startCall"] <= o["startedService"] < floor)
    integer(o["seedReceipts"], 0, 0)
    integer(o["extraRoutes"], 0, 0)
    digest(o["expectedReceipt"])

    def job_state(s):
        fields(s, "job enabled expr tz stagger activated last status reason next floor active")
        need(s["job"] == job and s["enabled"] is True and s["active"] is False)
        need(s["expr"] == "* * * * *" and s["tz"] == "UTC")
        integer(s["stagger"], 0, 0)
        for k in ("activated", "last", "next"):
            integer(s[k], 1)
        if s["floor"] is not None:
            integer(s["floor"], 1)

    seed = o["seed"]
    job_state(seed)
    need(seed["activated"] <= seed["last"] == missed - minute < missed < seed_at)
    need(seed["status"] == "error" and seed["reason"] == "rate_limit")
    need(seed["floor"] == seed["next"] == floor)

    early = o["early"]
    fields(early, "seen job receipts accepts starts inbox finishes")
    integer(early["seen"], o["startedService"], floor-1)
    job_state(early["job"])
    need(early["job"] == seed)
    for k in ("receipts", "accepts", "starts", "inbox", "finishes"):
        integer(early[k], 0, 0)

    def receipt(r, live):
        fields(r, "receipt job agent revision slot at end status")
        digest(r["receipt"])
        digest(r["revision"])
        need(r["receipt"] == o["expectedReceipt"] and r["job"] == job and r["agent"] == "main")
        integer(r["slot"], floor, floor)
        integer(r["at"], floor, next_slot-1)
        if live:
            need(r["status"] == "running" and r["end"] is None)
        else:
            need(r["status"] == "ok")
            integer(r["end"], r["at"], next_slot-1)

    final = only(o["rows"])
    receipt(final, False)
    a = only(o["accepted"])
    fields(a, "job source receipt revision at")
    need(a["source"] == "scheduled")
    integer(a["at"], floor, next_slot-1)
    need(all(a[k] == final[k] for k in ("job", "receipt", "revision", "at")))

    def event(e):
        fields(e, "job at seen status duration summary")
        need(e["job"] == job)
        integer(e["at"], final["at"], final["at"])
        integer(e["seen"], final["at"], next_slot-1)

    start, finish = only(o["starts"]), only(o["finishes"])
    event(start)
    event(finish)
    need(start["status"] is None and start["duration"] is None and start["summary"] is None)
    need(finish["status"] == "ok")
    integer(finish["duration"], final["end"]-final["at"], final["end"]-final["at"])
    digest(finish["summary"])

    call = only(o["inbox"])
    fields(call, "job body ack seen manual live")
    need(call["job"] == job and call["manual"] is False)
    need(call["body"] == sha256(b"Read the violet folio.").hexdigest())
    digest(call["ack"])
    need(call["ack"] == finish["summary"])
    live = only(call["live"])
    receipt(live, True)
    need(all(live[k] == final[k] for k in ("job", "agent", "receipt", "revision", "slot", "at")))
    integer(call["seen"], start["seen"], final["end"])
    need(final["end"] <= finish["seen"] <= o["readAt"] < next_slot)
    need(o["order"] == ["started", "received", "finished"])

    end_job = o["finalJob"]
    job_state(end_job)
    need(end_job["activated"] == seed["activated"])
    need(end_job["last"] == final["at"] and end_job["status"] == "ok")
    need(end_job["reason"] is None and end_job["floor"] is None and end_job["next"] == next_slot)
    integer(o["reservationLateMs"], final["at"]-floor, final["at"]-floor)
    integer(o["callbackLateMs"], start["seen"]-floor, start["seen"]-floor)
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
        need(d["stage"] in ("setup","seed","start","early","due","settled","readback","complete"))
        result["diagnostic"]={"stage":d["stage"]}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
