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

PROFILE = "queue-105-ui"
PARENT = "8831d8706e2b721cba2a8dd68119feba599f4ac8"
PROVIDER_FAILED_HEAD = "0345a79751a935883d4d43bdf9cda2c8a221589f"
FIRST_UI_HEAD = "8e784d8505b27a41d9e8710346e109ee520359e4"
OFFLINE_FAILED_HEAD = "9149b1eade6e8beae301877cd46876670113d533"
PULL_FAILED_HEAD = "00b69c7e2dfa05466b4094343930d78979d29782"
AUTH_FAILED_HEAD = "1777a6ae914d5d7cbdd6ae06f0f674229701475c"
SUCCESS_HEAD = "4790f598207023473594334e672c242fb3ecbe05"
PRODUCT = "e3e3448b41cb37f3276c3c12ae83ae0d5aa19543"
TREE = "b3d759eab16f29a4698c2098b3cac7931df2dba4"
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


SUITE = "ui/src/e2e/queue-105-ui.real-gateway.e2e.test.ts"
TITLE = "shows one Gateway-queued followup answer without refreshing the recipient."
KEY = "agent:main:queue-105-ui"
UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"
def identical(a,b):
    return json.dumps(a,sort_keys=True,allow_nan=False)==json.dumps(b,sort_keys=True,allow_nan=False)

def exit_diagnostics(data, result):
    # Independent of reporter and grading evidence; never promote an outcome here.
    stages=("entry provider-listening gateway-started browser-connected sender-paired session-created served-ui-verified "
            "observers-ready amber-submitted amber-control blue-accepted public-admission-read admission-verified "
            "amber-released second-provider-count blue-provider-control held-history-read held-storage-read held-frame "
            "blue-released settled storage-joined final-reads pass").split()
    def tri(v): return v if type(v) is bool else None
    def count(v,cap): return v if type(v) is int and 0<=v<=cap else None
    def token(v): return matches(r"[a-zA-Z0-9_.:-]{1,128}",v)
    snapshot=obj(data/"diagnostic.json",4096)
    d=snapshot["snapshot"];need(isinstance(d,dict),"missing snapshot")
    stage=d.get("stage")
    need(stage in stages,"unknown diagnostic stage")
    flags=("blueFollowup blueRequestMatch blueSubmittedMatch blueAcceptedMatch blueSessionMatch historySessionMatch "
           "pendingReceipt queuedUserRow admissionAmberHeld amberFinished secondProviderArrived bluePromptMatch providerError "
           "viewerReplaced viewerClosed viewerDecodeError viewerNavigated sameProviderSession providerMismatch "
           "writerSame readerSame amberReleased blueReleased").split()
    out={k:tri(d.get(k)) for k in flags}
    kinds=d.get("providerKinds")
    allowed={"pending","amber","blue","label","completion-check","repeated-amber","repeated-blue","ambiguous","unknown"}
    out["providerKinds"]=kinds if isinstance(kinds,list) and len(kinds)<=3 and all(type(k) is str and k in allowed for k in kinds) else None
    # Project only fixed categories and nullable booleans, never caller-controlled fields.
    http=d.get("providerHttp")
    categories={
        "method":"GET POST HEAD OPTIONS other", "route":"responses responses-subpath models model-detail chat-completions completions embeddings other",
        "body":"unread empty read-or-json-error object other-json", "input":"unread absent string array other",
        "tailRole":"unread absent user assistant developer system tool other",
        "tailType":"unread absent message function_call function_call_output reasoning other",
        "lastUser":"unread none tail earlier", "content":"unread string empty input-text mixed other",
        "lastUserCard":"unread none amber blue multiple", "earlierUserCard":"unread none amber blue both",
    }
    bits=("exactPost","query","jsonContentType","acceptsSse","messages","stream","modelMatches","continuation","labelHint","completionHint","runtimeHint")
    def public_shape(h):
        if not isinstance(h,dict) or any(type(h.get(k)) is not str or h[k] not in vals.split() for k,vals in categories.items()):return None
        if type(h.get("exactPost")) is not bool or type(h.get("query")) is not bool:return None
        if h["exactPost"] and (h["method"]!="POST" or h["route"]!="responses" or h["query"]):return None
        return {**{k:h[k] for k in categories}, **{k:tri(h.get(k)) for k in bits}, "itemCount":count(h.get("itemCount"),32)}
    shapes=[public_shape(h) for h in http] if type(http) is list and len(http)<=2 else None
    out["providerHttp"]=shapes if shapes is not None and all(h is not None for h in shapes) else None
    for phase in ("senderPreArm","senderPostArm"):
        sock=d.get(phase)
        out[phase]={k:count(sock.get(k),8) for k in ("opened","replaced","closed","decodeErrors")} if type(sock) is dict else None
    out["stage"]=stage
    wait=d.get("providerWait");out["providerWait"]=wait if wait in ("not-started","pending","ok","timeout","error") else None
    for k in ("heldHistory","heldStorage"):
        status=d.get(k);out[k]=status if status in ("not-started","pending","ok","error") else None
    for k,cap in (("providerRequests",3),("admissionProviderCount",3),("admissionTerminalCount",9)):
        out[k]=count(d.get(k),cap)
    doc=d.get("doc") if isinstance(d.get("doc"),dict) else {}
    out["document"]={k:tri(doc.get(k)) for k in ("visible","everHidden","pageHidden","panePresent","paneMissing")}
    out["document"].update({k:count(doc.get(k),1_000_000) for k in ("frames","maxGapMs")})
    result["diagnostics"]=out
    q=snapshot.get("proof")
    if not isinstance(q,dict): return
    a,b,row=q["amber"],q["second"],q["admission"]
    blue=q["blue"]
    need(q["key"]==KEY and all(matches(UUID,q[k]) for k in ("sid","writer","reader","blue")) and
         q["writer"]!=q["reader"] and matches(UUID,a["source"]) and b["source"]==blue and
         a["source"]==a["submitted"] and b["source"]==b["submitted"] and identical([a["prompt"],b["prompt"]],[0,1]) and
         token(a["requestId"]) and token(b["requestId"]) and len({a["source"],blue,a["requestId"],b["requestId"]})==4 and
         all(number(i) for i in (a["at"],b["at"],row["at"])) and a["at"]<b["at"]<row["at"],"unverified send diagnostics")
    need(row["source"]==row["rowSource"]==blue and row["state"]=="pending" and row["rowState"]=="queued" and
         row["queued"] is row["rowQueued"] is row["promptMatch"] is True and token(row["row"]) and
         all(out[k] is True for k in ("historySessionMatch","pendingReceipt","queuedUserRow","admissionAmberHeld")) and
         out["admissionProviderCount"]==1 and out["admissionTerminalCount"]==0,"unverified admission diagnostics")
    result["verifiedAdmission"]=dict(key=KEY,sessionId=q["sid"],reader=q["reader"],writer=q["writer"],
        amber={"requestId":a["requestId"],"source":a["source"]},blue={"requestId":b["requestId"],"source":blue},
        receipt={"source":row["source"],"state":"pending","queued":True},
        pendingUser={"id":row["row"],"source":row["rowSource"],"state":"queued","queued":True,"promptMatch":True},
        amberHeld=True,providerCount=1,terminalCount=0)

def trial(status):
    root=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/PROFILE
    data=root/"trial"
    build=obj(root/"build-receipt.json",8192)
    need(build["harness"]==os.environ["GITHUB_SHA"] and build["product"]==PRODUCT and build["tree"]==TREE and
         build["run"]==os.environ["GITHUB_RUN_ID"] and build["attempt"]==1,"build binding")
    result=dict(profile=PROFILE,harness=build["harness"],run=build["run"],attempt=1,product=PRODUCT,tree=TREE,
                signedParent=PARENT,prerequisiteRun=build["prerequisiteRun"],prerequisiteZipSha256=build["prerequisiteZipSha256"],
                buildReceiptSha256=digest(root/"build-receipt.json",8192),outputHashes=build["outputsSha256"],
                suite=SUITE,title=TITLE,outcome="inconclusive",reason="incomplete-observation")
    result.update(priorUiRun="52866515432",priorUiHead=FIRST_UI_HEAD,priorUiArtifact="18288843353",
                  priorIdentityRun="52869712531",priorIdentityHead=PROVIDER_FAILED_HEAD,priorIdentityArtifact="18291395226",
                  priorShapeRun="52873429278",priorShapeHead=PARENT,priorShapeArtifact="18291802708",
                  priorShapeZipSha256="2105dde39d00494566153dc706c7d39f9c33ab3ce3c3a6881d1e792c5b21c4da",
                  priorIdentityZipSha256="8e602ab6810c1f395ebe7df5e76aeb3cc66d1ca66fb9b59be3e6d6cd8f3052e6",
                  priorUiZipSha256="7f78fe55c959335bdb341729920570dcba395639bdf60cd9ba2f0cab39c9a489",diagnostics=None)
    try:
        exit_diagnostics(data,result)
    except (OSError,ValueError,KeyError,TypeError,IndexError,RecursionError):
        pass
    diagnostic_admission=result.pop("verifiedAdmission",None)
    check="selection-or-case-evidence"
    try:
        need(read(data/"entry",8)==b"1\n","exclusive entry")
        report=obj(data/"vitest.json",1_000_000)
        suite,=report["testResults"]; case,=suite["assertionResults"]
        need(suite["name"]=="/workspace/"+SUITE and case["title"]==case["fullName"]==TITLE and case["ancestorTitles"]==[] and
             case.get("retryCount",0)==0 and report["numTotalTests"]==1 and report["numPendingTests"]==report["numTodoTests"]==0,"selection")
        if diagnostic_admission is not None and case["status"] in ("passed","failed"):
            result["verifiedAdmission"]=diagnostic_admission
        d=obj(data/"case.json",8192)
        check="admission-or-send-evidence"
        result["reportSha256"]=digest(data/"vitest.json",1_000_000)
        for k in ("writer","reader","sid","blue"):need(matches(UUID,d[k]),"identity")
        blue=d["blue"]; a,b=d["amber"],d["second"]
        for i,s in enumerate((a,b)):
            need(matches(r"[a-zA-Z0-9_.:-]{1,128}",s["requestId"]) and matches(UUID,s["source"]) and
                 s["source"]==s["submitted"] and s["prompt"]==i and number(s["at"]),"send")
        need(len({a["requestId"],b["requestId"],a["source"],blue})==4 and b["source"]==blue and
             d["writer"]!=d["reader"] and d["key"]==KEY,"independent source")
        ad=d["admission"]
        need(d["admitted"] is True and matches(r"[a-zA-Z0-9_.:-]{1,128}",ad["row"]) and
             ad["source"]==ad["rowSource"]==blue and ad["queued"] is ad["rowQueued"] is True and
             ad["state"]=="pending" and ad["rowState"]=="queued" and ad["prompt"]=="Read the blue card." and
             a["at"]<b["at"]<ad["at"],"public admission")
        result.setdefault("verifiedAdmission", dict(key=KEY,sessionId=d["sid"],reader=d["reader"],writer=d["writer"],
            amber={"requestId":a["requestId"],"source":a["source"]},blue={"requestId":b["requestId"],"source":blue},
            receipt={"source":ad["source"],"state":"pending","queued":True},
            pendingUser={"id":ad["row"],"source":ad["rowSource"],"state":"queued","queued":True,"promptMatch":True}))
        def select(obj, keys):
            return {k:obj[k] for k in keys.split()}
        def n(x):
            return type(x) is int and 0 <= x < 2**53
        def token(x):
            return matches(r"[a-zA-Z0-9_.:-]{1,128}",x)
        def summary(screen):
            out=select(screen,"samples early peak drops beforeUser last users stableFrames firstSeenMs firstAmberFrame firstBlueFrame tieAmberIndex tieBlueIndex blueFrames orderUnknown reversedFrame reversedUserPos reversedAnswerPos mutationBatches mutationPeak mutationGaps")
            need(all(n(x) for x in out.values()) and screen["lost"] is False and out["samples"]>0,"incomplete frame samples")
            frames=out["samples"]; af=out["firstAmberFrame"]; bf=out["firstBlueFrame"]
            ai,bi=out["tieAmberIndex"],out["tieBlueIndex"]
            need(max(af,bf,out["stableFrames"],out["drops"],out["beforeUser"])<=frames and
                 max(out["early"],out["last"])<=out["peak"] and bool(bf)==bool(out["peak"])==bool(out["firstSeenMs"]) and
                 (ai>0 and bi>0 and ai!=bi if bf and af==bf else ai==bi==0),"inconsistent frame record")
            blue_frames,unknown=out["blueFrames"],out["orderUnknown"]
            rev,up,ap=out["reversedFrame"],out["reversedUserPos"],out["reversedAnswerPos"]
            need(unknown<=blue_frames<=frames and bool(blue_frames)==bool(bf) and
                 out["beforeUser"]<=blue_frames-unknown and
                 (blue_frames>unknown)==("orderUserId" in screen) and
                 ((0<bf<=rev<=frames and 0<ap<up) if out["beforeUser"] else rev==up==ap==0),
                 "unbound DOM order sample")
            for k in ("userId","answerId","orderUserId"):
                if k in screen:
                    need(token(screen[k]),"invalid rendered identity")
                    out[k]=screen[k]
            return dict(out,lost=False)
        def ordered(s):
            af,bf=s["firstAmberFrame"],s["firstBlueFrame"]
            return 0<af<bf or (0<af==bf and 0<s["tieAmberIndex"]<s["tieBlueIndex"])
        def user_order_known(s,stored):
            return (s["users"]==1 and s.get("userId")==stored["user"] and s["orderUnknown"]==0 and
                    (not s["blueFrames"] or s.get("orderUserId")==stored["user"]))
        def row(j):
            need(set(j)=={"source","user","answer"} and j["source"]==blue and
                 token(j["user"]) and token(j["answer"]) and j["user"]!=j["answer"],"invalid row identity")
            return j
        def frames_from(x):
            frames=x["terminals"]
            need(type(frames) is list and len(frames)<=8,"terminal count")
            out=[]
            for f in frames:
                need(token(f["source"]) and f["key"] in (KEY,"wrong") and f["state"] in ("final","error","aborted") and
                     f["body"] in ("lifecycle-only","Blue card read.","Amber card read.","wrong") and number(f["at"]) and
                     (not out or f["at"]>out[-1]["at"]),"invalid terminal sample")
                out.append(select(f,"at key source state body"))
            return out
        ad=select(ad,"source state queued row rowSource rowState rowQueued prompt at")
        ad.pop("prompt");ad["promptMatch"]=True
        a,b=[select(x,"source requestId submitted prompt at") for x in (a,b)]
        need(number(ad["at"]),"invalid admission clock")
        phase=d.get("phase")
        if phase in ("fixture","admission","settlement","reconciliation","user-order"):
            result["phase"]=phase
        reasons=("early-terminal","early-answer","early-bubble","committed-row-mismatch","consumption-mismatch",
                 "storage-join","rendered-reply","terminal-mismatch","unstable-row","provider-terminal")
        reason=d.get("failure")
        if reason in reasons: result["candidateReason"]=reason
        if phase=="user-order" and d["outcome"]=="inconclusive":
            check="unobserved-user-order"
            screen=summary(d["screen"]); stored=row(d["sj"])
            need(not user_order_known(screen,stored),"unexpected ordering diagnostic")
            result["orderDiagnostic"]=dict(expectedUser=stored["user"],sample=screen)
        else:
            check="observation-continuity"
        c=select(d["continuity"],"writerNow readerNow wireIntact documentIntact frames")
        need(c["writerNow"]==d["writer"] and c["readerNow"]==d["reader"] and c["wireIntact"] is True and
             c["documentIntact"] is True and number(c["frames"]),"unverified continuity")
        if d["outcome"] in ("pass","fail"):
            check="provider-identity"
            pd=result.get("diagnostics") or {}
            kinds=pd.get("providerKinds")
            need(pd.get("providerMismatch") is False and
                 (kinds==["amber","blue"] or (d["outcome"]=="fail" and kinds==["amber"])) and
                 len(kinds)==pd["providerRequests"],"unqualified provider requests")
            shapes=pd.get("providerHttp")
            need(type(shapes) is list and len(shapes)==len(kinds) and all(
                 h["exactPost"] is True and h["body"]=="object" and h["stream"] is True and h["modelMatches"] is True
                 for h in shapes),"unqualified provider transport")
        if d["outcome"]=="fail":
            check="failure-witness"
            need(status==1 and case["status"]==suite["status"]=="failed" and report["success"] is False and
                 report["numFailedTests"]==1 and report["numPassedTests"]==0 and reason in reasons,"failed selection")
            x=d["witness"]
            at,ra,rb,ms=x["at"],x["releaseAmber"],x["releaseBlue"],x["releaseMs"]
            calls=x["calls"]; fa,fb=x["finishes"]
            need(number(at) and at>ad["at"] and all(n(i) and i<at for i in (ra,rb,fa,fb)) and n(ms) and
                 identical(calls,[0] if len(calls)==1 else [0,1]) and
                 (not ra or ad["at"]<ra) and (not fa or 0<ra<fa) and (len(calls)==1 or ra>0) and
                 (not rb or (len(calls)==2 and 0<fa<rb)) and bool(rb)==bool(ms) and (not fb or 0<rb<fb),"invalid provider gates")
            frames=frames_from(x);need(all(f["at"]<at for f in frames),"invalid failure order")
            diag=dict(at=at,amberRelease=ra,blueRelease=rb,blueReleaseMs=ms,providerFinish=[fa,fb],providerPrompts=calls)
            sources=(a["source"],blue)
            settled=bool(fb and d.get("wait")=="ok" and number(d.get("settledAt")) and fb<d["settledAt"]<at)
            def end_fence():
                need(settled and number(d.get("fenceAt")) and d["settledAt"]<d["fenceAt"]<at and
                     n(d.get("reconcileMs")),"incomplete reconciliation fence")
                diag.update(wait=d["wait"],settledAt=d["settledAt"],fenceAt=d["fenceAt"],reconcileMs=d["reconcileMs"])
            contradiction=False
            if reason in ("early-terminal","provider-terminal","terminal-mismatch"):
                diag["terminals"]=frames
                if reason=="early-terminal":
                    contradiction=any(f["source"] in sources and f["key"]==KEY and
                        (not (fa,fb)[sources.index(f["source"])] or f["at"]<(fa,fb)[sources.index(f["source"])]) for f in frames)
                elif reason=="provider-terminal":
                    contradiction=any(f["key"]==KEY and f["source"]==blue and f["state"] in ("error","aborted") for f in frames)
                else:
                    need(settled and summary(d["screen"])["samples"]<=c["frames"],"missing terminal observation fence")
                    end_fence();diag.update(framesAtFence=d["screen"]["samples"])
                    contradiction=len(frames)!=2 or {f["source"] for f in frames}!=set(sources) or any(
                        f["key"]!=KEY or f["state"]!="final" or f["at"]<(fa,fb)[sources.index(f["source"])] or
                        f["body"] not in ("lifecycle-only",("Amber card read.","Blue card read.")[sources.index(f["source"])]) for f in frames)
            elif reason=="early-answer":
                counts=select(x,"historyCount storageCount historyBlue storageBlue")
                need(all(n(i) for i in counts.values()) and counts["historyBlue"]<=counts["historyCount"] and
                     counts["storageBlue"]<=counts["storageCount"],"invalid held row counts")
                diag.update(counts);contradiction=bool(not rb and (counts["historyBlue"] or counts["storageBlue"]))
            elif reason=="early-bubble":
                held=summary(d["held"]);diag["held"]=held
                contradiction=not rb and held["samples"]<=c["frames"] and held["early"]>0
            elif reason=="rendered-reply":
                held=summary(d["held"]); screen=summary(d["screen"])
                stored=row(d["sj"])
                need(settled and held["early"]==held["peak"]==0 and held["samples"]<screen["samples"]<=c["frames"] and
                     all(identical(row(d[k]),stored) for k in ("hj","endH","endS")),"missing settled rendering fence")
                end_fence();diag.update(held=held,screen=screen,committed=stored)
                # Never turn a mutation-only transition, a missing control, or too few stable frames into a defect.
                known=user_order_known(screen,stored)
                contradiction=bool(screen["early"] or screen["peak"]>1 or screen["drops"] or
                    (screen["firstBlueFrame"] and (screen["firstSeenMs"]<ms or not ordered(screen))) or
                    (known and (screen["beforeUser"] or (d["reconcileMs"]>=15_000 and screen["firstAmberFrame"] and
                     (screen["last"]!=1 or screen.get("answerId")!=stored["answer"])))))
            else:
                need(settled,"missing settled storage fence")
                diag.update(wait=d["wait"],settledAt=d["settledAt"])
                if reason in ("committed-row-mismatch","consumption-mismatch"):
                    source=x["read"]
                    need(source in [p+"-"+q for p in ("settled","final","end") for q in ("history","storage")],"unbound reader")
                    diag["read"]=source
                if reason=="committed-row-mismatch":
                    counts=select(x,"users owned text rowCount userAt ownedAt textAt inputKey")
                    size=counts["rowCount"];need(n(size),"invalid row total")
                    for k,idx in (("users","userAt"),("owned","ownedAt"),("text","textAt")):
                        need(n(counts[k]) and counts[k]<=size and type(counts[idx]) is int and
                             (0<=counts[idx]<size if counts[k] else counts[idx]==-1),"invalid stored index")
                    need(token(counts["inputKey"]) if counts["users"]==1 else counts["inputKey"] is None,"unbound input key")
                    diag.update(counts)
                    contradiction=any(counts[k]!=1 for k in ("users","owned","text")) or counts["ownedAt"]!=counts["textAt"] or counts["userAt"]>=counts["ownedAt"] or counts["inputKey"]!=blue+":user"
                elif reason=="consumption-mismatch":
                    need(source.endswith("-history") and n(x["receipts"]) and token(x["user"]),"invalid consumption")
                    diag.update(receipts=x["receipts"],user=x["user"]);contradiction=x["receipts"]!=1
                    if not contradiction:
                        need(token(x["receiptSource"]) and x["receiptState"] in ("consumed","other") and
                             (token(x["consumedId"]) if x["receiptState"]=="consumed" else x["consumedId"] is None),"invalid receipt identity")
                        diag.update(select(x,"receiptSource receiptState consumedId"))
                        contradiction=x["receiptSource"]!=blue or x["receiptState"]!="consumed" or x["consumedId"]!=x["user"]
                elif reason=="storage-join":
                    diag.update(hj=row(x["hj"]),sj=row(x["sj"]))
                    contradiction=not identical(diag["hj"],diag["sj"])
                elif reason=="unstable-row":
                    diag.update({k:row(d[k]) for k in ("sj","endH","endS","finalH","finalS")})
                    contradiction=any(not identical(diag[k],diag["sj"]) for k in ("endH","endS","finalH","finalS"))
            check="no-witnessed-contradiction"
            need(contradiction,"no witnessed contradiction")
            result.update(outcome="fail",reason=reason,connections=[d["reader"],d["writer"]],sessionId=d["sid"],
                          sends=[a,b],source=blue,admission=ad,continuity=c,observed=diag)
        else:
            need(d["outcome"]=="pass" and status==0 and case["status"]==suite["status"]=="passed" and not case["failureMessages"] and
                 c["frames"]>0 and number(d.get("settledAt")) and number(d.get("fenceAt")) and d["settledAt"]<d["fenceAt"] and
                 report["success"] is True and report["numPassedTests"]==1 and report["numFailedTests"]==report["numFailedTestSuites"]==0,"passing report")
            check="pass-evidence"
            s=summary(d["screen"]); held=summary(d["held"])
            need(held["lost"] is False and held["early"]==held["last"]==held["peak"]==0 and ordered(s) and s["lost"] is False and
                 s["early"]==s["drops"]==s["beforeUser"]==0 and s["peak"]==s["last"]==s["users"]==1 and
                 number(d["releaseMs"]) and s["firstSeenMs"]>=d["releaseMs"] and s["stableFrames"]>=3 and c["frames"]>=s["samples"]>held["samples"]>=1,"recipient observation")
            row=d["sj"]
            need(set(row)=={"source","answer","user"} and row["source"]==blue and
                 all(matches(r"[a-zA-Z0-9_.:-]{1,128}",row[k]) for k in ("user","answer")) and row["user"]!=row["answer"] and
                 user_order_known(s,row) and s["answerId"]==row["answer"] and
                 all(identical(d[k],row) for k in ("hj","endH","endS","finalH","finalS")),"storage and UI join")
            finals=d["terminals"]
            need(len(finals)==2 and {f["source"] for f in finals}=={blue,a["source"]} and
                 d["calls"]==[0,1] and d["wait"]=="ok" and ad["at"]<d["finishes"][0]<d["releaseBlue"]<d["finishes"][1],"gates")
            for f in finals:
                i=int(f["source"]==blue)
                need(number(f["at"]) and number(d["finishes"][i]) and f["key"]==KEY and f["state"]=="final" and f["at"]>d["finishes"][i] and
                     f["body"] in ("lifecycle-only",("Amber card read.","Blue card read.")[i]),"final")
            need(len(d["finishes"])==2 and all(number(x) for x in d["finishes"]),"response finishes")
            result.update(outcome="pass",reason="verified",connections=[d["reader"],d["writer"]],sessionId=d["sid"],
                          sends=[a,b],admission=ad,providerFinish=d["finishes"],blueRelease=d["releaseBlue"],
                          terminalVariant=("lifecycle-only" if next(f for f in finals if f["source"]==blue)["body"]=="lifecycle-only" else "inline-answer"),
                          finals=[select(f,"source key state body at") for f in finals],held=held,rendered=s,continuity=c,committed=row,caseSha256=digest(data/"case.json",8192))
    except (OSError,ValueError,KeyError,TypeError,IndexError,RecursionError):
        result.update(outcome="inconclusive",reason=check)
    if result["outcome"]=="inconclusive" and (result.get("diagnostics") or {}).get("providerMismatch") is True:
        pd=result["diagnostics"]; result["reason"]="provider-identity"
        if pd["providerRequests"]==3: result["reason"]="provider-request-overflow"
        else:
            for h in pd.get("providerHttp") or []:
                if not h["exactPost"]: result["reason"]="provider-http-route"; break
                if h["body"] not in ("object","unread"): result["reason"]="provider-json-shape"; break
                if h["body"]=="object" and (h["stream"] is not True or h["modelMatches"] is not True):
                    result["reason"]="provider-model-or-stream"; break
                if h["body"]=="object" and (h["tailRole"]!="user" or h["tailType"] not in ("absent","message")):
                    result["reason"]="provider-input-tail"; break
    if result["outcome"]!="inconclusive":
        result.pop("verifiedAdmission",None)  # Already present with the original verdict witnesses.
    elif result["reason"]=="observation-continuity" and d.get("outcome")=="inconclusive" and not d.get("failure"):
        result["reason"]="incomplete-trial-observation"
    need(int(os.environ["DEADLINE"])*1000-time.time_ns()//1_000_000>60_000 and
         time.monotonic_ns()//1_000_000<int(os.environ["STOP_MS"]),"expired")
    out=(json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    need(len(out)<=8192,"oversized trial receipt")
    with (root/"receipt.json").open("xb") as dest:dest.write(out)
    if result["outcome"]!="pass":raise SystemExit(20 if result["outcome"]=="fail" else 21)

if __name__ == "__main__":
    if len(sys.argv)==1:verify()
    else:trial(int(sys.argv[1]))
