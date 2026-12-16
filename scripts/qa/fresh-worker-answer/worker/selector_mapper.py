import re
from .contract import F, TITLE, data, need, sha


def selector_observation(rd,r,out):
    observed={"exit":None,"provenance":"unknown"}
    try:
        owner=data(rd/"test-streams.json")["stderr"];err=rd/"test.stderr.log"
        need(owner["bytesObserved"]==owner["bytesRetained"]==err.stat().st_size==r["streamBytes"]["stderr"]
             and owner["sha256Observed"]==owner["sha256Retained"]==sha(err)
             and owner["sensitiveLinesMasked"]==0,"stderr incomplete or altered")
        observed["stderrSha256"]=owner["sha256Observed"]
        text=err.read_bytes().decode("utf-8").replace("\r\n","\n")
        lines=re.sub(r"\x1b\[[0-9;:]*m","",text).split("\n")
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
        need(len(owners)==1 and re.fullmatch(r"\[test\] passed 1 Vitest shard in "+duration,owners[0]),
             "no unique normal single-shard completion")

        rows=[line.lstrip(" \t") for line in r["caseLines"]
              if re.match(r"[ \t]*[✓✔√×✗✕x↓-](?=[ \t])",line) and ">" in line]
        need(r.get("caseCountsFromVerbose")=={F:{"passed":1,"failed":0,"skipped":0}}
             and len(rows)==1,"selector identity/count mismatch")
        row=re.fullmatch(r"✓[ \t]+(.+?)[ \t]+>[ \t]+(.+)",rows[0])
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
            totals=[l for l in r["summary"] if l.startswith(header+" ")]
            need(len(totals)==1 and re.fullmatch(re.escape(header)+r"\s+1 passed \(1\)",totals[0]),"ambiguous "+header)
        need(r["vitestStartSeen"] and not r["signals"] and not r["launchSignal"] and not r["primaryError"]
             and not r["secondaryErrors"] and r["monitorDisposition"]=="completed" and not r["stopReason"]
             and not r["deadlineReached"] and not out.get("outerStop") and not out.get("outerCustodyUnknown")
             and all(v is None or type(v) is int and v==0 for v in (r["wrapperExit"],out["monitorExit"],r.get("stockContainerAgreedExit"))),
             "contradictory termination")
        observed.update(exit=0,provenance="project-runner single-shard completion",ownerLine=owners[0])
    except (KeyError,ValueError,OSError,TypeError) as e:observed["reason"]=str(e)
    return observed
