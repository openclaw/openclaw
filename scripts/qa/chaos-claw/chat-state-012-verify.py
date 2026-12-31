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

PROFILE = "chat-state-012"
PARENT = "70240e01e588eb0e0e9516b86cac3c1cc3545954"
PRODUCT = "d25cacf29b56846ae6f2ace0c219b95ee680a00c"
TREE = "7312360ddb3e597eca7e9738e9862b476c0dd0aa"
PRIOR = {"head":"fe5c24b0ba2322d3dc5a11ef5d00deedbc0314f2","run":"52950893230","attempt":1,"auth":"163940016703","trial":"163940226876","artifact":"18324233055","zipSha256":"1e6a7acff6f38f50495aa16c29f94c2e8cf1deecc1e84b7c85ca39570464b8b0","outcome":"inconclusive"}
FIRST_TRIAL = {"head":"039059ebb043c6d035b2662de4ed9c02a279f273","run":"52966920777","attempt":1,"auth":"163993198135","trial":"163993253663","artifact":"18329999418","zipSha256":"ab0a69a637a1fe32b9462238d7a629a2cb9a9e97c79103c546cd29dd052501f7","outcome":"inconclusive"}
SECOND_TRIAL = {"head":PARENT,"run":"52970772447","attempt":1,"auth":"164005929689","trial":"164005985842","artifact":"18331284100","zipSha256":"674020425282ff60541fc69663f97f4e6bd2a613f9f38b8dfd28dcff2a2d02bc","receiptSha256":"d8f982d846f8e593a92ab1f1c622b4f63689750f6d1f525bfbe68d723ed521b0","outcome":"inconclusive"}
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
                  prerequisiteRun=PRIOR["run"], prerequisiteArtifact=PRIOR["artifact"],
                  prerequisiteZipSha256=PRIOR["zipSha256"],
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

PNG_LEN=69
PNG_HASH="5613ea92b32f3f12ea1327cceaed6c311fd3b070f156c210920b5b828fc19c7b"

SUITE="ui/src/e2e/chat-state-012.real-gateway.e2e.test.ts"
TITLE="rewinds a selected attachment turn while preserving its previous branch"
STAGES=("start","anchor","selected","later","rewind","versions","composer","closing","complete")
TURN_FIELDS = "send png ack arrival route model stream predecessors caption mediaSourceRead mediaSourceKey mediaStoredCaption mediaFact mediaInlineSlot mediaNameUri stagedProjection fullMediaNote imageCount imageBytes carrier finish settlement history".split()
def optional_turns(path,build):
    try:
        raw=obj(path,3072)
        if type(raw) is not dict or set(raw)!={"validation","run","turns"} or (raw["validation"],raw["run"])!=(build["harness"],build["run"]):return None
        turns=raw["turns"]
        if type(turns) is not list or len(turns)!=3:return None
        for turn in turns:
            if type(turn) is not dict or set(turn)!={"started","firstStop","media","runtime","facts"}:return None
            if type(turn["started"]) is not bool or turn["firstStop"] not in [None,*TURN_FIELDS]:return None
            if any(turn[k] not in ("unknown","absent","matched","mismatch") for k in ("media","runtime")):return None
            facts=turn["facts"]
            if type(facts) is not dict or set(facts)!=set(TURN_FIELDS) or not all(x is None or type(x) is bool for x in facts.values()):return None
        return dict(zip(("anchor","selected","later"),turns))
    except (OSError,KeyError,TypeError,ValueError,IndexError,AttributeError,RecursionError):return None

def trial(status):
    root=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/PROFILE
    data=root/"trial"; build=obj(root/"build-receipt.json",8192)
    need(build["profile"]==PROFILE and build["signedParent"]==PARENT and build["harness"]==os.environ["GITHUB_SHA"] and
         build["product"]==PRODUCT and build["tree"]==TREE and build["run"]==os.environ["GITHUB_RUN_ID"] and
         build["attempt"]==1 and build["networkAtQualification"]=="none","build binding")
    result=dict(profile=PROFILE, suite=SUITE, title=TITLE, validation=build["harness"], parent=PARENT, product=PRODUCT,
                tree=TREE, run=build["run"], attempt=1, outcome="inconclusive", prior=PRIOR,firstTrial=FIRST_TRIAL,secondTrial=SECOND_TRIAL,
                buildReceiptSha256=digest(root/"build-receipt.json",8192))
    boundary="selection"
    tag=lambda x:matches(r"[a-f0-9]{64}",x)
    def tags(x,n):
        return type(x) is list and len(x)==n and all(tag(s) for s in x) and len(set(x))==n
    try:
        report=obj(data/"vitest.json",1_000_000)
        suite,=report["testResults"]; test,=suite["assertionResults"]
        need(report["numTotalTests"]==1 and report["numPendingTests"]==report["numTodoTests"]==0 and
             type(test.get("retryCount",0)) is int and test.get("retryCount",0)==0 and suite["name"]=="/workspace/"+SUITE and
             test["ancestorTitles"]==[] and test["fullName"]==test["title"]==TITLE,"selector")
        result["reportSha256"]=digest(data/"vitest.json",1_000_000)
        boundary="observation"; c=obj(data/"case.json",6144)
        need(c.get("stage") in STAGES,"stage")
        result["diagnostic"]={"lastStage":c["stage"]}
        for k in ("sends","requests","finishes","rewinds","forks"):
            if type(c.get(k)) is int and 0<=c[k]<=8:result["diagnostic"][k]=c[k]
        need(status==0 and test["status"]==suite["status"]=="passed" and report["success"] is True and
             report["numPassedTests"]==1 and report["numFailedTests"]==report["numFailedTestSuites"]==0 and not test["failureMessages"],"one pass")
        need(c.get("validation")==build["harness"] and c.get("run")==build["run"],"trial binding")
        need(c["stage"]=="complete" and all(c[k] is True for k in ("admin","clean","sameSession","visible")),"scope")
        need(all(type(c[k]) is int and c[k]==v for k,v in {"sends":3,"requests":3,"finishes":3,"rewinds":1,"forks":0}.items()),"counts")
        need(tags(c["before"],6) and tags(c["acks"],3) and c["selected"]==c["before"][2] and tag(c["session"]),"initial")
        need(tags(c["previous"],6) and tags(c["active"],2) and c["previous"]==c["before"] and
             c["diskActive"]==c["active"]==c["before"][:2],"branches")
        for key,n in [("beforeWireContents",6),("beforeDiskContents",6),("previousContents",6),("activeWireContents",2),("activeContents",2)]:
            need(type(c[key]) is list and len(c[key])==n and all(tag(x) for x in c[key]),"row contents")
        need(c["previousContents"]==c["beforeDiskContents"] and c["activeContents"]==c["beforeDiskContents"][:2] and
             c["activeWireContents"]==c["beforeWireContents"][:2],"content identity")
        need(tag(c["oldLeaf"]) and c["oldLeafRead"]==c["oldLeaf"] and tag(c["newLeaf"]) and c["newLeaf"]!=c["oldLeaf"],"leaves")
        need(c["editor"]==hashlib.sha256(b"Inspect the blue sample.").hexdigest() and
             c["bytes"]=={"length":PNG_LEN,"digest":PNG_HASH},"composer")
        result["witness"]={k:c[k] for k in ("session","acks","before","selected","oldLeaf","oldLeafRead","newLeaf","active","diskActive","previous","beforeWireContents","beforeDiskContents","previousContents","activeContents","activeWireContents","editor","bytes","sameSession","admin","visible","clean")}
        result["outcome"]="pass";boundary="complete"
    except (OSError,KeyError,TypeError,ValueError,IndexError,AttributeError,RecursionError): pass
    result["boundary"]=boundary
    need(int(os.environ["DEADLINE"])*1000-time.time_ns()//1_000_000>60_000 and time.monotonic_ns()//1_000_000<int(os.environ["STOP_MS"]),"expired")
    # Only attach optional diagnostics AFTER grading. No diagnostic may change a verdict.
    turns=optional_turns(data/"turns.json",build)
    if turns is not None:result["turnDiagnostics"]=turns
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "turnDiagnostics" in result:
        del result["turnDiagnostics"];payload=encode()
    need(len(payload)<=8192,"receipt bound")
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)

if __name__=="__main__":
    if len(sys.argv)==1:verify()
    else:trial(int(sys.argv[1]))
