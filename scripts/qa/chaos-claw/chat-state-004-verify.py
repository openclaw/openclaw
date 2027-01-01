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

PROFILE = "chat-state-004"
PARENT = "163e4176d06bb473b4953ace6e27fbcabf22899f"
PRODUCT = "5a1d086c787a3477b745db93dfd378306649767e"
TREE = "2f8d83a6b43a120796f3685826cd4092f43d66fc"
IMAGES = {
    "node": "docker.io/library/node@sha256:a9ccfa0a937cdfbe4d6ffe4ed62802b88bdb2fcaf3d4ab7ac300e6d3f006c70d",
    "pw": "mcr.microsoft.com/playwright@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe",
}


def need(condition, reason="missing observation"):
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


def prep_read(path, cap):
    with checked_file(path, cap) as source:
        raw = source.read(cap + 1)
    need(0 < len(raw) <= cap, "oversized evidence")
    return raw


def prep_obj(path, cap=4096):
    def unique(pairs):
        d = dict(pairs)
        need(len(d) == len(pairs), "duplicate evidence field")
        return d
    value = json.loads(prep_read(path, cap), object_pairs_hook=unique)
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
    host = prep_read(root / "host", 192).decode("ascii").splitlines()
    need(host == ["github-hosted", "Linux", "X64", "ubuntu 26.04", "podman version 5.7.0", "--retry"],
         "unqualified preparation host or pull client")
    images = {}
    for key, pin in IMAGES.items():
        ref, iid, platform = prep_read(root / (key + ".image"), 512).decode("ascii").split()
        need(ref == pin and matches(r"[0-9a-f]{64}", iid) and platform == "linux/amd64", "wrong image")
        if key == "pw":
            need(iid == "4a2f204daed3246485dcb89b1acf670414e59dbd51aa4e8a49471e9eebcf15bd", "wrong amd64 Playwright image config")
        images[key] = {"reference": ref, "id": "sha256:" + iid, "platform": platform}

    labels = "pullStart nodePulled pwPulled prepStart sourceReady dependenciesReady offlineStart offlineEnd".split()
    marks = [line.split() for line in prep_read(root / "times", 1024).decode("ascii").splitlines()]
    need([m[0] for m in marks] == labels and all(len(m) == 3 for m in marks), "missing stage")
    mono = [int(m[1]) for m in marks]
    wall = [int(m[2]) for m in marks]
    need(all(number(n) for n in mono + wall) and mono == sorted(mono) and wall == sorted(wall),
         "invalid stage clock")
    need(0 < mono[2]-mono[0] <= 180_000, "combined image pull cap exceeded")
    browser, build = prep_obj(out / "browser.json"), prep_obj(out / "build.json")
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
        stamp = prep_obj(dist / name)
        need(stamp.get("head") == PRODUCT and stamp.get("inputsClean") is True and
             number(stamp.get(field)) and times[3] <= stamp[field] <= times[4] and
             matches(r"[0-9a-f]{64}", stamp.get("inputSignature")), "missing or stale source stamp")
        if field == "syncedAt":
            need(stamp.get("staticAssets") is True, "missing runtime assets")
        files[name] = digest(dist / name, 4096)
    need(prep_obj(dist/"build-info.json", 32768).get("commit") == PRODUCT, "wrong built commit")
    files["build-info.json"] = digest(dist/"build-info.json", 32768)
    index = prep_read(dist/"control-ui/index.html", 4 * 1024**2)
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
SUITE="ui/src/e2e/chat-state-004.e2e.test.ts"
TITLE="requires a second retry only when the displayed conversation changes"
ANCESTOR="Control UI reviewed outbox retry"
BACKUP=dict(run="53121575940",attempt=1,head="9a7303c8fc99d09bbc95b99fac0f11cb4d4b0558",authorization="164497829740",trial="164497873514",totalJobs=49,skippedJobs=47,artifact="18393833196",zipBytes=1003,zipSha256="f399952f5fffe859b4c03dc3a52cd983f8bbd78a01b9550f9f74a23ecbe31862",receiptSha256="92ec0f8179635b81e3fa234ae12ab67531c00a0339bfafa2554a31bde8370ec6",outcome="pass")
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
def tag(x):return type(x) is str and re.fullmatch(r"[0-9a-f]{64}",x) is not None
def check_observation(o):
    from hashlib import sha256

    def h(s):
        return sha256(s.encode("utf-8")).hexdigest()

    def fields(x, names):
        need(type(x) is dict and set(x) == set(names.split()))

    def integer(x, value):
        need(type(x) is int and x == value)

    def digest(x):
        need(type(x) is str and len(x) == 64 and
             all(c in "0123456789abcdef" for c in x))

    row = "folio-failed-row"
    old = h("00000000-0000-4000-8000-000000000004")
    queued = h("Send the saved amber note.")
    draft = h("Keep the separate violet draft.")
    warning = h("The conversation changed. Check the current branch and try again.")

    def stored(x):
        fields(x, "row run text state id rev leaf")
        need(x == {
            "row": row, "run": old, "text": queued, "state": "failed",
            "id": "folio-original", "rev": "revision-one", "leaf": "leaf-one",
        })

    def review(x, target, loading):
        fields(x, "id rev leaf loading")
        need((x["id"], x["rev"], x["leaf"]) == target)
        need(x["loading"] is loading)

    def click(x, target, loading, settled):
        fields(x, "row review settled rejected")
        need(x["row"] == row and x["settled"] is settled and x["rejected"] is False)
        review(x["review"], target, loading)

    fields(o, "version cases")
    integer(o["version"], 1)
    need(type(o["cases"]) is list and len(o["cases"]) == 2)
    original = ("folio-original", "revision-one", "leaf-one")
    fresh = set()
    for c, mode in zip(o["cases"], ("replacement", "leaf")):
        fields(c, "mode seeded preSends held displayed rejected trusted clicks wireClicks "
                  "refresh draftChanges draft sends wire inline")
        need(c["mode"] == mode and c["refresh"] == "ok")
        stored(c["seeded"])
        integer(c["preSends"], 0)
        click(c["held"], original, True, False)

        replaced = mode == "replacement"
        target = (("folio-replacement", "revision-two", "leaf-two") if replaced else
                  ("folio-original", "revision-one", "leaf-two"))
        review(c["displayed"], target, False)
        n = 2 if replaced else 1
        need(type(c["trusted"]) is list and c["trusted"] == [row] * n)
        need(type(c["clicks"]) is list and len(c["clicks"]) == n)
        need(type(c["inline"]) is list and len(c["inline"]) == n)
        for i, j in enumerate(c["inline"]):
            fields(j, "row bubbleRun storedRun bubbleText storedText")
            need(j["row"] == c["trusted"][i] == c["clicks"][i]["row"] == c["seeded"]["row"])
            need(j["bubbleRun"] == j["storedRun"] == c["seeded"]["run"] == old)
            need(j["bubbleText"] == j["storedText"] == c["seeded"]["text"] == queued)
        click(c["clicks"][0], original, True, True)
        if replaced:
            click(c["clicks"][1], target, False, True)
            rejected = c["rejected"]
            fields(rejected, "stored sends warning draft")
            stored(rejected["stored"])
            need(rejected["stored"] == c["seeded"])
            integer(rejected["sends"], 0)
            need(rejected["warning"] == warning and rejected["draft"] == draft)
        else:
            need(c["rejected"] is None)

        integer(c["sends"], 1)
        need(type(c["wireClicks"]) is list and len(c["wireClicks"]) == 1)
        integer(c["wireClicks"][0], n)
        integer(c["draftChanges"], 0)
        need(c["draft"] == draft)
        w = c["wire"]
        fields(w, "key id expectedSessionId leaf body run")
        need(w["key"] == h("agent:main:folio-review"))
        need((w["id"], w["leaf"], w["body"]) == (target[0], target[2], queued))
        need(w["expectedSessionId"] == c["displayed"]["id"])
        digest(w["run"])
        need(w["run"] != old and w["run"] not in fresh)
        fresh.add(w["run"])
    return o

def check_diagnostic_004(d, sites, trusted):
    import hashlib
    import json

    need(type(d) is dict and set(d) == {
        "stage", "suite", "body", "binding", "branch", "row",
        "firstAssertion", "bindingTag",
    })
    need(d["stage"] in ("setup", "seed", "refresh", "first", "second",
                        "control", "readback", "complete"))
    need(d["suite"] in ("unobserved", "ready"))
    need(d["body"] == "entered")
    need(d["binding"] in ("unchecked", "checking", "valid", "invalid"))
    need(d["branch"] in ("none", "replacement", "leaf"))
    need(d["row"] in ("unreached", "checking", "bubble-visible",
                      "failed-footer", "retry-visible"))
    need(d["firstAssertion"] is None or
         (type(d["firstAssertion"]) is str and d["firstAssertion"] in sites))
    if d["binding"] == "valid":
        payload = [trusted[k] for k in ("validation", "product", "tree", "run", "attempt")]
        tag = hashlib.sha256(json.dumps(payload, separators=(",", ":")).encode()).hexdigest()
        need(d["bindingTag"] == tag)
    else:
        need(d["bindingTag"] is None and d["stage"] == "setup"
             and d["branch"] == "none" and d["row"] == "unreached")
    if d["branch"] == "none":
        need(d["row"] == "unreached")
    if d["stage"] == "complete":
        need(d["suite"] == "ready" and d["binding"] == "valid"
             and d["branch"] == "leaf" and d["row"] == "retry-visible"
             and d["firstAssertion"] is None)
    return {k: d[k] for k in ("stage", "suite", "body", "binding",
                              "branch", "row", "firstAssertion")}

SITES=('n001', 'n002', 'n003', 'n004', 'n005', 'n006', 'n007', 'n008', 'n009', 'n010', 'n011', 'n012', 'n013', 'n014', 'n015', 'n016', 'n017', 'n018', 'n019', 'n020', 'n021', 'n022', 'n023', 'n024', 'n025', 'n026', 'n027', 'n028', 'n029', 'n030', 'n031', 'n032', 'n033', 'n034', 'n035', 'n036', 'n037', 'n038', 'n039', 'n040', 'n041', 'n042', 'n043', 'n044', 'n045', 'n046', 'n047', 'n048', 'n049', 'n050', 'p001', 'p002', 'p003', 'p004', 'p005', 'p006', 'p007', 'p008', 'p009', 'p010', 'p011', 'p012', 'p013', 'p014', 'p015', 'p016', 'p017', 'p018', 'p019', 'p020', 'p021', 'p022', 'p023', 'p024', 'p025', 'p026')
PREVIOUS=dict(run="53124723410",attempt=1,head="0120713669ee9d99306441a908e329374700dcbf",authorization="164507704566",trial="164507747874",totalJobs=48,skippedJobs=46,artifact="18396446633",zipBytes=857,zipSha256="001987f15a47e06a826cc530424572011773ba584fd1008e4c3d68d1d98854c8",receiptSha256="190a0c22f3403f51f685bd21f051ee7aeabe58564de681cb21304f919ab82de3",outcome="inconclusive")
PRIOR=dict(run="53127562129",attempt=1,head=PARENT,authorization="164516523951",trial="164516563867",totalJobs=48,skippedJobs=46,artifact="18397436291",zipBytes=1078,zipSha256="4cb1311c91fba1fd0f0697dfc211bd8335491e7187c2ae142b5c4f744a39dc63",receiptSha256="c73206415ae0dbfa0f5f8c99a382252288501fedaad444c80300eadf249151bf",outcome="inconclusive")
def main():
    env=os.environ;root=Path(env["RUNNER_TEMP"]).resolve(strict=True)/PROFILE;out=root/"trial"
    head=env["GITHUB_SHA"];run=env["GITHUB_RUN_ID"]
    need(re.fullmatch("[0-9a-f]{40}",head) and head!=PARENT and re.fullmatch("[1-9][0-9]{0,18}",run) and env["GITHUB_RUN_ATTEMPT"]=="1")
    result=dict(profile=PROFILE,validation=head,parent=PARENT,product=PRODUCT,tree=TREE,prior=PRIOR,previous=PREVIOUS,backup=BACKUP,run=run,attempt=1,suite=SUITE,title=TITLE,outcome="inconclusive")
    build=prep_obj(root/"build-receipt.json",8192)
    need(build["harness"]==head and build["run"]==run and build["attempt"]==1 and build["signedParent"]==PARENT)
    need(build["product"]==PRODUCT and build["tree"]==TREE and build["chromiumLaunchedAndClosed"] is True)
    result.update(buildReceiptSha256=digest(root/"build-receipt.json",8192),browser=build["tools"])
    def bound(x):need(all(x[k]==v for k,v in dict(validation=head,run=run,attempt="1",product=PRODUCT,tree=TREE).items()))
    stage="selection"
    errors=(OSError,ValueError,KeyError,TypeError,IndexError,AttributeError,RecursionError)
    try:
        report=raw(out/"vitest.json",1_000_000);rep=json.loads(report,object_pairs_hook=obj);suite,=rep["testResults"];test,=suite["assertionResults"]
        need(num(rep["numTotalTests"],1) and suite["name"]=="/workspace/"+SUITE and test["ancestorTitles"]==[ANCESTOR] and test["fullName"]==ANCESTOR+" "+TITLE and test["title"]==TITLE and num(test.get("retryCount",0),0))
        result["selection"]={"exit":int(sys.argv[1]) if sys.argv[1] in ("0","1","2","124","137") else "other","suite":suite["status"] if suite["status"] in ("passed","failed","pending","skipped") else "other","test":test["status"] if test["status"] in ("passed","failed","pending","skipped") else "other","failureCount":min(10,len(test.get("failureMessages",[])))}
        result["reportSha256"]=hashlib.sha256(report).hexdigest();stage="application"
        need(int(sys.argv[1])==0 and rep["success"] is True and test["status"]==suite["status"]=="passed" and not test["failureMessages"])
        need(num(rep["numPassedTests"],1) and all(num(rep[k],0) for k in ("numFailedTests","numFailedTestSuites","numPendingTests","numTodoTests")))
        e=read(out/"observation.json",5500);keys(e,"validation product tree run attempt observation");bound(e);result["witness"]=check_observation(e["observation"]);result["outcome"]="pass";stage="complete"
    except errors:pass
    result["boundary"]=stage
    for name, marker in [("suite-ready",b"ready"),("body-entered",b"entered")]:
        result[name]="unobserved"
        try:
            if raw(out/name,16)==marker: result[name]="observed"
        except errors:pass
    try:
        d=read(out/"diagnostic.json",1024)
        result["diagnostic"]=check_diagnostic_004(d,SITES,dict(validation=head,product=PRODUCT,tree=TREE,run=run,attempt="1"))
    except errors:pass
    def encode():return (json.dumps(result,separators=(",",":"),allow_nan=False)+"\n").encode("ascii")
    payload=encode()
    if len(payload)>8192 and "diagnostic" in result:del result["diagnostic"];payload=encode()
    need(len(payload)<=8192 and int(env["DEADLINE"])-time.time()>60)
    with (root/"receipt.json").open("xb") as f:f.write(payload)
    if result["outcome"]!="pass":raise SystemExit(21)
if __name__=="__main__":
    if len(sys.argv)==1:verify()
    else:main()
