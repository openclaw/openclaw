import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CompilerInputSnapshot } from "../../scripts/lib/compiler-input-snapshot.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const diagnosticRoots = useAutoCleanupTempDirTracker(afterEach);

describe.skipIf(process.platform === "win32")(
  "iOS personal-node native result qualification",
  () => {
    it.each([
      ["passed", true],
      ["zero-tests", false],
      ["failed", false],
      ["skipped", false],
      ["expected-failure", false],
      ["wrong-summary-device", false],
      ["extra-device", false],
      ["wrong-test", false],
      ["wrong-details-device", false],
      ["arguments", false],
    ])("qualifies %s", (mode, expected) => {
      const result = spawnSync(
        "python3",
        [
          "-B",
          "-c",
          String.raw`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
mode = sys.argv[2]
device = {"deviceId": "simulator"}
summary = {"result": "Passed", "totalTestCount": 1, "passedTests": 1, "failedTests": 0,
           "skippedTests": 0, "expectedFailures": 0, "testFailures": [],
           "devicesAndConfigurations": [{"device": device}]}
details = {"testIdentifier": "PersonalNodeGatewayTests/testPersonalEnrollmentAndDeepLinksAgainstGateway()",
           "testResult": "Passed", "arguments": [], "devices": [device]}
if mode == "zero-tests": summary["totalTestCount"] = summary["passedTests"] = 0
if mode == "failed": summary["failedTests"] = 1
if mode == "skipped": summary["skippedTests"] = 1
if mode == "expected-failure": summary["expectedFailures"] = 1
if mode == "wrong-summary-device": summary["devicesAndConfigurations"] = [{"device": {"deviceId": "other"}}]
if mode == "extra-device": summary["devicesAndConfigurations"] *= 2
if mode == "wrong-test": details["testIdentifier"] = "Other/test()"
if mode == "wrong-details-device": details["devices"] = [{"deviceId": "other"}]
if mode == "arguments": details["arguments"] = ["unexpected"]
calls = []
def run(args, capture=False):
    calls.append(args)
    return json.dumps(summary if "summary" in args else details)
proof.apple.run = run
error = None
try:
    proof.verify_test_result("result.xcresult", "simulator",
                            "PersonalNodeGatewayTests/testPersonalEnrollmentAndDeepLinksAgainstGateway")
except Exception as failure:
    error = str(failure)
print(json.dumps({"error": error, "calls": calls}))
`,
          path.resolve("scripts/ios-personal-node-proof.py"),
          mode,
        ],
        {
          encoding: "utf8",
          timeout: 5_000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const proof = JSON.parse(result.stdout) as { error: string | null; calls: string[][] };
      expect(proof.error === null).toBe(expected);
      if (expected) {
        expect(proof.calls).toHaveLength(2);
        expect(proof.calls[1]).toEqual([
          "xcrun",
          "xcresulttool",
          "get",
          "test-results",
          "test-details",
          "--path",
          "result.xcresult",
          "--test-id",
          "PersonalNodeGatewayTests/testPersonalEnrollmentAndDeepLinksAgainstGateway()",
        ]);
      }
    });
  },
);

describe.skipIf(process.platform === "win32")("iPhone capture decoder qualification", () => {
  it.each([
    ["decoded", true],
    ["decoder-failed", false],
    ["tiny", false],
    ["missing-dimensions", false],
  ])("handles %s", (mode, expected) => {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        String.raw`
import importlib.util, json, pathlib, sys, tempfile
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
mode = sys.argv[2]
calls = []
def run(args, capture=False):
    calls.append(args)
    if "--out" in args:
        if mode == "decoder-failed": raise RuntimeError("decoder rejected input")
        return "converted"
    if mode == "tiny": return "pixelWidth: 1\npixelHeight: 1"
    if mode == "missing-dimensions": return "unknown properties"
    return "pixelWidth: 1179\npixelHeight: 2556"
proof.apple.run = run
error = None
with tempfile.TemporaryDirectory() as scratch:
    image = pathlib.Path(scratch) / "capture.png"
    try: proof.verify_capture(image)
    except Exception as failure: error = str(failure)
print(json.dumps({"error": error, "calls": calls}))
`,
        path.resolve("scripts/ios-personal-node-proof.py"),
        mode,
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout) as { error: string | null; calls: string[][] };
    expect(output.error === null).toBe(expected);
    expect(output.calls[0]?.slice(0, 4)).toEqual(["sips", "-s", "format", "jpeg"]);
    if (expected) {
      expect(output.calls).toHaveLength(2);
      expect(output.calls[1]?.slice(0, 5)).toEqual([
        "sips",
        "-g",
        "pixelWidth",
        "-g",
        "pixelHeight",
      ]);
    }
  });
});

describe.skipIf(process.platform === "win32")("iPhone proof inputs", () => {
  it.each([
    "ready",
    "prep-failed",
    "prep-timeout",
    "gateway-missing",
    "trace-write-failed",
    "gateway-at-deadline",
    "gateway-late",
  ])("separates compiled worker preparation from Gateway readiness: %s", (mode) => {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        String.raw`
import importlib.util, json, os, pathlib, sys, tempfile
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
mode = sys.argv[2]
clock = 0
events = []
child_envs = []
class Child:
    def __init__(self, args, env, **kwargs):
        self.prep = args == [
            "node", "scripts/prepare-vitest-worker-cache.mts",
            "src/gateway/server.auth.trusted-proxy-device-autoapprove.test.ts",
        ]
        assert self.prep or args == [
            "node", "scripts/run-vitest.mjs", "src/gateway/server.auth.trusted-proxy-device-autoapprove.test.ts",
            "-t", "proves personal enrollment through a real native app", "--maxWorkers=1",
        ]
        events.append("prepare" if self.prep else "gateway")
        child_envs.append(env.get("OPENCLAW_VITEST_WORKER_CACHE"))
        self.start, self.stopped = clock, False
        self.directory = pathlib.Path(env["OPENCLAW_NATIVE_PERSONAL_PROOF_DIR"])
        self.log = kwargs["stdout"]
        print("[vitest-workers] reused local compiler outputs", file=self.log, flush=True)
        if not self.prep:
            proof.time.sleep = self.sleep
            print("[ios-proof-stage] ignored-value", file=self.log, flush=True)
    def wait(self, timeout=None):
        global clock
        if self.stopped: return -15
        if self.prep:
            if mode == "prep-timeout":
                clock += timeout
                raise proof.subprocess.TimeoutExpired("prepare", timeout)
            clock += 180
            self.stopped = True
            return 1 if mode == "prep-failed" else 0
        raise AssertionError("unexpected wait")
    def terminate(self):
        self.stopped = True
        events.append("terminate-prep" if self.prep else "terminate-gateway")
    def poll(self):
        return -15 if self.stopped else None
    def sleep(self, seconds):
        global clock
        clock += 2 if mode == "gateway-late" and clock - self.start == 119 else 1
        if clock - self.start == 1:
            print("[ios-proof-stage] suite-imported", file=self.log, flush=True)
        if clock - self.start == {"ready": 119, "trace-write-failed": 119, "gateway-at-deadline": 120, "gateway-late": 121}.get(mode):
            (self.directory / "gateway.json").write_text("{}")
            events.append("publish-manifest")
def run(args, **kwargs):
    if args[:2] == ["git", "rev-parse"]: return "b" * 40
    if "-showBuildSettings" in args:
        return json.dumps([{"target":"OpenClaw","buildSettings":{
            "BUILD_DIR":".","TARGET_BUILD_DIR":".","FULL_PRODUCT_NAME":"Fixture.app"}}])
    if args[0] == "/usr/bin/openssl": raise RuntimeError("reached native setup")
    return ""
proof.sys.platform = "darwin"
proof.apple.run = run
proof.hosted_product_identity = lambda app: {}
proof.apple.selected_run = lambda products: {}
proof.apple.selected_target = lambda document: {
    "TestHostPath":"Fixture.app", "TestBundlePath":"__TESTHOST__/PlugIns/OpenClawTests.xctest"}
proof.subprocess.Popen = Child
proof.start_preparation_observer = lambda log: None
proof.time.monotonic = lambda: clock
if mode == "trace-write-failed":
    def diagnostic_write_fails(*args, **kwargs):
        if str(args[0]).startswith("[ios-readiness "): raise OSError("closed log")
        print(*args, **kwargs)
    proof.print = diagnostic_write_fails
with tempfile.TemporaryDirectory() as scratch:
    os.chdir(scratch)
    error = None
    try: proof.main("simulator")
    except RuntimeError as failure: error = str(failure)
    lines = next(pathlib.Path(".").rglob("gateway.log")).read_text().splitlines()
    stages = [line for line in lines if line.startswith("[ios-readiness ")]
print(json.dumps({"error":error, "events":events, "env":child_envs, "elapsed":clock, "stages":stages}))
`,
        path.resolve("scripts/ios-personal-node-proof.py"),
        mode,
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout) as {
      error: string;
      events: string[];
      env: string[];
      elapsed: number;
      stages: string[];
    };
    const prepared = !mode.startsWith("prep-");
    const published = prepared && mode !== "gateway-missing";
    expect(observed.events).toEqual(
      prepared
        ? ["prepare", "gateway", ...(published ? ["publish-manifest"] : []), "terminate-gateway"]
        : mode === "prep-timeout"
          ? ["prepare", "terminate-prep"]
          : ["prepare"],
    );
    expect(observed.env).toEqual(prepared ? ["1", "1"] : ["1"]);
    expect(observed.stages).toEqual(
      prepared && mode !== "trace-write-failed"
        ? [
            "[ios-readiness +0.000s] consumer-launch",
            "[ios-readiness +0.000s] cache-restored",
            "[ios-readiness +1.000s] suite-imported",
            ...(mode === "ready" ? ["[ios-readiness +119.000s] manifest-observed"] : []),
          ]
        : [],
    );
    if (mode === "ready" || mode === "trace-write-failed") {
      expect(observed.error).toBe("reached native setup");
      expect(observed.elapsed).toBe(299);
    } else if (prepared) {
      expect(observed.error).toBe("Gateway readiness deadline expired");
      expect(observed.elapsed).toBe(mode === "gateway-late" ? 301 : 300);
    } else {
      expect(observed.error).toContain("worker preparation");
    }
  });

  it("does not qualify prepared products when the current checkout cannot build", () => {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        String.raw`
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
proof.sys.platform = "darwin"
os.environ["IOS_TEST_BUILD_PREPARED"] = "true"
generated = False
def run(args, **kwargs):
    global generated
    if args[:2] == ["git", "rev-parse"]: return "b" * 40
    if args[:2] == ["git", "status"]: return ""
    if args == ["pnpm", "ios:gen"]:
        generated = True
        return
    if args[0] == "xcodebuild" and "build-for-testing" in args and generated:
        raise RuntimeError("current build failed")
    raise AssertionError(f"reused prepared products: {args}")
proof.apple.run = run
try: proof.main("simulator")
except RuntimeError as error: print(error)
`,
        path.resolve("scripts/ios-personal-node-proof.py"),
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("current build failed");
  });

  it.each(["clean", "modified", "staged", "untracked"])(
    "binds a %s working tree to the recorded revision before building",
    (mode) => {
      const result = spawnSync(
        "python3",
        [
          "-B",
          "-c",
          String.raw`
import importlib.util, json, os, pathlib, subprocess, sys, tempfile
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
proof.sys.platform = "darwin"
with tempfile.TemporaryDirectory() as scratch:
    os.chdir(scratch)
    def git(*args):
        return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL, text=True)
    git("init", "-q")
    git("config", "commit.gpgSign", "true")
    git("config", "gpg.program", str(pathlib.Path(scratch) / "unavailable-signer"))
    source = pathlib.Path("apps/ios/Sources/Proof.swift")
    source.parent.mkdir(parents=True)
    source.write_text("let proofValue = 1\n")
    git("add", str(source))
    git("-c", "user.name=Proof Fixture", "-c", "user.email=proof@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture\n\nCo-authored-by: etzelm <16581152+etzelm@users.noreply.github.com>")
    mode = sys.argv[2]
    if mode in ("modified", "staged"):
        source.write_text("let proofValue = 2\n")
        if mode == "staged": git("add", str(source))
    if mode == "untracked":
        source.with_name("Additional.swift").write_text("let additionalProof = 3\n")
    calls = []
    def run(args, **kwargs):
        if args[0] == "git": return git(*args[1:])
        calls.append(args)
        raise RuntimeError("reached build")
    proof.apple.run = run
    error = None
    try: proof.main("simulator")
    except RuntimeError as failure: error = str(failure)
    print(json.dumps({"error": error, "calls": calls}))
`,
          path.resolve("scripts/ios-personal-node-proof.py"),
          mode,
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout) as { error: string; calls: string[][] };
      if (mode === "clean") {
        expect(output.error).toBe("reached build");
        expect(output.calls).toEqual([["pnpm", "ios:gen"]]);
      } else {
        expect(output.error).toBe(
          "Native proof requires clean source inputs at the recorded revision",
        );
        expect(output.calls).toEqual([]);
      }
    },
  );

  it.each(["wrapped", "missing", "empty", "clipped", "wrong"])(
    "checks the %s Session field independently of the explicit URL",
    (mode) => {
      const result = spawnSync(
        "python3",
        [
          "-B",
          "-c",
          String.raw`
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
own = "agent:main:dashboard:9d263631-67fa-430d-95a3-c26bb95bb01b"
other = "agent:main:dashboard:e5fd1087-4f53-427b-a315-39ee2ac668f4"
captures, records = [], []
for name, marker, key in [
    ("keyless-confirmation", "native-personal-ios", own),
    ("explicit-confirmation", "native-personal-ios-explicit", own),
    ("denied-confirmation", "native-personal-denied", other),
]:
    captures.append({"name": name})
    shown = key
    if name == "explicit-confirmation":
        shown = {"empty": "", "clipped": key[:-8], "wrong": other}.get(sys.argv[2], key)
    rows = ["Run OpenClaw agent?", "Message:", marker, "Session:", shown[:30], shown[30:], "URL:",
            "openclaw-debug://agent?", "message=" + marker]
    if sys.argv[2] == "missing" and name == "explicit-confirmation": rows.remove("Session:")
    if name != "keyless-confirmation": rows += ["&sessionKey=" + key]
    rows += ["Run"]
    lines = [{"text": row, "x": .2, "y": .25 + i * .025, "w": .6, "h": .019}
             for i, row in enumerate(rows) if row]
    records.append({"image": name + ".png", "lines": list(reversed(lines))})
proof.apple.run = lambda *args, **kwargs: "\n".join(map(json.dumps, records))
try:
    proof.verify_confirmation_images(pathlib.Path("."), captures, {"sessionKey": own, "deniedSessionKey": other})
except RuntimeError as error:
    print(error)
`,
          path.resolve("scripts/ios-personal-node-proof.py"),
          mode,
        ],
        { encoding: "utf8", timeout: 5_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim() === "").toBe(mode === "wrapped");
    },
  );
});

describe.skipIf(process.platform === "win32")("preparation diagnostic ownership", () => {
  it.each([
    "success",
    "failure",
    "timeout",
    "kill",
    "observer-unavailable",
    "observer-exit",
    "group-denied",
    "kill-denied",
    "spawn-failed",
  ])("preserves the preparation outcome and cleanup: %s", (mode) => {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        String.raw`
import importlib.util, json, pathlib, signal, sys, tempfile
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
mode, events, configs = sys.argv[2], [], []
observer = None
class Pipe:
    def write(self, value):
        events.append(["pid", value.decode()])
        if mode == "observer-exit": raise BrokenPipeError("PRIVATE_SENTINEL")
    def close(self): events.append(["pipe-close"])
class Child:
    def __init__(self, args, **kwargs):
        global observer
        self.observer = args[0] == sys.executable
        self.returncode = None
        self.pid = 100 if self.observer else 200
        self.stdin = Pipe() if self.observer else None
        configs.append({"observer": self.observer, "args": args, "env": kwargs.get("env"),
                        "session": kwargs.get("start_new_session"), "bufsize": kwargs.get("bufsize"),
                        "stdout": kwargs.get("stdout") == proof.subprocess.DEVNULL,
                        "stderr": kwargs.get("stderr") == proof.subprocess.DEVNULL})
        if self.observer:
            if mode == "observer-unavailable": raise OSError("PRIVATE_SENTINEL")
            if mode == "observer-exit": self.returncode = 1
            observer = self
            pathlib.Path(args[-1], "worker-preparation.log").write_text('[{"event":"retained-observation"}]')
        elif mode == "spawn-failed": raise OSError("primary-spawn-failed")
    def wait(self, timeout=None):
        events.append(["observer-wait" if self.observer else "primary-wait", timeout])
        if self.observer:
            if mode == "group-denied" or (mode == "kill-denied" and ["observer-signal", 9] in events):
                self.returncode = 0
            if self.returncode is None: raise proof.subprocess.TimeoutExpired("observer", timeout)
        elif self.returncode is None:
            if mode in ("timeout", "kill"):
                raise proof.subprocess.TimeoutExpired("primary", timeout)
            self.returncode = 7 if mode == "failure" else 0
        return self.returncode
    def poll(self): return self.returncode
    def terminate(self):
        events.append(["primary-terminate"])
        if mode != "kill": self.returncode = -15
    def kill(self):
        events.append(["primary-kill"])
        self.returncode = -9
def killpg(pid, sig):
    assert pid == 100
    events.append(["observer-signal", int(sig)])
    if mode == "group-denied" or (mode == "kill-denied" and sig == signal.SIGKILL):
        raise PermissionError("PRIVATE_SENTINEL")
    if mode not in ("kill", "kill-denied") or sig == signal.SIGKILL: observer.returncode = -int(sig)
proof.subprocess.Popen = Child
proof.os.killpg = killpg
environment = {"PRIVATE_SENTINEL": "credential-value", "NODE_OPTIONS": "--max-old-space-size=4096",
               "OPENCLAW_VITEST_WORKER_CACHE": "1"}
original = dict(environment)
with tempfile.TemporaryDirectory() as scratch:
    filename = pathlib.Path(scratch) / "gateway.log"
    error, error_type = None, None
    with filename.open("w") as log:
        try: proof.prepare_gateway_workers(environment, log)
        except Exception as failure: error, error_type = str(failure), type(failure).__name__
    print(json.dumps({"error":error,"errorType":error_type,"events":events,"configs":configs,
                      "environmentUnchanged":environment == original,"log":filename.read_text(),
                      "logPath":str(filename)}))
`,
        path.resolve("scripts/ios-personal-node-proof.py"),
        mode,
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout) as {
      error: string | null;
      errorType: string | null;
      events: (string | number | null)[][];
      configs: {
        observer: boolean;
        args: string[];
        env: Record<string, string>;
        session?: boolean;
        bufsize?: number;
        stdout: boolean;
        stderr: boolean;
      }[];
      environmentUnchanged: boolean;
      log: string;
      logPath: string;
    };
    expect(observed.environmentUnchanged).toBe(true);
    expect(observed.log).not.toContain("PRIVATE_SENTINEL");
    expect(observed.log).not.toContain("credential-value");
    const observer = observed.configs.find((entry) => entry.observer)!;
    const primary = observed.configs.find((entry) => !entry.observer)!;
    expect(observer.args[2]).toBe("--observe-preparation");
    expect(Object.keys(observer.env).toSorted()).toEqual([
      "LC_ALL",
      "PATH",
      "PYTHONDONTWRITEBYTECODE",
    ]);
    expect(observer.session).toBe(true);
    expect(observer.bufsize).toBe(0);
    expect(observer.stdout && observer.stderr).toBe(true);
    expect(primary.env.OPENCLAW_VITEST_PRINT_IMPORT_BREAKDOWN).toBe("1");
    expect(primary.env.NODE_OPTIONS).toBe("--max-old-space-size=4096");
    const waits = observed.events
      .filter((entry) => entry[0] === "primary-wait")
      .map((entry) => entry[1]);
    if (mode === "spawn-failed") {
      expect(waits).toEqual([]);
      expect(observed.error).toBe("primary-spawn-failed");
    } else {
      expect(waits).toEqual(
        mode === "kill" ? [300, 30, null] : mode === "timeout" ? [300, 30] : [300],
      );
      if (mode === "timeout" || mode === "kill") {
        expect(observed.error).toBe(
          "Gateway worker preparation deadline expired; inspect " + observed.logPath,
        );
        expect(observed.errorType).toBe("RuntimeError");
      } else if (mode === "failure") {
        expect(observed.error).toContain("Gateway worker preparation exited 7");
      } else {
        expect(observed.error).toBeNull();
      }
    }
    if (mode === "observer-unavailable") {
      expect(observed.events.some((entry) => entry[0] === "observer-signal")).toBe(false);
    } else {
      expect(observed.events).toContainEqual(["pipe-close"]);
      expect(observed.log).toContain("retained-observation");
      const observedWaits = observed.events
        .filter((entry) => entry[0] === "observer-wait")
        .map((entry) => entry[1]);
      if (mode === "group-denied" || mode === "kill-denied") {
        expect(observed.log).toContain('"status": "stopped", "exitCode": 0');
      }
      expect(observedWaits).toEqual(["kill", "kill-denied"].includes(mode) ? [2, 2] : [2]);
    }
    if (mode === "timeout" || mode === "kill") {
      expect(observed.events.findIndex((entry) => entry[0] === "primary-terminate")).toBeLessThan(
        observed.events.findIndex((entry) => entry[0] === "pipe-close"),
      );
    }
    if (mode === "kill") {
      expect(observed.events).toContainEqual(["primary-kill"]);
      expect(observed.events.filter((entry) => entry[0] === "observer-signal")).toEqual([
        ["observer-signal", 15],
        ["observer-signal", 9],
      ]);
    }
  });

  it.each([
    "capture",
    "eof",
    "ended",
    "ps-unavailable",
    "bad-version",
    "oversize",
    "sample-timeout",
    "snapshot-timeout",
    "root-replaced-after-timeout",
    "identity-transient",
    "reparented",
  ])("bounds and sanitizes owned-process observations: %s", (mode) => {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        String.raw`
import importlib.util, io, json, pathlib, subprocess, sys, tempfile, types
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
mode, clock, samples, requested = sys.argv[2], 0, [], []
proof.sys.platform = "darwin"
proof.sys.stdin = io.StringIO("101\n")
proof.time.monotonic = lambda: clock
def select(readers, writers, errors, timeout):
    global clock
    clock += timeout
    return ([proof.sys.stdin] if mode == "eof" and clock >= 30 else [], [], [])
proof.select.select = select
with tempfile.TemporaryDirectory() as scratch:
    directory = pathlib.Path(scratch)
    node = directory / "node"
    node.write_bytes(b"observed fixture node")
    identity_calls = {}
    def pidpath(pid, buffer, length):
        assert pid in (101, 202)
        identity_calls[pid] = identity_calls.get(pid, 0) + 1
        if mode == "identity-transient" and pid == 202 and identity_calls[pid] == 1: return 0
        buffer.value = str(node).encode()
        return len(buffer.value)
    proof.ctypes.CDLL = lambda name: types.SimpleNamespace(proc_pidpath=pidpath)
    def run(args, **kwargs):
        requested.append(args)
        assert kwargs["timeout"] <= 3
        output = ""
        if args[:2] == ["/bin/ps", "-axo"]:
            if mode in ("snapshot-timeout", "root-replaced-after-timeout") and clock == 90:
                raise subprocess.TimeoutExpired(args, 2, output="PRIVATE_SENTINEL")
            if mode == "ps-unavailable":
                raise subprocess.CalledProcessError(1, args, output="PRIVATE_SENTINEL", stderr="PRIVATE_SENTINEL")
            output = "303 999\n" if mode == "ended" and clock >= 230 else "101 9000\n202 101\n303 999\n" + ("404 202\n" if mode == "reparented" else "")
        elif args[0] == "/bin/ps" and args[-1] == "pid=,ppid=,lstart=,stat=,pcpu=,rss=,comm=":
            output = "101 9000 Tue Dec 15 23:00:00 2026 S 1.0 1200 /tool/node\n" + "202 101 Tue Dec 15 23:00:01 2026 R 45.0 1800 /tool/node\n" + "303 999 Tue Dec 15 23:00:02 2026 S 1.0 10 PRIVATE_SENTINEL\n404 202 Tue Dec 15 23:00:03 2026 S 1.0 10 /tool/node\n"
            if mode == "reparented": output = output.replace("202 101", "202 999")
            if mode == "root-replaced-after-timeout" and clock > 90:
                output = output.replace("23:00:00", "23:01:40")
        elif args[0] == "/bin/ps" and args[-1] == "args=":
            assert args[2] in ("101", "202")
            output = str(pathlib.Path(sys.argv[1]).resolve().parent / "lib/vitest-worker-compiler.mts") + " --PRIVATE_SENTINEL"
        elif args == [str(node), "--version"]:
            output = "PRIVATE_SENTINEL" if mode == "bad-version" else "v24.22.1\n"
        elif args[0] == "/usr/bin/sample":
            assert args[1:4] == ["202", "1", "-file"]
            samples.append(clock)
            if mode == "sample-timeout": raise subprocess.TimeoutExpired(args, 3, output="PRIVATE_SENTINEL")
            pathlib.Path(args[4]).write_text("x" * (1024 * 1024 + 10) if mode == "oversize" else "owned compiler stack")
        else: raise AssertionError(args)
        return types.SimpleNamespace(stdout=output, returncode=0)
    proof.subprocess.run = run
    proof.observe_preparation(directory)
    text = (directory / "worker-preparation.log").read_text()
    records = json.loads(text)
    rows = [row for record in records for row in record.get("processes", [])]
    stacks = [record for record in records if record["event"] == "stack"]
    print(json.dumps({"elapsed":clock,"sampleTimes":samples,"events":[record["event"] for record in records],
                      "pids":sorted({row["pid"] for row in rows}),
                      "files":sorted(entry.name for entry in directory.iterdir() if entry.is_file()),
                      "roles":sorted({row["role"] for row in rows if "role" in row}),
                      "resources":sorted({(row["pid"],row["state"],row["cpuPercent"],row["rssKiB"]) for row in rows}),
                      "nodeHashes":sorted({row["sha256"] for row in rows if "sha256" in row}),
                      "expectedHash":proof.hashlib.sha256(node.read_bytes()).hexdigest(),
                      "secretsAbsent":"PRIVATE_SENTINEL" not in text,
                      "stacks":[{key:value for key,value in record.items() if key != "stack"} | {"bytes":len(record.get("stack",""))} for record in stacks],
                      "unrelatedArgsQueried":any(args[0] == "/bin/ps" and args[1:3] == ["-p","303"] for args in requested)}))
`,
        path.resolve("scripts/ios-personal-node-proof.py"),
        mode,
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout) as {
      elapsed: number;
      sampleTimes: number[];
      pids: number[];
      files: string[];
      roles: string[];
      resources: (string | number)[][];
      nodeHashes: string[];
      expectedHash: string;
      secretsAbsent: boolean;
      unrelatedArgsQueried: boolean;
      events: string[];
      stacks: { status: string; errorType?: string; truncated?: boolean; bytes: number }[];
    };
    expect(observed.secretsAbsent).toBe(true);
    expect(observed.unrelatedArgsQueried).toBe(false);
    if (mode === "capture") {
      const root = diagnosticRoots.make("preparation-observation-cache-");
      const directory = path.join(root, "apps/ios/build/LifecycleTestResults/PersonalNode-fixture");
      mkdirSync(directory, { recursive: true });
      const signature = () =>
        new CompilerInputSnapshot(root, {
          toolchainFiles: [],
          generatorInputs: [],
        }).environmentSignature(["fixture-compiler"]);
      const before = signature();
      for (const file of observed.files) {
        expect(path.basename(file)).toBe(file);
        writeFileSync(path.join(directory, file), "fixture");
      }
      expect(signature()).toBe(before);
    }
    expect(observed.elapsed).toBeLessThanOrEqual(300);
    if (mode === "snapshot-timeout" || mode === "root-replaced-after-timeout") {
      expect(observed.events).toContain("unavailable");
      expect(observed.events.at(-1)).toBe("stop");
      expect(observed.elapsed).toBe(mode === "snapshot-timeout" ? 300 : 100);
    }
    if (mode === "ps-unavailable") {
      expect(observed.events).toContain("unavailable");
      expect(observed.sampleTimes).toEqual([]);
    } else {
      expect(observed.pids).toEqual(mode === "reparented" ? [101] : [101, 202]);
      expect(observed.resources).toEqual(
        mode === "reparented"
          ? [[101, "S", 1, 1200]]
          : [
              [101, "S", 1, 1200],
              [202, "R", 45, 1800],
            ],
      );
      if (mode !== "bad-version") {
        expect(observed.roles).toEqual(
          mode === "reparented" ? ["preparation"] : ["compiler", "preparation"],
        );
        expect(observed.nodeHashes).toEqual([observed.expectedHash]);
      }
      expect(observed.sampleTimes).toEqual(
        ["eof", "ended", "bad-version", "reparented", "root-replaced-after-timeout"].includes(mode)
          ? []
          : [240, 280],
      );
      if (mode === "oversize") {
        expect(observed.stacks.map((sample) => [sample.truncated, sample.bytes])).toEqual([
          [true, 1024 * 1024],
          [true, 1024 * 1024],
        ]);
      }
      if (mode === "sample-timeout") {
        expect(observed.stacks.map((sample) => sample.errorType)).toEqual([
          "TimeoutExpired",
          "TimeoutExpired",
        ]);
      }
    }
  });

  it("joins the diagnostic process group, including an active observation command", () => {
    const result = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        String.raw`
import importlib.util, json, pathlib, subprocess, sys, tempfile, time
spec = importlib.util.spec_from_file_location("proof", sys.argv[1])
proof = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proof)
with tempfile.TemporaryDirectory() as scratch:
    directory = pathlib.Path(scratch)
    fixture = """
import pathlib, signal, subprocess, sys
child = None
def stop(*_):
    code = child.wait(timeout=1)
    pathlib.Path(sys.argv[2]).write_text(str(code))
    raise SystemExit(0)
signal.signal(signal.SIGTERM, stop)
child = subprocess.Popen([sys.executable, "-c", "import time;time.sleep(60)"])
pathlib.Path(sys.argv[1]).write_text("ready")
while True: signal.pause()
"""
    observer = subprocess.Popen([sys.executable, "-c", fixture, str(directory/"ready"), str(directory/"joined")],
                                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True, bufsize=0)
    try:
        deadline = time.monotonic() + 2
        while not (directory/"ready").exists():
            assert observer.poll() is None and time.monotonic() < deadline
            time.sleep(.01)
        with (directory/"gateway.log").open("w") as log:
            proof.stop_preparation_observer(observer, log)
        print(json.dumps({"exit":observer.returncode,"childExit":int((directory/"joined").read_text()),
                          "pipeClosed":observer.stdin.closed}))
    finally:
        if observer.poll() is None:
            with (directory/"gateway.log").open("a") as log: proof.stop_preparation_observer(observer, log)
`,
        path.resolve("scripts/ios-personal-node-proof.py"),
      ],
      { encoding: "utf8", timeout: 8_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ exit: 0, childExit: -15, pipeClosed: true });
  });
});
