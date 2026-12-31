"""Check the missing-target rejection and custody of the original queued follow-up."""
import hashlib,json,os,re,stat,sys,time
from pathlib import Path
PROFILE="chat-state-014"
PARENT="019dcfcdfb253a1c255c048ea1aefbd23a24416b"
PRODUCT="3e41131543d4f80f7e809e13a4e6805094988da3"
TREE="9a5efcf1b382d8c91356e214247023f5667720bb"
SUITE="src/gateway/server.chat-state-014.product.test.ts"
TITLE="preserves the active leaf and queued follow-up after a missing branch switch"
PRIOR=dict(run="53050563310",attempt=1,head=PARENT,authorization="164271653051",trial="164271701219",totalJobs=40,skippedJobs=38,
           artifact="18364163786",zipSha256="42019b770f081e0fc57dfe2d9b5a486db19d9e04b3abaa36fcf66b415e060556",
           receiptSha256="c5ecdbd2472fa2daaf7317f1d85381dc074aefc9dd257bd4c7c5f658b3e8c941",outcome="pass")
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
    keys(e,"validation product tree run attempt root source missing question answer time key sid rootAck wait ack before rejection after final")
    identities=[e[k] for k in ("key","sid","root","source","missing","question","answer")]
    key,sid,root,source,missing,question,answer=identities
    wait=e["wait"];keys(wait,"key active reasons child childKey")
    need(wait["key"]==key and wait["active"] is False and wait["reasons"]==["children"])
    identities += [wait["child"],wait["childKey"]]
    need(e["rootAck"]==root and e["ack"]==source)
    pre=e["before"];post=e["after"]
    for s in (pre,post):
        keys(s,"key sid leaf child receiptSource receipt queued item itemSource itemState text held")
        need((s["key"],s["sid"],s["child"],s["receiptSource"],s["itemSource"],s["text"])==(key,sid,wait["child"],source,source,question))
        need(s["receipt"]=="pending" and s["itemState"]=="queued" and s["queued"] is True and s["held"] is True)
    need(pre==post);identities.append(pre["leaf"])
    # Queue ID is required to be stable, not required to have a different encoding from the source or user ID.
    need(tag(pre["item"]))
    err=e["rejection"];keys(err,"key leaf errorLeaf code message expected")
    need(err["key"]==key and err["leaf"]==err["errorLeaf"]==missing and err["code"]=="INVALID_REQUEST" and tag(err["message"]) and err["message"]==err["expected"])
    f=e["final"];keys(f,"key sid state source consumed user question assistant answer answerSource remaining users answers sourced userIndex answerIndex sent switches answerCount")
    need((f["key"],f["sid"],f["source"],f["answerSource"],f["question"],f["answer"])==(key,sid,source,source,question,answer))
    need(f["state"]=="consumed" and f["consumed"]==f["user"] and tag(f["user"]) and tag(f["assistant"]) and f["user"]!=f["assistant"])
    need(type(f["userIndex"]) is int and type(f["answerIndex"]) is int and 0<=f["userIndex"]<f["answerIndex"]<200)
    need(num(f["remaining"],0) and num(f["sent"],2) and all(num(f[k],1) for k in ("users","answers","sourced","switches","answerCount")))
    need(all(tag(x) for x in identities) and len(set(identities))==len(identities))
    times=e["time"];keys(times,"spawned yielded held waiting ack before switch rejected after release helperReply answer settled readback")
    need(all(type(x) is int for x in times.values()) and sorted(times.values())==list(range(1,len(times)+1)))
    for order in ("spawned yielded waiting","held waiting","waiting ack before switch rejected after release helperReply answer settled readback"):
        stamps=[times[k] for k in order.split()];need(stamps==sorted(stamps))
    return {k:e[k] for k in ("key","sid","root","source","missing","question","answer","rootAck","ack","wait","before","rejection","after","final","time")}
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
        result["reportSha256"]=hashlib.sha256(report).hexdigest();stage="branch-switch"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and not test["failureMessages"])
        need(num(rep["numPassedTests"],1) and all(num(rep[k],0) for k in ("numFailedTests","numFailedTestSuites","numPendingTests","numTodoTests")))
        e=read(out/"case.json",6000);bound(e);result["witness"]=grade(e);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    try:
        d=read(out/"diagnostic.json",1024);bound(d)
        need(d["stage"] in ("setup","create","root","helper","enqueue","before","switch","after","release","readback","complete") and
             d["denial"] in ("unobserved","returned","missing","busy","other") and all(type(d[k]) is bool for k in ("held","yielded","released","helperFinished","broken")) and
             all(type(d[k]) is int and 0<=d[k]<=cap for k,cap in (("sends",3),("switches",2),("answers",2))))
        result["diagnostic"]={k:d[k] for k in ("stage","denial","held","yielded","released","helperFinished","sends","switches","answers","broken")}
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":main()
