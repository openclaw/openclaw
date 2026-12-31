"""One synthetic Gateway case. Verify the reporter and close every schema before publishing."""
import hashlib
import json
import os
import re
import stat
import sys
import time
from pathlib import Path

PROFILE = "child-result-while-followup-pending"
PARENT = "109dabf575e35ccafb88da0552c873b6e500f926"
PRODUCT = "3b096816dea3710a11b119de3a96edfe5c407aa0"
TREE = "ecbca4d8e3c08d0fb305e09e367268f89a513270"
SUITE = "src/gateway/server.child-result-while-followup-pending.product.test.ts"
TITLE = "consumes the yielded helper's current result before answering the admitted follow-up"
PRIOR = {"run":"52905979096","head":"9519c1fa3916219df6ce3f7a153c958a7a61f161","attempt":1,"jobs":["163791775106","163791935363"],
         "artifact":"18305659989","sha256":"4960822b350149112f7a89651b6ad4ae80fb4541436a3ee77d3e731e59014d91"}
STOP = {"run":"52909640586","head":"152514b633469257ef49a486894b3bc9da9b5c42","attempt":1,"failedAuthorization":"163803718022",
        "skippedTrial":"163806839177","terminalJobs":20,"skippedJobs":19,"artifactCount":0}
FIRST_TRIAL = {"run":"52914704147","head":"dacff68c1c0d0f92e6458ad8cff81a6de2e68349","attempt":1,"authorization":"163820283798","trial":"163823184084",
               "artifact":"18308794163","sha256":"01b80b5e04b4f30f72c16d53e16cccfc14026828f24ed0e35862741104ed7624",
               "receiptSha256":"7df46494bfe9a38da445b89892a6aa5a1f60bc83eead18684f524760fab171b6","outcome":"inconclusive"}
SECOND_TRIAL = {"run":"52923528262","head":"a1af21ea17389f3d7299279938aca4393d392d9a","attempt":1,"authorization":"163849093702","trial":"163849270223",
                "artifact":"18312733314","sha256":"6c7c889dbaa0fc408f9aa1cb353154e8091a5b0f1080508942e206e00c92a2dc",
                "receiptSha256":"f0fab45f232c0436f143b29295d4ec7051399041c1fb00b2aa456b7fab0906a5","outcome":"inconclusive"}
THIRD_TRIAL = {"run":"52931607340","head":"daf2ae7ce1b68005c4469129de3fa0aa0410945e","attempt":1,"authorization":"163875602903","trial":"163875793860",
               "artifact":"18315139699","sha256":"f202b5393dce5da4c1816d9541b81b4697574737a72e9c9c29d02533406535d8",
               "receiptSha256":"af2e8ed72ed7bd0990f9f9f1f2b02f8a2b5d8ccc7301df74a98ffbf7d10f975e","outcome":"inconclusive"}
FOURTH_TRIAL = {"run":"52942208630","head":PARENT,"attempt":1,"authorization":"163910950152","trial":"163911162638",
                "artifact":"18319897892","sha256":"ed68aa990c9055f00bf72b8080e76a3e6a9263e750cde92c67ea0120b5f551a9",
                "receiptSha256":"2f800cde18368ccc512dbe81be90fe53f03a04528f03dc15453d072c448c0aa5","outcome":"inconclusive"}
MANAGER_STOP = {"run":"52939037001","head":"a9548220f71ac21f3051041b530a74d5593a9233","attempt":1,"failedAuthorization":"163900322456",
                "skippedTrial":"163900365608","terminalJobs":20,"skippedJobs":19,"artifactCount":0}
WINDOW = {"witnessRun":"52905979096","witnessJob":"163791775106","cutoffInclusive":"2026-12-31T01:50:00Z",
          "runs":["52890551071","52894887332","52896783700","52899434068","52900165361","52882095507","52884131985","52886206569"],
          "additionalWitnessRun":"52914704147","additionalWitnessJob":"163820283798","additionalRuns":["52888705763","52905979096","52909640586"],
          "latestWitnessRun":"52931607340","latestWitnessJob":"163875602903","latestRuns":["52914704147","52923528262","52931607340"],
          "pageCutoffInclusive":"2026-12-31T00:47:00Z","olderRunsAtLatestWitness":["52873429278","52876054317","52879634238"],
          "extensionWitness":"163910950152","extensionStart":"2026-12-30T23:30:00Z",
          "extensionRuns":["52862523074","52866515432","52869712531","52939037001"],
          "anonymousReads":50,"notBefore":"2026-12-31T10:46:08Z"}

def need(ok):
    if not ok: raise ValueError("evidence hold")

def sha(b): return hashlib.sha256(b).hexdigest()
def digest(s): return sha(s.encode("utf-8"))
def integer(v,lo=0,hi=256): return type(v) is int and lo<=v<=hi
def hexstr(v,width): return type(v) is str and re.fullmatch("[0-9a-f]{%d}"%width,v,re.ASCII) is not None
def shape(d,keys): return type(d) is dict and set(d)==set(keys.split())
def same(a,b): return json.dumps(a,sort_keys=True,allow_nan=False)==json.dumps(b,sort_keys=True,allow_nan=False)

def raw(path,cap):
    need(path.resolve(strict=True)==path)
    with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb") as f:
        st=os.fstat(f.fileno());need(stat.S_ISREG(st.st_mode) and 0<st.st_size<=cap)
        b=f.read(cap+1);need(len(b)==st.st_size);return b

def parse(b):
    def unique(pairs):
        obj=dict(pairs);need(len(obj)==len(pairs));return obj
    obj=json.loads(b,object_pairs_hook=unique);need(type(obj) is dict);return obj

def grade(o,passed,failed,result):
    names={
        "scope":"parent sid root follow spawn yield","helper":"parent child sid run spawn task",
        "yielded":"root inactive reason","challenge":"sha bytes childRun",
        "wake":"parent sid child childRun run delivery spawn yield afterYieldOutput",
        "childCommit":"child sid run row sha bytes","result":"run form currentHash preparedHash sha bytes",
        "derived":"run sha bytes","answer":"parent run prompt sha early",
        "window":"parent sid offset hasMore total distinct count storageEvents untruncated settled consumed source wire stored",
    }
    names["admission"]=names["overlap"]="parent sid receiptRun receiptState receiptQueued row rowRun rowState rowQueued prompt noAnswer"
    tags=set("parent sid root follow spawn yield child run childRun delivery row receiptRun rowRun consumed source".split())
    need(type(o) is dict and set(o)<=set(names))
    def view(x):
        need(shape(x,"user userIndex rows") and hexstr(x["user"],32) and integer(x["userIndex"]) and type(x["rows"]) is list and len(x["rows"])<=8)
        last=-1;seen=set()
        for y in x["rows"]:
            need(shape(y,"row run index sha bytes") and all(hexstr(y[k],32) for k in ("row","run")) and
                 hexstr(y["sha"],64) and integer(y["bytes"],1,262144) and integer(y["index"]) and y["index"]>last and
                 y["row"] not in seen and y["row"]!=x["user"])
            seen.add(y["row"]);last=y["index"]
    for k,x in o.items():
        need(shape(x,"at "+names[k]) and integer(x["at"],1,64))
        for key,val in x.items():
            if key in tags:need(hexstr(val,32))
            elif key in ("prompt","sha","task","currentHash","preparedHash"):need(hexstr(val,64))
            elif key in ("receiptQueued","rowQueued","noAnswer","afterYieldOutput","inactive","early","hasMore","untruncated","settled"):need(type(val) is bool)
            elif key in ("at","bytes","offset","count","total","distinct","storageEvents"):need(integer(val,0,262144))
            elif key in ("receiptState","rowState","form","reason"):need(val in ("pending","queued","bytes","omitted","no-output","children"))
            elif key in ("wire","stored"):view(val)
            else:need(False)
    need(len({x["at"] for x in o.values()})==len(o))
    result["observations"]=o  # already bounded, no free-form strings or text
    s=o["scope"];helper=o["helper"];y=o["yielded"];a=o["admission"]
    def order(*fields):return all(o[b]["at"]>o[a]["at"] for a,b in zip(fields,fields[1:]))
    need(len({s[k] for k in tags if k in s})==6 and order("scope","helper","yielded","admission") and
         helper["parent"]==s["parent"] and helper["spawn"]==s["spawn"] and helper["child"]!=s["parent"] and
         helper["sid"]!=s["sid"] and helper["task"]==digest("Check the cobalt folio.") and helper["run"] not in (s["root"],s["follow"]) and
         y["root"]==s["root"] and y["inactive"] is True and y["reason"]=="children")
    def pending(x):return x["parent"]==s["parent"] and x["sid"]==s["sid"] and x["receiptRun"]==x["rowRun"]==s["follow"] and x["receiptState"]=="pending" and x["rowState"]=="queued" and x["receiptQueued"] is x["rowQueued"] is x["noAnswer"] is True and x["prompt"]==digest("What happens next?")
    need(pending(a))
    ans=o.get("answer")
    if ans:
        need(ans["parent"]==s["parent"] and ans["run"]==s["follow"] and ans["prompt"]==a["prompt"] and ans["sha"]==digest("File the folio."))
        if ans["early"]:
            need(failed and order("admission","answer") and ("derived" not in o or order("answer","derived")))
            result.update(outcome="fail",boundary="early-followup");return
    c=o["challenge"];wc=o["wake"];cc=o["childCommit"];mid=o["overlap"];value=o["result"]
    need(order("admission","challenge","wake","childCommit","overlap","result") and c["bytes"]==42 and
         cc["sha"]==c["sha"] and cc["bytes"]==c["bytes"] and cc["child"]==helper["child"] and cc["sid"]==helper["sid"] and
         cc["run"]==c["childRun"]==helper["run"]==wc["childRun"] and
         wc["child"]==helper["child"] and wc["parent"]==s["parent"] and wc["sid"]==s["sid"] and
         wc["run"]==wc["delivery"]==value["run"] and wc["run"] not in (s["root"],s["follow"],helper["run"]) and
         wc["afterYieldOutput"] is True and wc["spawn"]==s["spawn"] and wc["yield"]==s["yield"] and
         pending(mid) and mid["row"]==a["row"])
    need(value["form"] in ("bytes","no-output","omitted"))
    if value["form"]!="bytes" or value["sha"]!=cc["sha"] or value["bytes"]!=cc["bytes"]:
        need(failed and (value["form"]=="bytes" or (value["sha"],value["bytes"]) in ((digest(""),0),(digest("(no output)"),11))))
        result.update(outcome="fail",boundary="child-result");return
    derived=o["derived"];win=o["window"]
    need(ans is not None and not ans["early"] and order("result","derived","answer","window") and derived["run"]==wc["run"] and
         derived["sha"]==digest("Helper report: "+value["sha"]) and derived["bytes"]==len("Helper report: ")+64 and
         win["parent"]==s["parent"] and win["sid"]==s["sid"] and win["source"]==s["follow"] and win["offset"]==0 and
         win["hasMore"] is False and win["settled"] is win["untruncated"] is True and 0<win["total"]==win["distinct"]<=win["count"]<=80 and
         0<win["storageEvents"]<=256)
    wire,store=win["wire"],win["stored"]
    def ids(x):return sorted((r["row"],r["run"],r["sha"],r["bytes"]) for r in x["rows"])
    need(wire["user"]==store["user"]==win["consumed"] and ids(wire)==ids(store))
    for v,end in ((wire,win["count"]),(store,win["storageEvents"])):
        need(v["userIndex"]<end and all(r["index"]<end for r in v["rows"]) and {wc["run"],s["follow"]}<={r["run"] for r in v["rows"]})
    expected=[(wc["run"],derived["sha"],derived["bytes"]),(s["follow"],ans["sha"],len("File the folio."))]
    good=all([(r["run"],r["sha"],r["bytes"]) for r in v["rows"]]==expected and v["userIndex"]<v["rows"][1]["index"] for v in (wire,store))
    if good and passed:result.update(outcome="pass",boundary="complete")
    elif not good and failed:result.update(outcome="fail",boundary="delivery")

def diagnostic(path):
    # Redacted first observations only. No identifiers, text, exception strings, or grading input.
    d=parse(raw(path,2048))
    flags=set("resumeUpdate followupUpdate rootSendStarted parentArrived parentModelMatch rootAckSeenAtParentArrival rootPromptMatch spawnIssued spawnPairOrdered spawnReceiptAccepted spawnRegistryMatch spawnContinuationPromptMatch yieldIssued childArrived receiptReadyAtChildArrival childReceiptAvailable childRegistryMatch childBackendMatch childTaskMatch providerArrived beforeCleanup childRegistryFound childRegistryKeyMatch".split())
    counts=set("markerOnWire rootBuilder childBuilder spawnBuilder followupBuilder resumeBuilder spawnCallMatches spawnOutputMatches".split())
    enums={
        "resumeMismatch":"operator wire parts","followupMismatch":"operator wire parts",
        "childTextForm":"producer-unbound header-unbound row-unbound wire-different v4-envelope v4-sender read-unavailable",
        "rootTextForm":"plain not-single row-unbound different stored-sender read-unavailable",
        "followupTextForm":"plain not-single row-unbound different stored-sender read-unavailable",
        "rootAck":"matched mismatch rpc-error","rootAckStatus":"started absent other","firstModel":"parent child other",
        "parentBackend":"no-operation session-mismatch unattached root followup other","yieldWait":"waiting matched expired",
        "firstStop":"text-projection builder-not-unique user-provenance current-item runtime-carrier authored-framing inter-session-framing child-binding child-task child-session model-route parent-backend followup-prompt root-prompt spawn-output spawn-continuation resume-binding completion-fields observation-expired parent-identity provider-json provider-observation setup-observation root-rpc-error root-ack-mismatch yield-wait-error yield-wait-expired trial-observation parent-operation root-prompt-probe spawn-tool-issue spawn-receipt-parse spawn-continuation-probe yield-tool-issue child-receipt-wait child-owner-probe child-prompt-probe child-session-probe",
    }
    need(set(d)==flags|counts|set(enums))
    need(all(d[k] is None or type(d[k]) is bool for k in flags))
    need(all(d[k] is None or d[k] in ("zero","one","many") for k in counts))
    need(all(d[k] is None or (type(d[k]) is str and d[k] in choices.split()) for k,choices in enums.items()))
    return d

def main():
    status=int(sys.argv[1]);root=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/PROFILE
    run=os.environ["GITHUB_RUN_ID"];head=os.environ["GITHUB_SHA"]
    need(hexstr(head,40) and head!=PARENT and re.fullmatch(r"[1-9][0-9]{0,19}",run) and os.environ["GITHUB_RUN_ATTEMPT"]=="1")
    result=dict(profile=PROFILE,parent=PARENT,validation=head,product=PRODUCT,tree=TREE,run=run,attempt=1,
                prior=PRIOR,authorizationStop=STOP,firstTrial=FIRST_TRIAL,secondTrial=SECOND_TRIAL,thirdTrial=THIRD_TRIAL,fourthTrial=FOURTH_TRIAL,managerAuthorizationStop=MANAGER_STOP,uniquenessWindow=WINDOW,suite=SUITE,title=TITLE,outcome="inconclusive",boundary="selection")
    try:
        need(raw(root/"out"/"entry",8)==b"1\n")
        try: result["diagnostic"]=diagnostic(root/"out"/"diagnostic.json")
        except (OSError,KeyError,TypeError,ValueError,AttributeError,RecursionError):result["diagnostic"]=None
        b=raw(root/"out"/"vitest.json",1_000_000);report=parse(b);suite,=report["testResults"];case,=suite["assertionResults"]
        need(suite["name"]=="/workspace/"+SUITE and case["title"]==case["fullName"]==TITLE and case["ancestorTitles"]==[] and
             same(case.get("retryCount",0),0) and same(report["numTotalTests"],1) and same(report["numTodoTests"],0))
        passed=(status==0 and report["success"] is True and case["status"]==suite["status"]=="passed" and
                same([report["numPassedTests"],report["numFailedTests"],report["numPendingTests"],report["numFailedTestSuites"]],[1,0,0,0]) and not case["failureMessages"])
        failed=(status==1 and report["success"] is False and case["status"]==suite["status"]=="failed" and
                same([report["numPassedTests"],report["numFailedTests"],report["numPendingTests"],report["numFailedTestSuites"]],[0,1,0,1]))
        result.update(boundary="observations",reportSha256=sha(b),test="passed" if passed else "failed" if failed else "not-graded")
        data=parse(raw(root/"out"/"case.json",8192));need(shape(data,"version binding observations") and same(data["version"],1) and
             same(data["binding"],dict(validation=head,product=PRODUCT,tree=TREE,run=run,attempt="1")))
        grade(data["observations"],passed,failed,result)
    except (OSError,KeyError,TypeError,ValueError,IndexError,AttributeError,RecursionError):pass
    need(int(os.environ["DEADLINE"])-int(time.time())>60)
    b=(json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    if len(b)>8192 and "diagnostic" in result:
        result.pop("diagnostic")
        b=(json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    if len(b)>8192:
        result.pop("observations",None);result.update(outcome="inconclusive",boundary="receipt-bound")
        b=(json.dumps(result,separators=(",",":"))+"\n").encode("ascii")
    need(len(b)<=8192)
    with (root/"receipt.json").open("xb") as out:out.write(b)
    raise SystemExit({"pass":0,"fail":20,"inconclusive":21}[result["outcome"]])

if __name__=="__main__":main()
