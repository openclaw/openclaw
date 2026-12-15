import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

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
        self.prep = args == ["node", "scripts/prepare-vitest-worker-cache.mts"]
        assert self.prep or args == [
            "node", "scripts/run-vitest.mjs", "src/gateway/server.auth.trusted-proxy-device-autoapprove.test.ts",
            "-t", "proves personal enrollment through a real native app", "--maxWorkers=1",
        ]
        events.append("prepare" if self.prep else "gateway")
        child_envs.append(env.get("OPENCLAW_VITEST_WORKER_CACHE"))
        self.start, self.stopped = clock, False
        self.directory = pathlib.Path(env["OPENCLAW_NATIVE_PERSONAL_PROOF_DIR"])
        if not self.prep: proof.time.sleep = self.sleep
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
        if clock - self.start == {"ready": 119, "gateway-at-deadline": 120, "gateway-late": 121}.get(mode):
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
proof.time.monotonic = lambda: clock
with tempfile.TemporaryDirectory() as scratch:
    os.chdir(scratch)
    error = None
    try: proof.main("simulator")
    except RuntimeError as failure: error = str(failure)
print(json.dumps({"error":error, "events":events, "env":child_envs, "elapsed":clock}))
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
    if (mode === "ready") {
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
