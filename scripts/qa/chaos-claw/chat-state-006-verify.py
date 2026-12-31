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

PROFILE = "chat-state-006"
PARENT = "a987ba055a403cbd9072c3434f2fd44c961ea118"
PRODUCT = "71c5944e9afa102abb64b1d2ec1809d504ef51a4"
TREE = "b262b343f86b8816772ce83ed0b001f5d5070f5f"
STOP = {"head":PARENT,"run":"52975491514","attempt":1,"auth":"164021606195","authStep":2,"trial":"164021686558","trialConclusion":"skipped","terminalJobs":22,"skippedJobs":21,"artifacts":0,"retainedStatus":403,"assessmentSha256":"718a6bea70dcb598f68d9b65deb5dadc47fde3f6d7f63ca4c4e89f4a9bccea79"}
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
                  admissionStop=STOP,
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

SUITE="ui/src/e2e/chat-state-006.real-gateway.e2e.test.ts"
TITLE="dequeues reordered composer rows before a later arrival in a connected chat"
ORDER=["opening","C","A","B","D"]
STAGES={"setup","opening","enqueue","drain","settle","history","complete"}
STOP_CODES={"provider","wire-send","wire-ack","outbox","connection","document"}
def short(s):return hashlib.sha256(s.encode("utf-8")).hexdigest()[:32]
def tags(x,n):
    return type(x) is list and len(x)==n and all(matches(r"[a-f0-9]{32}",v) for v in x) and len(set(x))==n

def grade(c):
    d=c["display"];start=d["initial"];need(tags(start,3),"initial rows")
    a,b,third=start;app=d["append"]
    need(tags(app,4) and d["once"]==[a,third,b] and d["twice"]==[third,a,b] and app[:3]==d["twice"],"visible order")
    need(tags(c["session"],2) and c["noEarly"]=={"sends":1,"providers":1,"finishes":0},"held opening")
    sends=c["sends"];need(type(sends) is list and len(sends)==5 and all(type(s) is list and len(s)==6 for s in sends),"send count")
    reqs=[s[1] for s in sends];runs=[s[2] for s in sends];release=c["releasedAt"];stamps=[s[3] for s in sends]
    need(tags(reqs,5) and tags(runs,5) and [s[0] for s in sends]==ORDER and
         all(s[1]==s[4] and s[2]==s[5] for s in sends),"request/ack")
    need(number(release) and all(number(i) for i in stamps) and stamps==sorted(set(stamps)) and stamps[0]<release<stamps[1],"release order")
    rows=c["outbox"];need(type(rows) is list and len(rows)==4 and all(type(m) is list and len(m)==4 and
         type(m[3]) is int and m[3]==1 for m in rows),"outbox")
    by_id={m[1]:m for m in rows};need(len(by_id)==4 and set(by_id)==set(app),"row set")
    for i,row_id in enumerate(app,1):
        need(by_id[row_id]==[ORDER[i],row_id,runs[i],1] and row_id!=runs[i],"row / sendRunId / wire idempotency key")
    need(c["providers"]==c["finishes"]==ORDER and c["settled"]==runs,"provider and settlement")
    h=c["history"];need(type(h) is list and len(h)==5 and all(type(x) is list and len(x)==8 for x in h),"row count")
    need(tags([v for x in h for v in x[1:3]],10),"committed row identities")
    for i,x in enumerate(h):
        card=ORDER[i];need(x[0]==card and x[3]==runs[i] and x[4]==x[1] and x[5]==runs[i] and
            x[6]==short("Read queue card "+card+".") and x[7]==short("Queue card "+card+" read."),"history join")
    need(c["domEmpty"] is True and c["storageEmpty"] is True and c["observedClean"] is True and c["completed"] is True,"settled empty queue")
    return {k:c[k] for k in ("session","display","noEarly","releasedAt","outbox","sends","providers","finishes","settled","history","domEmpty","storageEmpty","observedClean")}

def trial(status):
    root=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/PROFILE; data=root/"trial"
    build=obj(root/"build-receipt.json",8192)
    need(build["profile"]==PROFILE and build["signedParent"]==PARENT and build["harness"]==os.environ["GITHUB_SHA"] and
         build["product"]==PRODUCT and build["tree"]==TREE and build["run"]==os.environ["GITHUB_RUN_ID"] and
         build["attempt"]==1 and build["networkAtQualification"]=="none","build binding")
    result=dict(profile=PROFILE,suite=SUITE,title=TITLE,validation=build["harness"],parent=PARENT,product=PRODUCT,tree=TREE,
                run=build["run"],attempt=1,outcome="inconclusive",admissionStop=STOP,buildReceiptSha256=digest(root/"build-receipt.json",8192))
    diagnostic=None;boundary="selection"
    try:
        report=obj(data/"vitest.json",1_000_000);suite,=report["testResults"];test,=suite["assertionResults"]
        need(report["numTotalTests"]==1 and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[] and
             test["fullName"]==test["title"]==TITLE and type(test.get("retryCount",0)) is int and test.get("retryCount",0)==0,"selector")
        result["reportSha256"]=digest(data/"vitest.json",1_000_000);boundary="observation"
        c=obj(data/"case.json",7800);need(c["validation"]==build["harness"] and c["run"]==build["run"],"trial binding")
        d=c.get("diagnostic")
        if type(d) is dict:
            diagnostic={}
            if d.get("stage") in STAGES:diagnostic["lastStage"]=d["stage"]
            if d.get("firstStop") in STOP_CODES:diagnostic["firstStop"]=d["firstStop"]
            for k,cap in (("providerCount",9),("sendCount",9),("ackCount",5),("boundRows",4),("storageEvents",999)):
                if type(d.get(k)) is int and 0<=d[k]<=cap:diagnostic[k]=d[k]
        need(status==0 and test["status"]==suite["status"]=="passed" and report["success"] is True and
             report["numPassedTests"]==1 and report["numPendingTests"]==report["numTodoTests"]==0 and
             report["numFailedTests"]==report["numFailedTestSuites"]==0 and not test["failureMessages"],"one pass")
        result["witness"]=grade(c);result["outcome"]="pass";boundary="complete"
    except (OSError,KeyError,TypeError,ValueError,IndexError,AttributeError,RecursionError):pass
    result["boundary"]=boundary
    if diagnostic:result["diagnostic"]=diagnostic
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:
        del result["diagnostic"];payload=encode()
    need(len(payload)<=8192,"receipt bound")
    need(int(os.environ["DEADLINE"])*1000-time.time_ns()//1_000_000>60_000 and time.monotonic_ns()//1_000_000<int(os.environ["STOP_MS"]),"expired")
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":
    if len(sys.argv)==1:verify()
    else:trial(int(sys.argv[1]))
