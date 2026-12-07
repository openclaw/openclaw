import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi, type Mock } from "vitest";
import * as launcherFiles from "../../daemon/schtasks-inspection-deadline.js";
import {
  buildHiddenLauncherScript,
  buildTaskScript,
  readScheduledTaskCommand,
  resolveStartupEntryPath,
} from "../../daemon/schtasks-layout.js";
import * as scheduler from "../../daemon/schtasks-state-probe.js";
import type { GatewayServiceState } from "../../daemon/service-types.js";
import type { readGatewayServiceState } from "../../daemon/service.js";
import { findUpdateGatewayStop } from "../../infra/update-run-gateway-stop.js";
import { getUpdateRun, recordUpdateRunStep } from "../../infra/update-run-ledger.js";
import { writeOpenClawPackageFixture } from "./update-cli-package.test-support.js";
import type { FinishUpdateParams } from "./update-command-finish-types.js";
import { finishUpdate } from "./update-command-post-update.js";
import { UpdateCommandFailure } from "./update-command-result.js";
import type { revalidateManagedGatewayServiceAfterUpdate as revalidate } from "./update-command-service-revalidation.js";

export function registerLoginItemTests(
  fixture: () => FinishUpdateParams,
  makeDir: (prefix: string) => string,
  mocks: { readService: Mock<typeof readGatewayServiceState>; revalidate: Mock; restart: Mock },
  revalidateManagedGatewayServiceAfterUpdate: typeof revalidate,
) {
  it.each(["terminal", "handoff"])("finishes a stopped login-item update: %s", async (owner) => {
    const params = fixture();
    const run = params.opts.run!;
    const root = makeDir("startup-package-");
    const entry = await writeOpenClawPackageFixture(root, "2026.9.3", { entrySource: "" });
    const node = path.join(root, "node.exe");
    // Two spellings of the same installed runtime, as with a Windows short path.
    params.packageUpdateNodeRunner = path.join(root, "selected-node.exe");
    await fs.writeFile(node, "fixture runtime");
    await fs.link(node, params.packageUpdateNodeRunner);
    params.result.root = params.root = root;
    params.controlPlaneUpdateSentinelMeta = {
      runId: run.runId,
      ...(owner === "handoff" ? { handoffId: "managed-handoff", root } : {}),
    };
    const env = { ...run.env, APPDATA: String.raw`C:\Users\test\AppData\Roaming` };
    const script = String.raw`C:\Users\test\.openclaw\gateway.cmd`;
    const programArguments = [
      node,
      "--max-old-space-size=3966",
      entry,
      "gateway",
      "--port",
      "18789",
    ];
    const files = new Map([
      [resolveStartupEntryPath(env, "vbs"), buildHiddenLauncherScript({ scriptPath: script })],
      [script, buildTaskScript({ programArguments })],
    ]);
    vi.spyOn(scheduler, "probeScheduledTaskState").mockReturnValue({ status: "missing" });
    vi.spyOn(launcherFiles, "readTaskFile").mockImplementation(async (file) => {
      const contents = files.get(file);
      if (contents === undefined) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      return contents;
    });
    const command = await readScheduledTaskCommand(env, {
      requireEffective: true,
      requireLoaded: true,
    });
    const state: GatewayServiceState = {
      env,
      installed: true,
      loadState: { status: "loaded" },
      running: false,
      runtime: { status: "stopped", systemd: { managerUid: 501 } },
      command,
    };
    params.preManagedServiceStop!.serviceEnv = env;
    params.preManagedServiceStop!.serviceUpdateVerdict =
      await revalidateManagedGatewayServiceAfterUpdate({ state, root });
    mocks.readService.mockResolvedValue(state);
    mocks.revalidate.mockImplementation(revalidateManagedGatewayServiceAfterUpdate);
    recordUpdateRunStep(run.runId, { step: "service-stop", status: "completed" }, run);
    const finished = finishUpdate(params, { candidateRuntime: true, adoptedFinalization: true });
    if (owner === "handoff") {
      await expect(finished).rejects.toBeInstanceOf(UpdateCommandFailure);
      expect(mocks.restart).toHaveBeenCalledOnce();
      expect(getUpdateRun(run.runId, run)?.status).not.toBe("succeeded");
      return;
    }
    await finished;
    const row = getUpdateRun(run.runId, run)!;
    expect(row).toMatchObject({ status: "succeeded", phase: "finished" });
    expect(row.origin.nextAction).toBe("To start the Gateway, run `openclaw gateway start`.");
    expect(row.verification.serviceRunning).toBe(false);
    expect(row.confirmedAtMs).toBeNull();
    expect(findUpdateGatewayStop([row])).toBeUndefined();
    expect(mocks.restart).not.toHaveBeenCalled();
  });
}
