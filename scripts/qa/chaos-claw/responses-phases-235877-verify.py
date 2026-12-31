"""Retain only reviewed preparation facts; never publish source, browser files or raw logs."""
import base64
import hashlib
import json
import os
import re
import sys
import stat
import time
from html.parser import HTMLParser
from pathlib import Path

PROFILE = "responses-phases-235877"
PARENT = "b53fd3e4469e066bcb3c2e776ed5520eff006731"
PROVIDER_FAILED_HEAD = "0345a79751a935883d4d43bdf9cda2c8a221589f"
FIRST_UI_HEAD = "8e784d8505b27a41d9e8710346e109ee520359e4"
OFFLINE_FAILED_HEAD = "9149b1eade6e8beae301877cd46876670113d533"
PULL_FAILED_HEAD = "00b69c7e2dfa05466b4094343930d78979d29782"
AUTH_FAILED_HEAD = "1777a6ae914d5d7cbdd6ae06f0f674229701475c"
SUCCESS_HEAD = "4790f598207023473594334e672c242fb3ecbe05"
PRODUCT = "46223072d714c6727235020d94c2f1976601cfa3"
TREE = "70543b42071c4c89d8f49c8dcb620f77715c6650"
IMAGES = {
    "node": "docker.io/library/node@sha256:a9ccfa0a937cdfbe4d6ffe4ed62802b88bdb2fcaf3d4ab7ac300e6d3f006c70d",
    "pw": "mcr.microsoft.com/playwright@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe",
}


def need(condition, reason):
    if not condition:
        raise ValueError(reason)


def number(value):
    return type(value) is int and 0 < value < 2**53


def matches(pattern, value):
    return type(value) is str and re.fullmatch(pattern, value, flags=re.ASCII) is not None


def checked_file(path, cap):
    need(path.resolve(strict=True) == path, "unexpected output path")
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        need(stat.S_ISREG(st.st_mode) and 0 < st.st_size <= cap, "bad output type or size")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def read(path, cap):
    with checked_file(path, cap) as source:
        raw = source.read(cap + 1)
    need(0 < len(raw) <= cap, "oversized evidence")
    return raw


def obj(path, cap=4096):
    def unique(pairs):
        d = dict(pairs)
        need(len(d) == len(pairs), "duplicate evidence field")
        return d
    value = json.loads(read(path, cap), object_pairs_hook=unique)
    need(type(value) is dict, "invalid observation")
    return value


def digest(path, cap=128 * 1024**2):
    with checked_file(path, cap) as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


class Entrypoint(HTMLParser):
    def __init__(self):
        super().__init__()
        self.modules = []

    def handle_starttag(self, tag, attrs):
        if tag != "script":
            return
        props = dict(attrs)
        if props.get("type") == "module" and "src" in props:
            need(len(props) == len(attrs), "duplicate script attribute")
            raw = props["src"]
            need(matches(r"(?:\./|/)?assets/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,190}\.js", raw),
                 "unexpected external or non-build module")
            self.modules.append(raw.removeprefix("./").removeprefix("/"))


def verify():
    root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / PROFILE
    out, dist = root / "out", root / "app" / "dist"
    sha, run = os.environ["GITHUB_SHA"], os.environ["GITHUB_RUN_ID"]
    need(matches(r"[0-9a-f]{40}", sha) and matches(r"[1-9][0-9]{0,19}", run) and
         os.environ["GITHUB_RUN_ATTEMPT"] == "1", "invalid dispatch")
    host = read(root / "host", 192).decode("ascii").splitlines()
    need(host == ["github-hosted", "Linux", "X64", "ubuntu 26.04", "podman version 5.7.0", "--retry"],
         "unqualified preparation host or pull client")
    images = {}
    for key, pin in IMAGES.items():
        ref, iid, platform = read(root / (key + ".image"), 512).decode("ascii").split()
        need(ref == pin and matches(r"[0-9a-f]{64}", iid) and platform == "linux/amd64", "wrong image")
        if key == "pw":
            need(iid == "4a2f204daed3246485dcb89b1acf670414e59dbd51aa4e8a49471e9eebcf15bd", "wrong amd64 Playwright image config")
        images[key] = {"reference": ref, "id": "sha256:" + iid, "platform": platform}

    labels = "pullStart nodePulled pwPulled prepStart sourceReady dependenciesReady offlineStart offlineEnd".split()
    marks = [line.split() for line in read(root / "times", 1024).decode("ascii").splitlines()]
    need([m[0] for m in marks] == labels and all(len(m) == 3 for m in marks), "missing stage")
    mono = [int(m[1]) for m in marks]
    wall = [int(m[2]) for m in marks]
    need(all(number(n) for n in mono + wall) and mono == sorted(mono) and wall == sorted(wall),
         "invalid stage clock")
    need(0 < mono[2]-mono[0] <= 180_000, "combined image pull cap exceeded")
    browser, build = obj(out / "browser.json"), obj(out / "build.json")
    need(set(browser) == set("playwright chromium revision executableSha256 startedMs closedMs closed".split()) and
         browser["playwright"] == "1.66.0" and browser["chromium"] == "160.0.8195.19" and
         browser["revision"] == "1259" and matches(r"[0-9a-f]{64}", browser["executableSha256"])
         and browser["closed"] is True, "invalid browser qualification")
    need(set(build) == {"node", "pnpm", "startedMs", "finishedMs"} and build["node"] == "v24.24.0" and
         build["pnpm"] == "12.15.0", "wrong offline toolchain")
    times = [wall[6], browser["startedMs"], browser["closedMs"], build["startedMs"], build["finishedMs"], wall[7]]
    need(all(number(n) for n in times) and times == sorted(times) and
         times[1] < times[2] and times[3] < times[4], "missing or unordered offline stage")

    candidates = [p for p in (dist/"index.js", dist/"index.mjs") if os.path.lexists(p)]
    need(bool(candidates), "missing Gateway entrypoint")
    files = {p.name: digest(p) for p in candidates}
    for name, field in [(".buildstamp", "builtAt"), (".runtime-postbuildstamp", "syncedAt")]:
        stamp = obj(dist / name)
        need(stamp.get("head") == PRODUCT and stamp.get("inputsClean") is True and
             number(stamp.get(field)) and times[3] <= stamp[field] <= times[4] and
             matches(r"[0-9a-f]{64}", stamp.get("inputSignature")), "missing or stale source stamp")
        if field == "syncedAt":
            need(stamp.get("staticAssets") is True, "missing runtime assets")
        files[name] = digest(dist / name, 4096)
    need(obj(dist/"build-info.json", 32768).get("commit") == PRODUCT, "wrong built commit")
    files["build-info.json"] = digest(dist/"build-info.json", 32768)
    index = read(dist/"control-ui/index.html", 4 * 1024**2)
    html = Entrypoint()
    html.feed(index.decode("utf-8"))
    html.close()
    need(1 <= len(html.modules) <= 8 and len(set(html.modules)) == len(html.modules), "missing or ambiguous UI modules")
    files["control-ui/index.html"] = hashlib.sha256(index).hexdigest()
    for module in html.modules:
        files["control-ui/" + module] = digest(dist/"control-ui"/module)

    # Hash the cached original bytes; installed package files are not the archive input.
    worker_inputs = {}
    for target, pin in (
        ("darwin-arm64", "edPKuNmB2NUZLNrjo9gSkTaRV7YRoITuFxyBjIyNxrdFG+RIcMmYL5gbMgzxo9pm+glQqjy2adNh8UATtXdlIg=="),
        ("darwin-x64", "etFIpuq+QkshgbqNxUEztyZQfH8y36BAXVuFY+eEvMerpiEguBaTGpHZudryiOIwPluQMgFYfcC2xYs44z4dIQ=="),
    ):
        sri = "sha512-" + pin
        suffix = hashlib.sha256(sri.encode("ascii")).hexdigest()
        archive = root / "app/.artifacts/worker-native-assets" / f"{target}-0.29.1-{suffix}.tgz"
        with checked_file(archive, 32 * 1024**2) as stream:
            need(hashlib.file_digest(stream, "sha512").digest() == base64.b64decode(pin, validate=True),
                 "wrong worker native archive")
        worker_inputs[f"@openclaw/fs-safe-{target}@0.29.1"] = sri

    now = time.monotonic_ns() // 1_000_000
    deadline = os.environ["DEADLINE"]
    need(matches(r"[0-9]{10}", deadline), "invalid deadline")
    dispatch_left = int(deadline) * 1000 - time.time_ns() // 1_000_000
    prep_left = mono[3] + 840_000 - now
    need(int(os.environ["STOP_MS"]) == mono[3] + 840_000 and now >= mono[7] and
         prep_left > 0 and dispatch_left > 60_000, "preparation or dispatch budget expired")
    stages = dict(nodePull=mono[1]-mono[0], playwrightPull=mono[2]-mono[1], pullsTotal=mono[2]-mono[0],
                  source=mono[4]-mono[3], dependencySetup=mono[5]-mono[4], integrity=mono[6]-mono[5],
                  offlineTotal=mono[7]-mono[6], browser=times[2]-times[1], runtimeBuild=times[4]-times[3],
                  outputVerification=now-mono[7], preparationTotal=now-mono[3])
    result = dict(profile=PROFILE, qualification="preparation-only", harness=sha, signedParent=PARENT,
                  prerequisiteRun="52862523074", prerequisiteArtifact="18287136988",
                  prerequisiteZipSha256="014b59bfcb0c3d7c7428b9eba08523b97e2e41db463c22dc5ed2ab4759b7bb60",
                  workerNativeArchives=worker_inputs,
                  host={"kind":host[0], "os":host[1], "arch":host[2], "distribution":host[3],
                        "client":host[4], "pullOption":host[5], "imageCopyRetries":0},
                  run=run, attempt=1, product=PRODUCT, tree=TREE, images=images,
                  tools={"node":build["node"], "pnpm":build["pnpm"], "playwright":browser["playwright"],
                         "chromium":browser["chromium"], "chromiumRevision":browser["revision"],
                         "chromiumExecutableSha256":browser["executableSha256"]},
                  chromiumLaunchedAndClosed=True, buildProfile="runtime", networkAtQualification="none",
                  cpus=2, memoryGiB=6, outputsSha256=files, uiModules=html.modules, elapsedMs=stages,
                  remainingMs={"preparation":prep_left, "dispatch":dispatch_left})
    payload = (json.dumps(result, separators=(",", ":"), allow_nan=False) + "\n").encode("ascii")
    need(len(payload) <= 8192, "receipt exceeds 8 KiB")
    with (root/"build-receipt.json").open("xb") as dest:
        dest.write(payload)

SUITE="ui/src/e2e/responses-phases.real-gateway.e2e.test.ts"
TITLE="preserves phased commentary and the complete final across a real chat reload."

def fp(s):
    return dict(length=len(s),sha=hashlib.sha256(s.encode("utf-8")).hexdigest())

def wire_id(s):
    return (matches(r"[1-9][0-9]{0,15}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",s)
            and int(s.partition(":")[0])<2**53)


def case_diagnostics(data):
    d=obj(data/"diagnostic.json",2048)
    need(set(d)=={"summaries","unassignedDecision"} and d["unassignedDecision"] in (None,"route-order"),"diagnostic shape")
    slots=d["summaries"];need(type(slots) is list and len(slots)==2,"two diagnostic slots")
    flags=set("composerAttempt composerSubmitted wireRequest wireIdValid ackMatch providerArrival providerFinished terminalSeen terminalMatch settled storageRead storageJoined historyRequest historyResponse historyJoined domBefore domAfter".split())
    reasons=set("route-order json model-stream role-parts framing authored-prompt-mismatch carrier-shape carrier-lookup-error carrier-zero carrier-multiple accepted".split())
    for v,s in zip(("control","phased"),slots,strict=True):
        need(type(s) is dict and set(s)=={"variant","state","decision","facts","read","firstFailure"} and s["variant"]==v and
             s["state"] in ("not-started","started") and (s["decision"] is None or s["decision"] in reasons),"diagnostic slot")
        for field in ("read","firstFailure"):
            tr=s[field]
            if tr is None:continue
            need(type(tr) is dict and set(tr)=={"method","scope","cursor","outer","nested","kind","check"} and
                 tr["method"] in ("chat.history","chat.startup","sessions.messages.subscribe") and
                 tr["scope"] in ("direct-key","subscription-key","short-ref","wrong-key","missing") and type(tr["cursor"]) is bool and
                 all(tr[k] is None or type(tr[k]) is bool for k in ("outer","nested")) and
                 tr["kind"] in ("unknown","delta","reset","window","references","other") and
                 (tr["check"] is None or tr["check"] in "request-scope outer nested kind response-scope partial cursor base delta-row delta-order delta-conflict revision ref-index material user answer conflict malformed owner".split()) and
                 (field!="firstFailure" or tr["check"] is not None),"read diagnostic")
        x=s["facts"]
        need(type(x) is dict and set(x)==flags and all(val is None or type(val) is bool for val in x.values()),"diagnostic facts")
        need((s["state"]!="not-started" or (s["decision"] is None and all(val is None for val in x.values()))) and
             (s["decision"] is None or x["providerArrival"] is True) and
             (x["providerFinished"] is not True or s["decision"]=="accepted") and
             (x["ackMatch"] is None or x["wireIdValid"] is True),"diagnostic consistency")
    return d


def trial(status):
    root=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/PROFILE
    data=root/"trial";build=obj(root/"build-receipt.json",8192)
    need(build["profile"]==PROFILE and build["signedParent"]==PARENT and build["harness"]==os.environ["GITHUB_SHA"] and
         build["product"]==PRODUCT and build["tree"]==TREE and build["run"]==os.environ["GITHUB_RUN_ID"] and
         build["attempt"]==1 and build["networkAtQualification"]=="none","build")
    answer="".join("folio %03d amber." % i for i in range(256))
    need(len(answer)==4096,"expected length")
    result=dict(profile=PROFILE,suite=SUITE,title=TITLE,harness=build["harness"],parent=PARENT,run=build["run"],attempt=1,
                product=PRODUCT,tree=TREE,final=fp(answer),outcome="inconclusive",cases=[],caseDiagnostics=[dict(variant=v,state="unknown") for v in ("control","phased")],
                buildReceiptSha256=digest(root/"build-receipt.json",8192),priorRun="52890551071",prepRun="52862523074",
                priorAuthStopTwo=dict(run="52900165361",head=PARENT,attempt=1,failedAuthJob="163772754826",
                                      skippedTrialJob="163772943977",terminalJobs=19,artifacts=0),
                priorAuthStop=dict(run="52899434068",head="a40f3da1c2407fb49c6d8508f2d4555026164656",attempt=1,failedAuthJob="163770349666",
                                   skippedTrialJob="163770412479",terminalJobs=19,artifacts=0),
                priorPhaseSecond=dict(run="52896783700",head="079f6bc3fd8f7814f4d6fb4c9fa2b685038151bb",attempt=1,jobs=["163761746765","163761895750"],artifact="18302510376",
                                      sha256="f0a202168ef40cfa55862bfbccfae7fd33d2fae1d5778f790054a82f001c3411"),
                priorPhaseTrial=dict(run="52894887332",head="3b0bba0426c698305b7ee068877cbf45b0a087a8",attempt=1,jobs=["163755572797","163755743587"],
                                     artifact="18300439475",sha256="46c79b3ee42ee36a5055017187111cc077fdac9d2eb3752fc31bc03beb8ed8dd"))
    boundary="selection"
    def eq(a,b):return json.dumps(a,sort_keys=True,allow_nan=False)==json.dumps(b,sort_keys=True,allow_nan=False)
    def ident(x):return matches(r"[A-Za-z0-9_-]{1,100}",x)
    def capped(x,n):return type(x) is int and 0<=x<=n
    def fingerprint(t):return type(t) is dict and set(t)=={"length","sha"} and capped(t["length"],16384) and matches(r"[a-f0-9]{64}",t["sha"])
    def safe_row(x):
        return (type(x) is dict and set(x)=={"entry","saved","segment","item","replacement","length","sha"} and ident(x["entry"]) and
                type(x["saved"]) is bool and type(x["segment"]) is bool and
                (x["item"] is None or x["item"]=="other" or matches(r"msg_(?:control|phased)_[0-2]",x["item"])) and
                (x["replacement"] is None or fingerprint(x["replacement"])) and fingerprint({"length":x["length"],"sha":x["sha"]}))
    def independent(c,v):
        # Diagnostic projections only. A missing sibling observation or a missing second
        # case does not erase one already observed, and these summaries cannot award a grade.
        o=dict(variant=v,storage=None,history=None,before=None,after=None)
        if type(c) is not dict or c.get("variant")!=v:return o
        disk=c.get("disk")
        if (type(disk) is dict and ident(disk.get("user")) and ident(disk.get("assistant")) and
            type(disk.get("blocks")) is list and 0<len(disk["blocks"])<=3 and
            all(type(b) is dict and set(b)=={"id","phase","length","sha"} and matches(r"msg_(?:control|phased)_[0-2]",b["id"]) and
                b["phase"] in ("commentary","final_answer") and fingerprint({"length":b["length"],"sha":b["sha"]}) for b in disk["blocks"])):
            o["storage"]=[disk["user"],disk["assistant"],[[b["id"],b["phase"],b["length"],b["sha"]] for b in disk["blocks"]]]
        h=c.get("history")
        if (type(h) is dict and h.get("kind") in ("delta","window") and wire_id(h.get("request")) and ident(h.get("sid")) and
            ident(h.get("user")) and type(h.get("rows")) is list and len(h["rows"])<=6 and all(safe_row(x) for x in h["rows"])):
            o["history"]=[h["kind"],h["request"],h["sid"],h["user"],[[x["entry"],x["item"],x["segment"],x["length"],x["sha"],
                [x["replacement"]["length"],x["replacement"]["sha"]] if x["replacement"] else None] for x in h["rows"]]]
        for label in ("before","after"):
            s=c.get(label)
            if (type(s) is dict and s.get("user") is True and s.get("expanded") is True and type(s.get("ordered")) is bool and
                type(s.get("occurrences")) is list and len(s["occurrences"])==3 and all(capped(x,7) for x in s["occurrences"]) and
                type(s.get("rows")) is list and len(s["rows"])<=6 and
                all(type(x) is dict and type(x.get("saved")) is bool and fingerprint(x.get("text")) for x in s["rows"]) and
                capped(s.get("frames"),120) and s["frames"]>=8 and capped(s.get("stableMs"),10000) and s["stableMs"]>=1500):
                o[label]=[s["occurrences"],s["ordered"],s["frames"],s["stableMs"],[[x["saved"],x["text"]["length"],x["text"]["sha"]] for x in s["rows"]]]
        return o
    def row_proof(role,entry,segment,item,length,sha,replacement):
        return hashlib.sha256(json.dumps([role,entry,segment,item,length,sha,replacement],separators=(",",":")).encode("ascii")).hexdigest()
    try:
        need(read(data/"entry",8)==b"1\n","entry")
        # Diagnostics may survive a timeout without a usable case or reporter. Never grade them.
        try:
            diags=case_diagnostics(data);result["caseDiagnostics"]=diags["summaries"];result["unassignedProvider"]=diags["unassignedDecision"]
        except (OSError,KeyError,TypeError,ValueError,IndexError,AttributeError,RecursionError):
            diags=None
        report=obj(data/"vitest.json",1_000_000);suite,=report["testResults"];test,=suite["assertionResults"]
        need(report["numTotalTests"]==1 and report["numPendingTests"]==report["numTodoTests"]==0 and
             eq(test.get("retryCount",0),0) and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[] and
             test["fullName"]==test["title"]==TITLE,"selector")
        passed=(status==0 and test["status"]==suite["status"]=="passed" and report["success"] is True and
                report["numPassedTests"]==1 and report["numFailedTests"]==report["numFailedTestSuites"]==0 and test["failureMessages"]==[])
        failed=(status==1 and test["status"]==suite["status"]=="failed" and report["success"] is False and
                report["numFailedTests"]==report["numFailedTestSuites"]==1 and report["numPassedTests"]==0)
        need(passed or failed,"one result");result["reportSha256"]=digest(data/"vitest.json",1_000_000)
        boundary="case-diagnostics";need(diags is not None,"invalid case diagnostics")
        boundary="observation";d=obj(data/"case.json",8192)
        if d.get("stage") in ("setup","clean-chat","send","storage","before","reload","after","observed"):result["lastStage"]=d["stage"]
        cs=d.get("cases");need(type(cs) is list and len(cs)<=2,"case count")
        result["observations"]=[independent(cs[i] if i<len(cs) else None,v) for i,v in enumerate(("control","phased"))]
        need(d["finished"] is True and d["stage"]=="observed" and eq(d["requests"],2) and d["unexpected"] is False and
             type(d["cases"]) is list and len(d["cases"])==2,"complete trial")
        previous=0;ids=set()
        for i,(v,c) in enumerate(zip(("control","phased"),d["cases"],strict=True)):
            texts=([] if i==0 else ["Counting the violet spindles.","A silver ledger is open."])+[answer]
            parts=[dict(id="msg_%s_%d"%(v,k),phase="commentary" if k<len(texts)-1 else "final_answer",**fp(s)) for k,s in enumerate(texts)]
            boundary=v+"-storage"
            need(c["variant"]==v and eq([c["sends"],c["reloads"]],[1,1]) and all(c[k] is True for k in ("clean","fresh","valid")) and
                 eq(c["provider"],dict(request=i+1,completed=1,blocks=parts,finished=True)),"one response to send")
            disk=c["disk"];h=c["history"];send=c["send"]
            need(set(send)=={"request","source"} and wire_id(send["request"]) and ident(send["source"]) and
                 set(disk)=={"at","user","assistant","blocks"} and eq(disk["blocks"],parts) and
                 ident(disk["assistant"]) and ident(disk["user"]) and disk["assistant"]!=disk["user"] and ident(c["sid"]) and
                 set(h)=={"method","request","sid","user","at","rows","kind","scope","binding"} and h["sid"]==c["sid"] and h["user"]==disk["user"] and
                 wire_id(h["request"]) and h["method"] in ("chat.history","chat.startup","sessions.messages.subscribe"),"record join")
            for x in [*send.values(),c["sid"],h["request"]]:need(x not in ids,"distinct turns");ids.add(x)
            stamps=[disk["at"],c["before"]["at"],c["reloadedAt"],h["at"]]+([c["after"]["at"]] if c["after"] is not None else [])
            need(all(number(n) for n in stamps) and previous<stamps[0] and all(x<y for x,y in zip(stamps,stamps[1:])),"order");previous=stamps[-1]
            expectedRows=[dict(entry=disk["assistant"],saved=True,segment=b["phase"]=="commentary",item=b["id"] if b["phase"]=="commentary" else None,
                               replacement=fp(s) if b["phase"]=="commentary" else None,**fp(s)) for b,s in zip(parts,texts)]
            boundary=v+"-history"
            need(type(h["rows"]) is list and len(h["rows"])<=6,"history bound")
            for x in h["rows"]:
                need(type(x) is dict and set(x)==set(expectedRows[0]) and ident(x["entry"]) and type(x["segment"]) is bool and
                     x["saved"] is (x["entry"]==disk["assistant"]) and x["item"] in ([None,"other"]+[b["id"] for b in parts]) and
                     (x["replacement"] is None or fingerprint(x["replacement"])) and fingerprint({"length":x["length"],"sha":x["sha"]}),"projected row")
            need(h["scope"] in (("subscription-key",) if h["method"]=="sessions.messages.subscribe" else
                 ("direct-key","short-ref") if h["method"]=="chat.startup" else ("direct-key",)),"request scope")
            b=h["binding"]
            if b is None:need(h["kind"]=="window","materialized window")
            else:
                need(type(b) is dict and set(b)=={"at","requestAt","sid","mode","requested","base","next","proofs","refs"} and b["sid"]==h["sid"] and
                     all(number(b[k]) for k in ("at","requestAt")) and b["at"]<b["requestAt"]<h["at"] and c["reloadedAt"]<b["requestAt"] and
                     (b["mode"]=="wire-revision" or (c.get("sameScope") is True and type(c.get("scopeTags")) is list and len(c["scopeTags"])==2 and
                      matches(r"[0-9a-f]{64}",c["scopeTags"][0]) and c["scopeTags"][0]==c["scopeTags"][1])) and matches(r"[0-9a-f]{64}",b["requested"]) and
                     b["base"]==b["requested"] and h["rows"] and any(x["saved"] for x in h["rows"]),"scoped cache binding")
                need((b["mode"]=="cursor" and h["kind"]=="delta" and h["scope"]!="short-ref" and matches(r"[0-9a-f]{64}",b["next"])) or
                     (b["mode"] in ("wire-revision","snapshot-revision") and h["kind"]=="window" and b["next"] is None),"response binding type")
                proofs=b["proofs"];refs=b["refs"];need(type(proofs) is list and len(proofs)<=7 and all(matches(r"[0-9a-f]{64}",x) for x in proofs) and
                     type(refs) is list and len(refs)==1+len(h["rows"]),"base row mapping")
                user=fp("Read the "+v+" folio.");joined=[row_proof("user",h["user"],False,None,user["length"],user["sha"],None)]
                joined.extend(row_proof("assistant",x["entry"],x["segment"],x["item"],x["length"],x["sha"],
                    x["replacement"]["sha"] if x["replacement"] else None) for x in h["rows"])
                need(all(i is None or (type(i) is int and 0<=i<len(proofs) and joined[k]==proofs[i]) for k,i in enumerate(refs)),"row proof")
                if b["mode"]=="cursor":
                    need(eq(refs,list(range(len(proofs)))+[None]*(len(joined)-len(proofs))),"delta did not preserve its base")
                else:need(any(i is not None for i in refs),"numeric ref absent")
            views=[];matches_view=[]
            for label in ("before","after"):
                view=c[label]
                if label=="after" and view is None:
                    views.append(None);matches_view.append(False);continue
                need(type(view) is dict and set(view)==({"at","user","expanded","mount","ordered","occurrences","rows","frames","stableMs"} | ({"joinedFrames","joinedMs"} if label=="after" else set())) and
                     view["user"] is view["expanded"] is True and type(view["ordered"]) is bool and
                     type(view["occurrences"]) is list and len(view["occurrences"])==3 and all(capped(x,7) for x in view["occurrences"]) and
                     type(view["frames"]) is int and 8<=view["frames"]<=120 and type(view["stableMs"]) is int and 1500<=view["stableMs"]<=10000 and
                     type(view["rows"]) is list and len(view["rows"])<=6 and all(type(x) is dict and set(x)=={"saved","text"} and type(x["saved"]) is bool and
                         fingerprint(x["text"]) for x in view["rows"]),"stable visible evidence")
                if label=="after":need(capped(view["joinedFrames"],view["frames"]) and view["joinedFrames"]>=8 and
                                      capped(view["joinedMs"],view["stableMs"]) and view["joinedMs"]>=1500,"post-join stable DOM")
                m=view["mount"]
                if m is not None:
                    need(type(m) is dict and set(m)=={"indices","uniqueKeys","header64","total64","viewport","scrollExtent","sizes64","open","work"} and
                         type(m["indices"]) is list and 1<=len(m["indices"])<=12 and eq(m["indices"],list(range(len(m["indices"])))) and
                         eq(m["uniqueKeys"],len(m["indices"])) and capped(m["header64"],1600*64) and capped(m["viewport"],1600) and m["viewport"]>0 and
                         capped(m["scrollExtent"],m["viewport"]+1) and m["viewport"]<=m["scrollExtent"] and
                         0<m["total64"]<=(m["viewport"]+1)*64 and
                         type(m["total64"]) is int and type(m["sizes64"]) is list and len(m["sizes64"])==len(m["indices"]) and
                         all(capped(x,1601*64) and x>0 for x in m["sizes64"]) and
                         abs(m["total64"]-m["header64"]-sum(m["sizes64"]))<=64 and
                         capped(m["work"],4) and 1<=m["work"] and eq(m["open"],m["work"]),"complete mounted range and open Work")
                views.append(view)
                matches_view.append(eq([x["text"] for x in view["rows"]],[fp(s) for s in texts]) and
                                    eq(view["occurrences"],[0,0,1] if i==0 else [1,1,1]) and (not i or view["ordered"]))
            history_ok=eq(h["rows"],expectedRows)
            need(all(diags["summaries"][i]["facts"][k] is True for k in ("wireIdValid","ackMatch","providerFinished","settled","terminalMatch","storageJoined","historyJoined","domBefore")),"missing case witness")
            result["cases"].append(dict(variant=v,sid=c["sid"],send=send,disk=disk,history=h,
                                        scopeTag=(c["scopeTags"][0] if b and b["mode"]!="wire-revision" else None),
                                        reloadedAt=c["reloadedAt"],before=views[0],after=views[1],
                                        oneReload=True,oneSend=True,completedOutput=c["provider"]))
            if v=="control":need(history_ok and all(matches_view),"control mismatch");continue
            if not history_ok:
                # Require a materialized response positively joined to the saved record.
                if failed and b is None and any(x["saved"] for x in h["rows"]):result["outcome"]="history-mismatch"
            elif not all(matches_view):
                boundary="phased-render"
                after=views[1]
                if after is None:continue
                occ=after["occurrences"]
                # Absence alone can reflect virtualization. Require a positive witness: wrong/duplicate
                # mounted text or order, corroborated in the active thread, after a correct live view.
                wrong_final=occ[2]==0 and any(x["saved"] and x["text"]["length"] and x["text"] not in [fp(t) for t in texts] for x in after["rows"])
                wrong_order=all(n==1 for n in occ) and not after["ordered"]
                duplicate=any(occ[k]>1 and sum(x["text"]==fp(texts[k]) for x in after["rows"])>1 for k in range(3))
                first_note_only=(after["mount"] is not None and eq(occ,[1,0,0]) and
                                 eq([row["text"] for row in after["rows"]],[fp(texts[0])]))
                if failed and matches_view[0] and not matches_view[1] and (first_note_only or wrong_final or wrong_order or duplicate):result["outcome"]="ui-mismatch"
            elif passed:
                boundary="complete";result["outcome"]="pass"
    except (OSError,KeyError,TypeError,ValueError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=boundary
    need(int(os.environ["DEADLINE"])*1000-time.time_ns()//1_000_000>60_000 and time.monotonic_ns()//1_000_000<int(os.environ["STOP_MS"]),"expired")
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    if len(result["cases"])==2:result.pop("observations",None) # both full witnesses already included
    elif "observations" in result:result["cases"]=[] # incomplete: keep both independent projections
    payload=encode()
    if len(payload)>8192:
        # Reversibly intern repeated fingerprints in the public receipt. Indices reference
        # this receipt's table; scalar lengths, row/item identities and causal order remain.
        table=[];indices={}
        def pack(x):
            if type(x) is str and matches(r"[0-9a-f]{64}",x):
                if x not in indices:indices[x]=len(table);table.append(x)
                return {"hashIndex":indices[x]}
            if type(x) is list:return [pack(i) for i in x]
            if type(x) is dict:return {k:pack(i) for k,i in x.items()}
            return x
        for k in ("cases","observations"):
            if k in result:result[k]=pack(result[k])
        result["hashTable"]=table;payload=encode()
    if len(payload)>8192:
        # Never publish a verdict stripped of its witnesses; keep only bounded diagnostic progress.
        result.update(cases=[],outcome="inconclusive",boundary="receipt-bound");result.pop("hashTable",None);
        result["observations"]=[independent(c,v) for c,v in zip(d.get("cases",[]),("control","phased"))];payload=encode()
    need(len(payload)<=8192,"receipt bound")
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21 if result["outcome"]=="inconclusive" else 20)

if __name__=="__main__":
    if len(sys.argv)==1:verify()
    else:trial(int(sys.argv[1]))
