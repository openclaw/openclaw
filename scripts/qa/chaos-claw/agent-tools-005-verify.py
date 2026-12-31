"""Verify one native children-only wait and its two requester deliveries."""
import base64,hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-005"
PARENT="fd8eeacb7230101b7b2b76357fef6c65c3bc35e0"
PRODUCT="36f53121e85deed3f5cf202bd412896b53af439f"
TREE="ac0f8523a7a5743d0c11a05db3a7522ebddc4af5"
SUITE="src/gateway/server.agent-tools-005.product.test.ts"
TITLE="keeps the first message yield scoped to the middle task's own child and delivers its completion once"
NOTE='waitFor: "message" was not applied: this turn yielded for its own pending child completions or background commands, which resume this session. Omit waitFor when yielding for them.'
ACK="Waiting for the leaf check."
PRIOR={"run":"53016674644","head":PARENT,"attempt":1,"authorization":"164159460447","trial":"164159557271","totalJobs":32,
       "skippedJobs":30,"artifact":"18351850500","zipSha256":"33f5e21fdfe0f67191138fc2b4a4eda1e3e581e067ec913e95a66dfa78c67a15","outcome":"inconclusive"}
def need(ok):
    if not ok:raise ValueError("incomplete evidence")
def hashed(s):return base64.urlsafe_b64encode(hashlib.sha256(s.encode()).digest()).rstrip(b"=").decode("ascii")
def tag(x):return type(x) is str and re.fullmatch(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]",x) is not None
def exact(x,keys):need(type(x) is dict and set(x)==set(keys.split()))
def grade(e):
    key,sid,root=(e[k] for k in ("session","sid","root"))
    calls=e["calls"];exact(calls,"middleSpawn leafSpawn middleYield rootYield")
    note,ack=hashed(NOTE),hashed(ACK)
    need(e["ack"]==root and e["expectedNote"]==note and e["expectedAck"]==ack)
    m,l=e["middle"],e["leaf"]
    for o,c,owner,issuer in [(m,calls["middleSpawn"],key,root),(l,calls["leafSpawn"],m["key"],m["run"])]:
        exact(o,"call run key registered registeredKey owner issuer task")
        need(o["registered"]==o["run"]==o["task"] and o["registeredKey"]==o["key"] and o["owner"]==owner and o["issuer"]==issuer and o["call"]==c)
    ids=[key,sid,root,m["run"],m["key"],l["run"],l["key"],*calls.values()]
    need(all(tag(x) for x in ids) and len(ids)==len(set(ids)))
    start,result=e["start"],e["result"]
    need(start==dict(run=m["run"],call=calls["middleYield"],waitFor="message",ack=ack))
    need(result==dict(run=m["run"],call=calls["middleYield"],status="yielded",note=note,ack=ack))
    reg=e["registration"];exact(reg,"session reasons active owner cohort leaf state status held")
    need(reg["session"]==m["key"] and reg["reasons"]==["children"] and reg["active"] is False and reg["owner"]==m["run"] and reg["cohort"]==[l["run"]] and
         reg["leaf"]==l["run"] and reg["held"] is True and reg["status"]=="pending" and reg["state"]=="running")
    mid,top=e["middleReceive"],e["rootReceive"]
    fields="model producer sourceKey task owner original run delivery prepared current terminal result call"
    exact(mid,fields+" successor lineage");exact(top,fields)
    need(mid["model"]==hashed("folio-middle") and top["model"]==hashed("folio-root"))
    for rd,owner,original,source,task,key0,call,final in [
        (mid,m["key"],m["run"],l["run"],l["run"],l["key"],calls["middleYield"],e["leafFinal"]),
        (top,key,root,mid["successor"],m["run"],m["key"],calls["rootYield"],e["report"])]:
        need(all(tag(x) for x in rd.values()) and rd["run"]==rd["delivery"] and rd["producer"]==source and rd["task"]==task and rd["sourceKey"]==key0 and
             rd["owner"]==owner and rd["original"]==original and rd["prepared"]==rd["current"] and rd["terminal"]==rd["result"]==final and rd["call"]==call)
    need(mid["successor"]==mid["run"] and mid["lineage"]==m["run"] and mid["current"]!=top["current"] and mid["result"]!=top["result"] and mid["run"]!=top["run"])
    f=e["fence"];exact(f,"midInputs rootInputs openings rootYieldCount midYieldCount nativeStarts nativeResults pairs samples publications messageWait pauseRecords rootNotices midConsumed rootConsumed rootStatus")
    for k in ("midInputs","rootInputs","openings","rootYieldCount","midYieldCount","nativeStarts","nativeResults"):need(type(f[k]) is int and f[k]==1)
    for k in ("messageWait","pauseRecords","rootNotices"):need(type(f[k]) is int and f[k]==0)
    for k in ("pairs","samples","publications"):need(type(f[k]) is int and 1<=f[k]<=10000)
    need(f["midConsumed"]==mid["run"] and f["rootConsumed"]==top["run"] and f["rootStatus"]=="ok")
    tm=e["time"];exact(tm,"subscribed send middleAccepted leafAccepted middleStart leafHeld yieldIssue nativeStart nativeResult registered release leafAnswer middleReceive rootReceive fence")
    need(all(type(x) is int and 0<x<2**53 for x in tm.values()) and len(set(tm.values()))==len(tm))
    need(tm["subscribed"]<tm["send"]<tm["middleAccepted"]<tm["registered"] and tm["send"]<tm["middleStart"]<tm["leafHeld"]<tm["registered"] and
         tm["middleStart"]<tm["leafAccepted"]<tm["yieldIssue"]<tm["nativeStart"]<tm["nativeResult"]<tm["registered"]<
         tm["release"]<tm["leafAnswer"]<tm["middleReceive"]<tm["rootReceive"]<tm["fence"])
    return {k:e[k] for k in ("session","sid","root","calls","ack","middle","leaf","start","result","registration","leafFinal","middleReceive","report","rootReceive","fence","time")}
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
        e=obj(data/"case.json",6000);need(bound(e,env) and e["product"]==PRODUCT and e["tree"]==TREE and e["attempt"]=="1")
        result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=stage
    try:
        d=obj(data/"diagnostic.json",1024)
        need(bound(d,env) and d["product"]==PRODUCT and d["tree"]==TREE and d["attempt"]=="1" and d["stage"] in ("startup","spawn","wait","completion","complete"))
        for k in ("broken","held","registered","transition","messageWait","pause","notice"):need(type(d[k]) is bool)
        for k in ("nativeStarts","nativeResults","mid","root"):need(type(d[k]) is int and 0<=d[k]<=2)
        result["diagnostic"]={k:d[k] for k in ("stage","broken","held","registered","transition","messageWait","pause","notice","nativeStarts","nativeResults","mid","root")}
    except (ValueError,KeyError,OSError,TypeError,RecursionError):pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    b=encode()
    if len(b)>8192 and "diagnostic" in result:del result["diagnostic"];b=encode()
    need(len(b)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as out:out.write(b)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
