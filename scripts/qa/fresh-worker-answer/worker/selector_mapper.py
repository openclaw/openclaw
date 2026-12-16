import json
import re
from .contract import ARGV, CONFIG, F, TITLE, need
from .stream_receipt import reporter_capture


def selector_observation(rd,r,out,*,invocation=None):
    observed={"exit":None,"provenance":"unknown"}
    try:
        streams=reporter_capture(rd,r)
        def visible(line): return re.sub(r"\x1b\[[0-9;:]*m","",line)
        lines=[visible(l) for l in streams["stderr"][1]]
        rawrows=[(channel,l) for channel,(_,ls) in streams.items() for l in ls
                 if re.match(r"[ \t]*[✓✔√×✗✕x↓-](?=[ \t])",visible(l)) and ">" in visible(l)]
        rows=[visible(l).lstrip(" \t") for _,l in rawrows]
        summary=[visible(l).lstrip(" \t") for _,ls in streams.values() for l in ls
                 if re.match(r"[ \t]*(?:Test Files|Tests)\s",visible(l))]
        observed.update(stderrSha256=streams["stderr"][0],stdoutSha256=streams["stdout"][0])
        direct=invocation is not None
        # Count owner candidates before applying the success grammar. Only known
        # progress forms are nonterminal; unknown [test] lines cannot hide a rival.
        progress=re.compile(
            r"\[test\] (?:(?:starting|preflight) (?:[A-Za-z0-9_./-]+\.config\.[cm]?[jt]s)"
            r"|inner parallelism [1-9][0-9]*"
            r"|running [1-9][0-9]* Vitest shards with parallelism [1-9][0-9]*"
            r"|running [1-9][0-9]* exact-target plans with parallelism [1-9][0-9]* and joined exclusive barriers)"
        )
        owners=[line for line in lines if line.lstrip(" \t").startswith("[test]") and not progress.fullmatch(line)]
        observed["completionLineCount"]=len(owners)
        duration=r"(?:(?:0|[1-9][0-9]{0,2}|1000)ms|[1-9][0-9]*\.[0-9]{2}s)"
        code=0
        if direct:
            need(invocation["argv"]==ARGV and invocation["nativeRunId"]==r["nativeRunId"]==out["nativeRunId"],
                 "direct wait belongs to a different invocation")
            prefix="[vitest:direct-wait] "
            markers=[line for line in lines if line.lstrip().startswith("[vitest:direct-wait]")]
            need(not owners and len(markers)==1 and markers[0].startswith(prefix),"no unique direct wait")
            wait=json.loads(markers[0][len(prefix):]);need(isinstance(wait,dict),"invalid direct wait");code=wait.get("code")
            need(type(code) is int and code in (0,1) and
                 wait=={"config":CONFIG,"files":[F],"code":code,"signal":None},"unbound direct wait")
            owner_line=markers[0]
        else:
            need(len(owners)==1 and re.fullmatch(r"\[test\] passed 1 Vitest shard in "+duration,owners[0]),
                 "no unique normal single-shard completion")
            owner_line=owners[0]
        word="failed" if code else "passed"
        need(r.get("caseCountsFromVerbose")=={F:{"passed":1-code,"failed":code,"skipped":0}}
             and len(rows)==1,"selector identity/count mismatch")
        row=re.fullmatch((r"[×✗✕x]" if code else "✓")+r"[ \t]+(.+?)[ \t]+>[ \t]+(.+)",rows[0])
        need(row is not None,"selector identity/count mismatch")
        file_field,title_field=row.groups()
        piped=re.fullmatch(r"\|[^|\s]+\|[ \t]+(.+)",file_field)
        if piped:
            file_field=piped[1]
        else:
            # Only the separately witnessed infra config binds a plain rendered
            # label on this lane. Never infer a project from the filename suffix.
            starts=[line for line in lines if line.startswith("[test] starting ")]
            if starts==["[test] starting test/vitest/vitest.infra.config.ts"]:
                file_field=re.sub(r"^infra[ \t]{2,}","",file_field,count=1)
        title_field=re.sub(r"(?<!\s) (?:0|[1-9][0-9]*)ms\Z","",title_field,count=1)
        need(file_field==F and title_field==TITLE,"selector identity/count mismatch")
        for header in ("Test Files","Tests"):
            totals=[l for l in summary if l.startswith(header+" ")]
            need(len(totals)==1 and re.fullmatch(re.escape(header)+r"\s+1 "+word+r" \(1\)",totals[0]),"ambiguous "+header)
        need(r["vitestStartSeen"] and not r["signals"] and not r["launchSignal"] and not r["primaryError"]
             and not r["secondaryErrors"] and r["monitorDisposition"]=="completed" and not r["stopReason"]
             and not r["deadlineReached"] and not out.get("outerStop") and not out.get("outerCustodyUnknown")
             and all((not direct and v is None) or type(v) is int and v==code for v in (r["wrapperExit"],out["monitorExit"],r.get("stockContainerAgreedExit"))),
             "contradictory termination")
        observed.update(exit=code,provenance="direct Vitest child wait" if direct else "project-runner single-shard completion",
                        ownerLine=owner_line,file=F,title=TITLE,rowStream=rawrows[0][0])
    except (KeyError,ValueError,OSError,TypeError) as e:observed["reason"]=str(e)
    return observed
