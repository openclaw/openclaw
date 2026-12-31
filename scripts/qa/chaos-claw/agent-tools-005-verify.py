"""Verify one native children-only wait and its two requester deliveries."""
import base64,hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="agent-tools-005"
PARENT="69a619b495a4f51dfc64ee1c343519426961bc13"
PRODUCT="36f53121e85deed3f5cf202bd412896b53af439f"
TREE="ac0f8523a7a5743d0c11a05db3a7522ebddc4af5"
SUITE="src/gateway/server.agent-tools-005.product.test.ts"
TITLE="keeps the first message yield scoped to the middle task's own child and delivers its completion once"
NOTE='waitFor: "message" was not applied: this turn yielded for its own pending child completions or background commands, which resume this session. Omit waitFor when yielding for them.'
ACK="Waiting for the leaf check."
PRIOR={"run":"53016674644","head":"fd8eeacb7230101b7b2b76357fef6c65c3bc35e0","attempt":1,"authorization":"164159460447","trial":"164159557271","totalJobs":32,
       "skippedJobs":30,"artifact":"18351850500","zipSha256":"33f5e21fdfe0f67191138fc2b4a4eda1e3e581e067ec913e95a66dfa78c67a15","outcome":"inconclusive"}
TRIAL1={"run":"53021298773","head":"f66e7b21ec6c9dc40271a16d9919daf5b7468652","attempt":1,"authorization":"164174978761","trial":"164175055640","totalJobs":34,"skippedJobs":32,
        "artifact":"18353655624","zipSha256":"37e96403886746c5eda1f5c41dbf778650d40cf88c439a3fc98b4251a866c484",
        "receiptSha256":"49a1a6a4a1c72ff99678b60d8e89b63db41153859937ac60c83c378ed9e32876","outcome":"inconclusive"}
TRIAL2={"run":"53025924693","head":"b8e14ae5ed81e23d7e460f48753048ff8dffd982","attempt":1,"authorization":"164190300814","trial":"164190376593","totalJobs":34,"skippedJobs":32,
        "artifact":"18353948758","zipSha256":"2e391de5df83318ff0eb07983bba5b6699bc44fd2d6cdd1890e22547641d6884",
        "receiptSha256":"36bc2cdbb6b25eca4a71203874a7e5e34c00f1b1e149615efa3c234cdcc9a1cb","outcome":"inconclusive"}
TRIAL3={"run":"53028930872","head":PARENT,"attempt":1,"authorization":"164200268954","trial":"164200339595","totalJobs":34,"skippedJobs":32,
        "artifact":"18356895730","zipSha256":"fb330723fe43b29a00d8af267aca838ee159aa72f481f0aa367ddcb511d00236",
        "receiptSha256":"306132111e6124736264156910d407bf2769a1ec23a64525dda518dbcce4c3eb","outcome":"inconclusive"}
MID_CHECKS=("unlocalized","route","model","tool-pair","yield-note","active-wake","request-builder","context-call","context-result","tail-count","item-kind",
            "marker-scope","typed-record","call-ancestry","turn-anchor","marker-projection","authored-input","marker-wire","item-wire","input-count","result-frame")
MARKER="Turn yielded.\n\n[Context: The previous turn ended intentionally via sessions_yield while waiting for a follow-up event.]"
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
        exact(o,"call run key registered registeredKey owner issuer task opening")
        model="folio-middle" if o is m else "folio-leaf"
        opening=o["opening"];need(type(opening) is list and len(opening)==8 and all(tag(x) for x in opening))
        published,pub_key,backend,http_model,row_model,asked,wire,saved=opening
        need(published==backend==o["run"] and pub_key==o["key"] and http_model==hashed(model) and row_model==hashed("synthetic/"+model) and asked==wire==saved)
        need(o["registered"]==o["run"]==o["task"] and o["registeredKey"]==o["key"] and o["owner"]==owner and o["issuer"]==issuer and o["call"]==c)
    need(m["opening"][5]!=l["opening"][5])
    ids=[key,sid,root,m["run"],m["key"],l["run"],l["key"],*calls.values()]
    need(all(tag(x) for x in ids) and len(ids)==len(set(ids)))
    start,result=e["start"],e["result"]
    need(start==dict(run=m["run"],call=calls["middleYield"],waitFor="message",ack=ack))
    need(result==dict(run=m["run"],call=calls["middleYield"],status="yielded",note=note,ack=ack))
    reg=e["registration"];exact(reg,"session reasons active owner cohort leaf state status held")
    need(reg["session"]==m["key"] and reg["reasons"]==["children"] and reg["active"] is False and reg["owner"]==m["run"] and reg["cohort"]==[l["run"]] and
         reg["leaf"]==l["run"] and reg["held"] is True and reg["status"]=="pending" and reg["state"]=="running")
    root_start,root_result,root_wake=e["rootBarrier"]
    need(same(root_start,[root,calls["rootYield"],[]]) and same(root_result,[root,calls["rootYield"],"yielded",False]))
    need(same(root_wake,[root,key,m["key"],m["run"],m["task"],[m["run"]],"pending",True]))
    physical=e["middlePhysical"];need(tag(physical) and physical not in ids)
    markers=e["yieldMarkers"];exact(markers,"root middle")
    for role,k,physical_id,issuer,call in [("root",key,sid,root,calls["rootYield"]),("middle",m["key"],physical,m["run"],calls["middleYield"])]:
        proof=markers[role]
        if proof is None:continue
        exact(proof,"seen facts");need(type(proof["seen"]) is int and proof["seen"] in (1,2,3))
        facts=proof["facts"];need(type(facts) is list and len(facts)==13 and facts[:4]==[k,physical_id,issuer,call])
        call_row,res_row,marker_row,body,stamp,turn_row,turn_key,expected,wire=facts[4:]
        need(all(tag(x) for x in (call_row,res_row,marker_row,body,turn_row,turn_key,expected,wire)) and len({turn_row,call_row,res_row,marker_row})==4 and
             body==hashed(MARKER) and type(stamp) is int and 0<stamp<2**53 and expected==wire)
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
    tm=e["time"];exact(tm,"subscribed send middleArrival middlePublished middleIdentified leafArrival leafPublished leafIdentified middleAccepted leafAccepted middleStart leafHeld yieldIssue nativeStart nativeResult registered release leafAnswer middleReceive rootReceive fence rootStart rootResult rootArmed reportFinish rootHttp")
    need(all(type(x) is int and 0<x<2**53 for x in tm.values()) and len(set(tm.values()))==len(tm))
    need(tm["middleAccepted"]<tm["rootStart"]<tm["rootResult"]<tm["registered"]<tm["rootArmed"]<tm["release"] and
         tm["middleReceive"]<tm["reportFinish"]<tm["fence"] and tm["release"]<tm["rootHttp"]<tm["rootReceive"])
    for k in ("middle","leaf"):
        need(all(tm["send"]<tm[k+s]<tm[k+"Identified"] for s in ("Arrival","Published","Accepted")))
    need(tm["middleIdentified"]<tm["middleStart"] and tm["leafIdentified"]<tm["leafHeld"] and tm["leafPublished"]<tm["yieldIssue"])
    need(tm["subscribed"]<tm["send"]<tm["middleAccepted"]<tm["registered"] and tm["send"]<tm["middleStart"]<tm["leafHeld"]<tm["registered"] and
         tm["middleStart"]<tm["leafAccepted"]<tm["yieldIssue"]<tm["nativeStart"]<tm["nativeResult"]<tm["registered"]<
         tm["release"]<tm["leafAnswer"]<tm["middleReceive"]<tm["rootReceive"]<tm["fence"])
    return {k:e[k] for k in ("session","sid","root","calls","ack","middle","middlePhysical","leaf","start","result","registration","rootBarrier","yieldMarkers","leafFinal","middleReceive","report","rootReceive","fence","time")}
def raw(p,limit):
    need(p.resolve(strict=True)==p)
    with os.fdopen(os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as fd:
        st=os.fstat(fd.fileno());need(stat.S_ISREG(st.st_mode) and 0<st.st_size<=limit)
        b=fd.read(limit+1);need(len(b)==st.st_size);return b
def unpack(x):
    need(type(x) is list and len(x)==2)
    table,body=x;need(type(table) is list and 0<len(table)<=40 and all(tag(s) for s in table) and len(set(table))==len(table) and type(body) is dict)
    used=set()
    def expand(v):
        if type(v) is int and v<0:
            i=-1-v;need(0<=i<len(table))
            if i not in used:need(i==len(used));used.add(i)
            return table[i]
        if type(v) is list:return [expand(a) for a in v]
        if type(v) is dict:return {k:expand(a) for k,a in v.items()}
        need(not tag(v));return v
    e=expand(body);need(len(used)==len(table));return e
def pack_witness(witness):
    table=[]
    def compress(v):
        if tag(v):
            if v not in table:need(len(table)<40);table.append(v)
            return -1-table.index(v)
        if type(v) is list:return [compress(a) for a in v]
        if type(v) is dict:return {k:compress(a) for k,a in v.items()}
        return v
    body=compress(witness);packed=[table,body]
    need(same(unpack(packed),witness));return packed
def obj(p,cap,*,packed=False):
    def unique(pairs):
        d=dict(pairs);need(len(d)==len(pairs));return d
    x=json.loads(raw(p,cap),object_pairs_hook=unique)
    if packed:return unpack(x)
    need(type(x) is dict);return x
def same(a,b):
    return json.dumps(a,sort_keys=True,allow_nan=False)==json.dumps(b,sort_keys=True,allow_nan=False)
def bound(c,env):
    return c["validation"]==env["GITHUB_SHA"] and c["run"]==env["GITHUB_RUN_ID"]
def opening_diagnostic(o):
    exact(o,"role check http held middle leaf")
    need(o["role"] in ("request","middle","leaf") and o["check"] in ("none","arrival","route","model","wireTask","pair","spawn","rowCount","publication","owner","task","backend","identity","duplicate","leafHold","outsideOpening","opening"))
    need(type(o["held"]) is bool and type(o["http"]) is int and 0<=o["http"]<=255)
    for k in ("middle","leaf"):
        z=o[k];exact(z,"http open route model wire pair spawn rows pub owner task rowModel back identified")
        need(type(z["http"]) is int and 0<=z["http"]<=255 and type(z["open"]) is int and 0<=z["open"]<=2 and
             type(z["rows"]) is int and -1<=z["rows"]<=2 and type(z["identified"]) is bool)
        need(all(z[f] in ("?","ok","bad") for f in ("route","model","wire","pair","pub")) and
             all(z[f] in ("?","ok","bad","none") for f in ("owner","task","rowModel")) and z["spawn"] in ("?","ok","bad","rejected") and z["back"] in ("?","ok","bad","none"))
    return o
def main():
    env=os.environ;root=Path(env["RUNNER_TEMP"]).resolve(strict=True)/PROFILE;data=root/"out"
    need(env["GITHUB_RUN_ATTEMPT"]=="1" and re.fullmatch("[0-9a-f]{40}",env["GITHUB_SHA"]) and env["GITHUB_SHA"]!=PARENT and
         re.fullmatch("[1-9][0-9]{0,18}",env["GITHUB_RUN_ID"]))
    result=dict(profile=PROFILE,validation=env["GITHUB_SHA"],parent=PARENT,product=PRODUCT,tree=TREE,run=env["GITHUB_RUN_ID"],
                attempt=1,prior=PRIOR,trial1=TRIAL1,trial2=TRIAL2,trial3=TRIAL3,suite=SUITE,title=TITLE,outcome="inconclusive")
    stage="selection"
    try:
        p=data/"vitest.json";b=raw(p,1_000_000);rep=json.loads(b);suite,=rep["testResults"];test,=suite["assertionResults"]
        need(rep["numTotalTests"]==1 and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[] and
             test["fullName"]==test["title"]==TITLE and type(test.get("retryCount",0)) is int and test.get("retryCount",0)==0)
        result["reportSha256"]=hashlib.sha256(b).hexdigest();stage="trial"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and
             rep["numPassedTests"]==1 and rep["numFailedTests"]==rep["numFailedTestSuites"]==rep["numPendingTests"]==rep["numTodoTests"]==0 and not test["failureMessages"])
        e=obj(data/"case.json",6000,packed=True);need(bound(e,env) and e["product"]==PRODUCT and e["tree"]==TREE and e["attempt"]=="1")
        witness=grade(e);result["witness"]=pack_witness(witness);result["witnessEncoding"]="sha256-table-v1";result["outcome"]="pass";stage="complete"
    except (ValueError,KeyError,OSError,TypeError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=stage
    try:
        d=obj(data/"diagnostic.json",1024)
        need(bound(d,env) and d["product"]==PRODUCT and d["tree"]==TREE and d["attempt"]=="1" and d["stage"] in ("startup","spawn","wait","completion","complete"))
        for k in ("broken","held","registered","transition","messageWait","pause","notice"):need(type(d[k]) is bool)
        for k in ("nativeStarts","nativeResults","mid","root"):need(type(d[k]) is int and 0<=d[k]<=2)
        follow=d["follow"];exact(follow,"marker lineage emit wake http start result pair input")
        need(all(type(x) is int and 0<=x<=(255 if k=="http" else 3) for k,x in follow.items()))
        n=d["midCheck"];need(type(n) is int and 0<=n<len(MID_CHECKS))
        result["diagnostic"]={"middleCheck":MID_CHECKS[n],"follow":follow,**{k:d[k] for k in ("stage","broken","held","registered","transition","messageWait","pause","notice","nativeStarts","nativeResults","mid","root")},"opening":opening_diagnostic(d["opening"])}
    except (ValueError,KeyError,OSError,TypeError,RecursionError):pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    b=encode()
    if len(b)>8192 and "diagnostic" in result:del result["diagnostic"];b=encode()
    need(len(b)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as out:out.write(b)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
