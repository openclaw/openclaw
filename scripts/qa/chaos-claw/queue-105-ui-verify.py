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
PARENT = "a83ad020fc26565a748abf361d64c0cf2551016a"
PROVIDER_FAILED_HEAD = "0345a79751a935883d4d43bdf9cda2c8a221589f"
FIRST_UI_HEAD = "8e784d8505b27a41d9e8710346e109ee520359e4"
OFFLINE_FAILED_HEAD = "9149b1eade6e8beae301877cd46876670113d533"
PULL_FAILED_HEAD = "00b69c7e2dfa05466b4094343930d78979d29782"
AUTH_FAILED_HEAD = "1777a6ae914d5d7cbdd6ae06f0f674229701475c"
SUCCESS_HEAD = "4790f598207023473594334e672c242fb3ecbe05"
PRODUCT = "7808d4e5a1b5f158fd25c47f1f180d9e5078bc14"
TREE = "f6c04aa0004e68fcb8882119a07141dd41ef94b6"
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


SUITE = "ui/src/e2e/queue-105-ui-recovery.real-gateway.e2e.test.ts"
TITLE = "recovers one Gateway-queued answer from saved history in a fresh recipient tab."
KEY = "agent:main:queue-105-ui-recovery"
UUID = r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}"


def provider_diagnostic(p):
    # This projection is for attribution, not recovery grading. No bodies, arbitrary strings or IDs.
    need(type(p) is dict and set(p)=={"arrivals","amberReleased","amberFinished","blueFinished","blueWait",
                                      "wireFailure","providerError","slots"},"provider projection")
    arrivals=p["arrivals"]
    need(arrivals is None or (type(arrivals) is int and 0<=arrivals<=3),"provider count")
    need(all(type(p[k]) is bool for k in ("amberReleased","amberFinished","blueFinished","wireFailure")) and
         (p["providerError"] is None or type(p["providerError"]) is bool) and
         p["blueWait"] in ("not-started","waiting","control-stopped","expired","returned"),"provider boundaries")
    enums={
        "arrival":"before-amber-release after-release-before-finish after-amber-finish",
        "decision":"pending-body pending-classification rejected-kind out-of-order prior-rejection accepted",
        "kind":"pending amber blue label completion-check repeated-amber repeated-blue ambiguous unknown",
        "method":"GET POST HEAD OPTIONS other",
        "route":"responses responses-subpath models model-detail chat-completions completions embeddings other",
        "body":"unread empty object other-json read-or-json-error","input":"unread array string absent other",
        "tailRole":"unread absent user assistant developer system tool other","lastUser":"unread none tail earlier",
        "content":"unread string other empty input-text mixed","lastUserCard":"unread multiple amber blue none",
        "earlierUserCard":"unread both amber blue none",
    }
    flags={"stream","modelMatches","messages","labelHint","completionHint","runtimeHint"}
    slots=p["slots"]
    need(type(slots) is list and len(slots)==min(2,arrivals or 0),"provider slots")
    for i,s in enumerate(slots):
        need(type(s) is dict and set(s)==set(enums)|flags|{"exactPost","stockSuffix"} and
             type(s["exactPost"]) is bool and type(s["stockSuffix"]) is bool and
             all(s[k] is None or type(s[k]) is bool for k in flags) and
             all(s[k] in values.split() for k,values in enums.items()),"provider slot projection")
        if s["stockSuffix"]:
            need(i==1 and slots[0]["kind"]=="amber" and slots[0]["decision"]=="accepted" and s["kind"]=="blue" and
                 s["decision"]=="accepted" and s["arrival"]=="after-amber-finish" and s["exactPost"] and
                 s["stream"] is True and s["modelMatches"] is True and s["runtimeHint"] is True and
                 s["labelHint"] is False and s["completionHint"] is False and s["lastUserCard"]=="none" and
                 s["earlierUserCard"]=="both" and s["tailRole"]=="user" and s["lastUser"]=="tail" and
                 s["content"]=="input-text","stock suffix evidence")


def fresh_diagnostic(f):
    def count(v):return type(v) is int and 0<=v<=8
    need(type(f) is dict and set(f)=={"history","startup","subscription","frame","viewer","wire"} and count(f["wire"]),"fresh observations")
    v=f["viewer"];need(type(v) is dict and set(v)=={"account","distinct","route","navigations"} and count(v["navigations"]) and
                        all(v[k] is None or type(v[k]) is bool for k in ("account","distinct","route")),"fresh viewer")
    for method in ("history","startup","subscription"):
        m=f[method];need(type(m) is dict and set(m)=={"sent","received","shape"} and count(m["sent"]) and count(m["received"]) and m["received"]<=m["sent"],"fresh correlated counts")
        s=m["shape"]
        if not m["received"]:
            need(s is None,"unobserved fresh response");continue
        enums={"scope":"exact-key short-id unmatched","query":"omitted not-blue blue invalid",
               "page":"error no-payload reset delta no-messages full","receipts":"conflict consumed absent no-source",
               "userKey":"absent match conflict","answerRun":"absent match conflict"}
        nums={"user","answer","prompt","text"};flags={"key","sid","refs","ordered","pair"}
        need(type(s) is dict and set(s)==set(enums)|nums|flags and all(s[k] in v.split() for k,v in enums.items()) and
             all(count(s[k]) for k in nums) and all(type(s[k]) is bool for k in flags),"fresh response shape")
        if s["pair"]:
            need((s["scope"]=="exact-key" or (s["scope"]=="short-id" and method=="startup")) and
                 s["query"]!="invalid" and s["page"]=="full" and s["key"] and s["sid"] and not s["refs"] and s["ordered"] and
                 all(s[k]==1 for k in nums) and s["receipts"]!="conflict" and (s["query"]!="blue" or s["receipts"]=="consumed") and
                 s["userKey"]!="conflict" and s["answerRun"]!="conflict","fresh source identity")
    r=f["frame"];nums={"samples","dom","peak","last","stable"};flags={"loss","reversed","dropped","orderUnknown","everOrdered","user","answer"}
    phases=("none","fresh-route","fresh-ready","fresh-identity","fresh-natural-read","fresh-render","final-screen")
    need(type(r) is dict and set(r)=={"state","gap","gapAt","sampleAt"}|nums|flags and r["state"] in ("unobserved","unavailable","wrong-document","sampled") and
         r["gap"] in ("none","missing","closed","context-destroyed","page-reference","evaluate","snapshot-size","serialization","shape","document","sampler","continuity") and
         r["gapAt"] in phases and r["sampleAt"] in phases and (r["gap"]=="none")== (r["gapAt"]=="none") and
         phases.index(r["gapAt"])<=phases.index(r["sampleAt"]) and
         (r["state"] not in ("unavailable","wrong-document") or r["gap"]!="none") and
         all(count(r[k]) for k in nums) and all(type(r[k]) is bool for k in flags) and r["last"]<=r["peak"],"fresh screen summary")


def diagnostic(data):
    p=obj(data/"progress.json",4096)
    need(set(p)=={"waiting","lastStage","beforeTeardown","counts","checks","account","reads","provider","fresh"} and type(p["beforeTeardown"]) is bool,"progress fields")
    need(p["waiting"] in "entry provider-listen gateway-start browser-connect browser-context sender-tab pairing session-create sender-route sender-ready sender-bundle sender-bind original-tab original-route original-ready original-bundle original-composer account-match original-natural-read amber-fill amber-send amber-ack-held blue-send blue-ack admission-read original-close original-closed blue-provider held-history held-storage blue-final source-settlement settled-history settled-storage fresh-tab fresh-observer fresh-route fresh-ready fresh-bundle fresh-identity fresh-natural-read fresh-render final-history final-storage fresh-final-frames final-screen final-sender final-fresh".split() and
         p["lastStage"] in "setup provider-listening gateway-started browser-connected admitted recipient-closed committed-before-reopen render-observed recovered".split(),"progress boundary")
    need(all(type(p[k]) is dict for k in ("checks","counts","reads","account")),"progress objects")
    def cap(v):return type(v) is int and 0<=v<=8
    def tri(v):return v is None or type(v) is bool
    need(set(p["counts"])==set("bootstrapSockets bootstrapClosed savedSockets boundClosed boundReplaced senderSends originalSends freshSends admissionReads".split()) and all(map(cap,p["counts"].values())),"bounded counts")
    need(set(p["checks"])==set("paired createKey createSession senderRoute originalRoute senderHello senderWireHello senderHelloMatch originalHello bootstrapDistinct senderBound senderAccount originalAccount sameAccount distinctConnections originalNatural amberSend amberAck amberHeld blueSend blueFollowup blueAck blueRpcAck historyKey historySession historyMessages receipt row sameRead heldAtAdmission".split()) and all(map(tri,p["checks"].values())),"match facts")
    need(set(p["account"])=={"sender","original"} and all(x in ("unknown","absent","self-user","hello-viewer") for x in p["account"].values()),"account source")
    need(set(p["reads"])=={"startup","history","subscription"},"history methods")
    for r in p["reads"].values():
        need(type(r) is dict and set(r)=={"requests","responses","requestKind","correlated","requestKey","ok","key","session","messages"} and
             r["requestKind"] in ("unseen","exact-key","short-id","unmatched") and
             cap(r["requests"]) and cap(r["responses"]) and r["responses"]<=r["requests"] and
             all(tri(v) for k,v in r.items() if k not in ("requests","responses","requestKind")),"correlated response shape")
    provider_diagnostic(p["provider"]);fresh_diagnostic(p["fresh"])
    return p


def trial(status):
    root=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/PROFILE
    data=root/"trial"
    build=obj(root/"build-receipt.json",8192)
    need(build["harness"]==os.environ["GITHUB_SHA"] and build["product"]==PRODUCT and build["tree"]==TREE and
         build["run"]==os.environ["GITHUB_RUN_ID"] and build["attempt"]==1,"build binding")
    result=dict(profile=PROFILE,case="fresh-tab-history-recovery",suite=SUITE,title=TITLE,signedParent=PARENT,
                harness=build["harness"],product=PRODUCT,tree=TREE,run=build["run"],attempt=1,
                priorRun="52876054317",priorHead="4ac8376837015e3c54b381b2c39dd4b637e496b7",priorArtifact="18292977369",
                priorSamplerRun="52888705763",
                recoveryManagerAttempt=dict(run="52886206569",head="b0151e1adbcb3a78fa324d925e575eb10f643e4e",attempt=1,jobs=["163726908766","163727031985"],
                                            artifact="18298205741",sha256="5a72dab2ecc901e57aff2eaf72b2fe1ca0b42cd91839bade11e4f96d3c377bb7"),
                recoveryThirdAttempt=dict(run="52884131985",head="958ab76cac2d7eba52b3709c331dda9b75bbbe3a",attempt=1,jobs=["163719875098","163719985690"],
                                          artifact="18297260425",sha256="e8411296aef137c75895ac1cf85cd03412d3e8933c2046528ae85114d8fbe769"),
                recoverySecondAttempt=dict(run="52882095507",head="bbccf46651d2fb45e04b17a01c9ad1be0623b686",attempt=1,jobs=["163713069851","163713172540"],
                                           artifact="18296275997",sha256="eceda11f0f3744e8fc23aaedd9028d67c47405720b59467e3a724eb53aae271f"),
                recoveryAttempt=dict(run="52879634238",head="48e2b47c0ac1bd4e90fe535f26777b650951870a",attempt=1,jobs=["163704917261","163705014705"],
                                     artifact="18293744282",sha256="5acce4e3114112cfd3201d34c9f317d411e504f50db2094ecffb545ef8ae1213"),
                priorZipSha256="2fe5344bd17b46f98717d030a24fd1277b9c9df95787a6707ff364b19cdd666a",
                buildReceiptSha256=digest(root/"build-receipt.json",8192),outputHashes=build["outputsSha256"],
                outcome="inconclusive")
    stage="selected-test"
    def ident(v):return matches(r"[a-zA-Z0-9_.:-]{1,128}",v)
    def small(v,cap=1_000_000):return type(v) is int and 0<=v<=cap
    def equal(a,b):return json.dumps(a,sort_keys=True,allow_nan=False)==json.dumps(b,sort_keys=True,allow_nan=False)
    try:
        need(read(data/"entry",8)==b"1\n","exclusive entry")
        # An interrupted selected test may leave only its exclusive entry and progress.
        # Publish only the closed diagnostic schema; it cannot prove selection or recovery.
        try:
            progress=diagnostic(data);result.update(diagnostic=progress,lastStage=progress["lastStage"])
        except (OSError,KeyError,TypeError,ValueError,IndexError,RecursionError):
            progress=None
        report=obj(data/"vitest.json",1_000_000)
        suite,=report["testResults"];case,=suite["assertionResults"]
        need(suite["name"]=="/workspace/"+SUITE and case["title"]==case["fullName"]==TITLE and case["ancestorTitles"]==[] and
             equal(case.get("retryCount",0),0) and report["numTotalTests"]==1 and
             report["numPendingTests"]==report["numTodoTests"]==0 and case["status"] in ("passed","failed"),"selection")
        result["reportSha256"]=digest(data/"vitest.json",1_000_000)
        stage="progress-record"
        need(progress is not None,"no valid progress")
        stage="case-record"
        d=obj(data/"case.json",8192)
        need(progress["beforeTeardown"] is True and progress["lastStage"]==d["stage"],"unsealed snapshot")
        stage="admission-unconfirmed"
        checks=progress["checks"];counts=progress["counts"]
        need(all(v is True for v in checks.values()) and counts["bootstrapSockets"]>=1 and counts["savedSockets"]==1 and
             counts["boundClosed"]==counts["boundReplaced"]==counts["originalSends"]==counts["freshSends"]==0 and
             counts["senderSends"]==2 and counts["admissionReads"]>=1 and
             all(x in ("self-user","hello-viewer") for x in progress["account"].values()) and
             any(r["responses"]>0 and ((r["requestKind"]=="exact-key" and r["requestKey"] is True) or
                  (name=="startup" and r["requestKind"]=="short-id" and r["requestKey"] is None)) and
                 all(r[k] is True for k in ("correlated","ok","key","session","messages"))
                 for name,r in progress["reads"].items()),"incomplete admission diagnostics")
        amber,blue=d["amber"],d["second"];ad=d["admission"]
        for i,s in enumerate((amber,blue)):
            need(set(s)=={"turn","source","submitted","requestId","at"} and matches(UUID,s["source"]) and
                 s["source"]==s["submitted"] and ident(s["requestId"]) and s["turn"]==i and number(s["at"]),"ordinary send")
        need(d["key"]==KEY and matches(UUID,d["sid"]) and d["blue"]==blue["source"] and
             len({amber["source"],blue["source"],amber["requestId"],blue["requestId"]})==4,"scope")
        src=d["blue"]
        need(equal(ad["receipt"],{"source":src,"state":"pending","queued":True}) and
             ident(ad["row"]["id"]) and equal(ad["row"],{"id":ad["row"]["id"],"source":src,"state":"queued","queued":True,"promptMatch":True})
             and set(ad)=={"at","receipt","row"} and number(ad["at"]) and number(d["initialReadAt"]) and d["initialReadAt"]<amber["at"]<blue["at"]<ad["at"],"admission join")
        result.update(sessionId=d["sid"],initialReadAt=d["initialReadAt"],sends=[amber,blue],admission=ad)
        stage="recipient-absent"
        need(equal(d["closedEvidence"],{"pageClosed":True,"closeEvent":True,"senderAlone":True}) and
             d["senderOnlyWhileAbsent"] is True and d["settledStatus"]=="ok","absence")
        need(equal(d["kinds"],["amber","blue"]) and equal(d["method"],[True,True]) and
             equal(d["model"],[True,True]) and equal(d["stream"],[True,True]) and
             d["providerMismatch"] is False and d["wireIntact"] is True,"provider or observation")
        fa,fb=d["finishes"];closed,ra,rb,bound=d["closedAt"],d["releaseAmber"],d["releaseBlue"],d["checkedAt"]
        need(all(number(n) for n in (fa,fb,closed,ra,rb,bound)) and ad["at"]<closed<ra<fa<rb<fb<bound and
             equal([d["heldHistoryAnswers"],d["heldStoreAnswers"]],[0,0]),"gate order")
        fs=d["terminals"]
        need(len(fs)==2 and {f["source"] for f in fs}=={src,amber["source"]},"terminal count")
        for f in fs:
            need(set(f)=={"source","at","state","body","session"} and f["state"]=="final" and f["session"] is True and
                 f["body"] in ("inline-answer","lifecycle-only") and number(f["at"]) and
                 (fb if f["source"]==src else fa)<f["at"]<bound,"early or unmatched final")
        stage="committed-before-open"
        row=d["diskPair"]
        need(set(row)=={"source","user","answer"} and ident(row["user"]) and ident(row["answer"]) and
             row["user"]!=row["answer"] and row["source"]==src and equal(row,d["wirePair"]) and
             equal(d["consumed"],{"source":src,"user":row["user"]}),"saved rows")
        result.update(closedAt=closed,releases=[ra,rb],finishes=[fa,fb],finals=fs,committed=row,consumed=d["consumed"],checkedAt=bound)
        stage="natural-history"
        n=d["natural"];conns=[d[k] for k in ("sender","original","fresh")]
        need(matches(r"[a-f0-9]{64}",d["freshAccount"]) and d["originalAccount"]==d["freshAccount"]==d["senderAccount"] and
             all(matches(UUID,c) for c in conns) and len(set(conns))==3 and d["sameAccount"] is True and
             d["newTab"] is True and d["oldClosed"] is True and equal(d["navigations"],1),"fresh connection/document")
        probe=progress["fresh"]; method={"chat.history":"history","chat.startup":"startup","sessions.messages.subscribe":"subscription"}[n["method"]]
        need(set(n)=={"method","requestId","sessionKey","sessionId","user","answer","shape","at","observedMs"} and n["sessionKey"]==KEY and n["sessionId"]==d["sid"] and
             n["shape"]["pair"] is True and equal(n["shape"],probe[method]["shape"]) and probe["wire"]==0 and
             equal(probe["viewer"],{"account":True,"distinct":True,"route":True,"navigations":1}) and
             n["method"] in ("chat.startup","chat.history","sessions.messages.subscribe") and ident(n["requestId"]) and
             n["user"]==row["user"] and n["answer"]==row["answer"] and all(number(d[k]) for k in ("openedAt","endAt")) and number(n["at"]) and
             bound<d["openedAt"]<n["at"]<d["endAt"] and equal(d["sends"],{"sender":2,"original":0,"fresh":0}) and
             equal(d["liveBlueOnFresh"],0) and equal(row,d["finalHistory"]) and equal(row,d["finalStorage"]),"recovery join")
        stage="rendered-history"
        s=d["render"];counters="frames domBlueCount peak last drops duplicates reversed stable unknownOrder".split()
        need(set(s)==set(counters)|{"firstBlueMs","wrongOrder","lost","everMatched","userId","answerId"} and
             all(small(s[k]) for k in counters) and s["lost"] is False and type(s["everMatched"]) is bool and
             number(n["observedMs"]) and number(s["firstBlueMs"]) and s["firstBlueMs"]>n["observedMs"] and
             0<s["frames"] and max(s["stable"],s["drops"],s["duplicates"],s["reversed"],s["unknownOrder"])<=s["frames"] and
             s["last"]<=s["peak"] and all(v=="" or ident(v) for v in (s["userId"],s["answerId"])),"bounded frame evidence")
        order=s["wrongOrder"]
        need(isinstance(order,list) and ((len(order)==4 and len(set(order))==4 and all(small(x) for x in order) and
             not (order[0]<order[1] and order[0]<order[2] and order[1]<order[3] and order[2]<order[3]))
             if s["reversed"] else not order),"frame order witness")
        frame=probe["frame"]
        need(frame["gap"]==frame["gapAt"]=="none" and frame["sampleAt"]=="final-screen" and frame["state"]=="sampled" and
             all(frame[k]==min(8,s[v]) for k,v in
             (("samples","frames"),("dom","domBlueCount"),("peak","peak"),("last","last"),("stable","stable"))) and
             frame["loss"]==s["lost"] and frame["reversed"]==(s["reversed"]>0) and frame["dropped"]==(s["drops"]>0) and
             frame["orderUnknown"]==(s["unknownOrder"]>0) and frame["everOrdered"]==s["everMatched"] and
             frame["user"]==(s["userId"]==row["user"]) and frame["answer"]==(s["answerId"]==row["answer"]),"final sampled frame")
        result.update(distinctConnections=len(set(conns)),newTab=True,sameAccount=True,openedAt=d["openedAt"],naturalHistory={k:v for k,v in n.items() if k!="shape"},
                      sendsByTab=d["sends"],liveBlueOnFresh=0,frameObservation=s,endAt=d["endAt"])
        passed=status==0 and report["success"] is True and report["numPassedTests"]==1 and report["numFailedTests"]==report["numFailedTestSuites"]==0 and case["status"]==suite["status"]=="passed" and not case["failureMessages"]
        if passed:
            need(d["complete"] is True and d["stage"]=="recovered" and s["domBlueCount"]==s["peak"]==s["last"]==1 and s["stable"]>=3 and
                 s["duplicates"]==s["drops"]==s["reversed"]==s["unknownOrder"]==0 and s["everMatched"] is True and
                 s["userId"]==row["user"] and s["answerId"]==row["answer"],"render join")
            result["outcome"]="pass"
        elif status==1 and d["complete"] is False and d["stage"]=="render-observed" and case["status"]==suite["status"]=="failed" and report["success"] is False and report["numFailedTests"]==1:
            if (s["duplicates"] and s["peak"]>1) or s["reversed"]:result["outcome"]="fail"
    except (OSError,KeyError,TypeError,ValueError,IndexError,RecursionError):
        pass
    result["boundary"]=stage
    need(int(os.environ["DEADLINE"])*1000-time.time_ns()//1_000_000>60_000 and
         time.monotonic_ns()//1_000_000<int(os.environ["STOP_MS"]),"expired")
    payload=(json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    need(len(payload)<=8192,"oversized recovery receipt")
    with (root/"receipt.json").open("xb") as dest:dest.write(payload)
    if result["outcome"]!="pass":raise SystemExit(20 if result["outcome"]=="fail" else 21)


if __name__=="__main__":
    if len(sys.argv)==1: verify()
    else: trial(int(sys.argv[1]))
