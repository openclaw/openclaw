import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { detectChangedScope } from "../../scripts/ci-changed-scope.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiManifestFixture } from "./ci-workflow-manifest.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("personal iPhone proof CI ownership", () => {
  it.each([
    "src/gateway/server.auth.trusted-proxy-device-autoapprove.test.ts",
    "src/gateway/server-methods/devices.ts",
    "src/gateway/server-methods/gateway-personal-caller.ts",
    "src/gateway/personal-node-connect-owner.ts",
    "src/gateway/server/ws-connection/connect-session.ts",
    "src/infra/device-pairing-approval.kernel.ts",
    "scripts/ios-personal-node-proof.py",
    "scripts/ios-access-restart-proof.py",
    "scripts/ios-generate-test-tls-identity.sh",
    "scripts/ios-screen-text.swift",
    "apps/ios/Tests/PersonalNodeGatewayTests.swift",
    "apps/ios/Tests/AgentDeepLinkDispatchTests.swift",
    "apps/ios/Tests/GatewaySessionPauseTests.swift",
  ])("qualifies native execution for a change only to %s", (file) => {
    const scope = detectChangedScope([file], "pull_request");
    expect(scope.runIosBuild).toBe(true);
    for (const eventName of ["pull_request", "workflow_dispatch"] as const) {
      const qualified = eventName === "workflow_dispatch";
      const manifest = runCiManifestFixture({
        bundledPlanner: true,
        eventName,
        changedPaths: [file],
        iosCapabilities: true,
        releaseGate: qualified,
        runnerBackend: "hybrid",
        runNode: false,
        scopeEnv: {
          OPENCLAW_CI_QUALIFICATION: String(qualified),
          OPENCLAW_CI_SHAPE: "default",
          OPENCLAW_CI_RUN_IOS_BUILD: String(scope.runIosBuild),
          OPENCLAW_CI_CHECKOUT_REVISION: "1".repeat(40),
          OPENCLAW_CI_WORKFLOW_REVISION: "1".repeat(40),
        },
      });
      expect(manifest.status, manifest.output).toBe(0);
      expect(manifest.outputs.run_ios_build).toBe(String(qualified));
      expect(manifest.outputs.run_ios_lifecycle_tests).toBe(String(qualified));
      expect(manifest.outputs.run_ios_voice_cleanup_tests).toBe(
        String(qualified && file === "scripts/ios-generate-test-tls-identity.sh"),
      );
      expect(manifest.outputs.frozen_target).toBe("false");
      expect(manifest.outputs.compatibility_target).toBe("false");
    }
  });

  it("retains nested XCTest and native/Gateway receipts without sweeping unrelated state", () => {
    const root = tempDirs.make("personal-node-artifacts-");
    const prefix = "apps/ios/build/LifecycleTestResults/PersonalNode-fixture";
    const files = [
      "gateway.log",
      "gateway-result.json",
      "native-result.json",
      "source.json",
      "metadata-diagnostics.json",
      "pairing-result.json",
      "keyless-confirmation.png",
      "explicit-confirmation.png",
      "denied-confirmation.png",
      "PersonalNode.xcresult/Info.plist",
      "unrelated-state.sqlite",
    ];
    for (const file of files) {
      const target = path.join(root, prefix, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, "fixture");
    }
    const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
      jobs: { "ios-build": { steps: { name?: string; with?: { path?: string } }[] } };
    };
    const upload = workflow.jobs["ios-build"].steps.find(
      (step) => step.name === "Upload iOS lifecycle simulator evidence",
    );
    const patterns = upload?.with?.path?.trim().split("\n");
    expect(patterns).toBeDefined();
    const selected = new Set(
      patterns!.flatMap((pattern) =>
        globSync(pattern.trim(), { cwd: root }).map((match) => match.replaceAll("\\", "/")),
      ),
    );
    for (const file of files.slice(0, 9)) {
      expect(selected).toContain(`${prefix}/${file}`);
    }
    expect(selected).toContain(`${prefix}/PersonalNode.xcresult`);
    expect(selected).not.toContain(`${prefix}/unrelated-state.sqlite`);
  });
});
