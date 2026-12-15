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
