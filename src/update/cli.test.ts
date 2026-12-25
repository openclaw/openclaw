import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import * as terminal from "../cli/terminal-interactivity.js";
import type * as UpdateCliShared from "../cli/update-cli/shared.js";
import * as prompts from "../commands/configure.shared.js";
import type * as ConfigMutate from "../config/mutate.js";
import { REDACTED_SENTINEL } from "../config/redact-snapshot.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { GatewayCredentialsRequiredError } from "../gateway/call-device-auth.js";
import type { CallGatewayOptions } from "../gateway/call-options.js";
import * as gatewayCall from "../gateway/call.js";
import { createAbortError } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import * as openclawRoot from "../infra/openclaw-root.js";
import type { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import * as updateRunReader from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { createUpdateRunRecordFixture } from "../infra/update-run-record.test-support.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import * as stateDatabaseCache from "../state/openclaw-state-db-cache.js";
import { createTempHomeEnv, type TempHomeEnv } from "../test-utils/temp-home.js";
import { splitShellArgs } from "../utils/shell-argv.js";
import { VERSION } from "../version.js";
import { markForwarding } from "./attach-launcher.js";
import { registerReleaseUpdateGatewayTests } from "./cli.gateway.test-support.js";
import {
  runReleaseUpdateCli,
  tryAdoptInstalledPackageForGateway,
  waitForReleaseUpdateFailure,
} from "./cli.js";
import * as installationIdentity from "./installation-identity.js";
import { TRIAL_BUDGET_MS, writeLauncher } from "./launcher.js";
import type { prepareUpdate } from "./run.js";
import { createTrialPending, resolvePrefix, switchLink, writeTrial } from "./store.js";
import * as releaseStore from "./store.js";
import type * as TargetModule from "./target.js";

vi.mock("../version.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../version.js")>()),
  VERSION: "2026.12.1",
}));

let home: TempHomeEnv;
let root: string;
const capabilities = vi.hoisted(() => [] as boolean[]);
beforeEach(async () => {
  home = await createTempHomeEnv("update-cli-identity-");
  root = path.join(home.home, "checkout");
  await fs.mkdir(root);
  await runCommandWithTimeout(["git", "init", root], { timeoutMs: 10_000 });
  packageTarget.version = VERSION;
});

const sent = vi.hoisted(() => [] as unknown[]);
const missingCredentials = vi.hoisted(() => ({ enabled: false }));
const updateRunFailure = vi.hoisted(() => ({ cause: undefined as (() => Error) | undefined }));
const install = vi.hoisted(() => ({ kind: "git", untrackedBranch: "" }));
const localRun = vi.hoisted((): Pick<UpdateRunRecord, "status" | "phase" | "origin"> => ({
  status: "skipped",
  phase: "finished",
  origin: {},
}));
const packageTarget = vi.hoisted(() => ({ version: "" }));
const confirmDowngrade = vi.hoisted(() =>
  vi.fn<() => Promise<"confirmed" | "cancelled" | "confirmation-required">>(),
);
const gatewayRunId = vi.hoisted(() => "e901d247-3929-4f73-94ef-0e54efbcfb73");
const createRun = vi.hoisted(() => vi.fn(async () => ({ runId: gatewayRunId })));
const mutateConfig = vi.hoisted(() => vi.fn());
vi.mock("node:timers/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:timers/promises")>();
  return { ...original, setTimeout: vi.fn(original.setTimeout) };
});
vi.mock("../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ConfigMutate>()),
  mutateConfigFileWithRetry: mutateConfig,
}));
vi.mock("../cli/update-cli/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof UpdateCliShared>()),
  requestUpdateDowngradeConfirmation: confirmDowngrade,
}));
vi.mock("./target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof TargetModule>()),
  resolveTarget: async () => ({
    kind: "package",
    spec: `openclaw@${packageTarget.version}`,
    version: packageTarget.version,
  }),
}));
vi.mock("../infra/update-install-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-install-status.js")>()),
  resolveStartupInstallStatus: async () => ({
    root: "/tmp/openclaw-checkout",
    status: {
      root: "/tmp/openclaw-checkout",
      installKind: install.kind,
      packageManager: "pnpm",
      git: install.untrackedBranch
        ? { sha: "b".repeat(40), branch: install.untrackedBranch, upstream: null }
        : { upstream: "origin/main", tag: "v2026.11.6", branch: null },
    },
    installReceipt: null,
  }),
}));
const prepared = vi.hoisted(() => [] as unknown[]);
const prepareReply = vi.hoisted(() =>
  vi.fn<typeof prepareUpdate>(async ({ admitTarget }) => {
    await admitTarget?.(false);
    await admitTarget?.(false);
    return { status: "current", version: "2026.11.6", pluginsChanged: false };
  }),
);
// mock-isolation: preparation builds a real release; this test checks only the channel it is given.
vi.mock("./run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run.js")>()),
  prepareUpdate: async (params: Parameters<typeof prepareUpdate>[0]) => {
    prepared.push(params);
    return prepareReply(params);
  },
}));
vi.mock("../infra/update-run-write.async.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-run-write.async.js")>()),
  createUpdateRunAsync: createRun,
}));
vi.mock("../infra/update-run-reader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-run-reader.js")>()),
  getUpdateRunAsync: async () =>
    createUpdateRunRecordFixture("run-cli", {
      ...localRun,
      before: { version: "2026.11.8" },
      reason: "already-current",
    }),
}));
const serviceInstalled = vi.hoisted(() => ({ value: true }));
// mock-isolation: the native service manager is external I/O; cases choose whether one is installed.
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  readGatewayServiceState: async () => ({
    installed: serviceInstalled.value,
    loadState: { status: serviceInstalled.value ? "loaded" : "not-loaded" },
    running: false,
    env: {},
    command: null,
  }),
}));
const runsGet = vi.hoisted(() => [] as Array<() => { run: Partial<UpdateRunRecord> | null }>);
const restartReply = vi.hoisted(() =>
  vi.fn(async (): Promise<{ ok: boolean; message?: string }> => ({ ok: true })),
);
const useWireGateway = vi.hoisted(() => ({ enabled: false }));
vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/call.js")>()),
  callGateway: async (request: CallGatewayOptions) => {
    if (useWireGateway.enabled) {
      const actual = await importOriginal<typeof import("../gateway/call.js")>();
      return actual.callGateway(request);
    }
    if (request.method === "gateway.restart.request") {
      await request.prepareDispatchCurrent?.();
      sent.push(request);
      return restartReply();
    }
    if (request.method === "update.run") {
      if (missingCredentials.enabled) {
        throw new GatewayCredentialsRequiredError({
          method: "update.run",
          configPath: "/tmp/openclaw-package/openclaw.json",
        });
      }
      request.onHelloOk?.({
        features: {
          capabilities: capabilities.shift()
            ? [GATEWAY_SERVER_CAPS.UPDATE_RUN_CONSENT_IDENTITY]
            : [],
        },
      } as Parameters<NonNullable<CallGatewayOptions["onHelloOk"]>>[0]);
      await request.prepareDispatchCurrent?.();
      request.assertDispatchCurrent?.();
      sent.push(structuredClone(request.params));
      if (updateRunFailure.cause) {
        throw updateRunFailure.cause();
      }
      return runsGet.length
        ? { runId: gatewayRunId, ok: true }
        : { runId: null, ok: false, message: "refused for the test" };
    }
    if (request.method === "update.runs.get" && runsGet.length) {
      const { run } = runsGet.shift()!();
      return { run: run ? createUpdateRunRecordFixture(gatewayRunId, run) : null };
    }
    throw new Error(`unexpected ${request.method}`);
  },
}));

afterEach(async () => {
  if (!useWireGateway.enabled) {
    vi.useRealTimers();
  }
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
  serviceInstalled.value = true;
  await home.restore();
  capabilities.length = 0;
  install.kind = "git";
  install.untrackedBranch = "";
  missingCredentials.enabled = false;
  updateRunFailure.cause = undefined;
  localRun.status = "skipped";
  localRun.phase = "finished";
  localRun.origin = {};

  confirmDowngrade.mockReset();
  createRun.mockClear();
  mutateConfig.mockReset();
  sent.length = 0;
  prepared.length = 0;
  prepareReply.mockReset();
  runsGet.length = 0;
  restartReply.mockReset();
  useWireGateway.enabled = false;
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

it("prepares a pinned commit locally from main without a tracking branch", async () => {
  const sha = "a".repeat(40);
  install.untrackedBranch = "main";
  await runReleaseUpdateCli({ json: true, yes: true, restart: false, runningRoot: root, sha });
  expect(prepared).toEqual([expect.objectContaining({ sha })]);
});

it("prepares a dev-channel pinned commit locally so channel persistence waits for consent", async () => {
  const sha = "a".repeat(40);
  prepareReply.mockImplementationOnce(async ({ admitTarget }) => {
    expect(mutateConfig).not.toHaveBeenCalled();
    await admitTarget?.(true);
    return { status: "current", version: VERSION, pluginsChanged: false };
  });
  await runReleaseUpdateCli({
    json: true,
    restart: true,
    runningRoot: root,
    channel: "dev",
    sha,
    timeoutMs: 5_000,
  });
  expect(sent).toEqual([]);
  expect(mutateConfig).toHaveBeenCalledTimes(1);
  expect(prepared).toEqual([
    expect.objectContaining({
      sha,
      requestedChannel: "dev",
      gitPin: { ref: sha, yes: undefined, json: true },
    }),
  ]);
});

it("retires shared-state custody before dispatching an update to the Gateway", async () => {
  const events: string[] = [];
  vi.spyOn(stateDatabaseCache, "releaseOpenClawStateDatabaseCustody").mockImplementation(
    async () => {
      expect(sent).toEqual([]);
      events.push("released");
    },
  );
  runsGet.push(() => ({
    run: { status: "succeeded", steps: [], after: {}, origin: {} },
  }));
  await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
  expect(events).toEqual(["released"]);
});

it("does not dispatch an update if shared-state custody cannot be released", async () => {
  vi.spyOn(stateDatabaseCache, "releaseOpenClawStateDatabaseCustody").mockRejectedValue(
    new Error("State custody could not be released"),
  );
  await expect(
    runReleaseUpdateCli({ json: true, restart: true, runningRoot: root }),
  ).rejects.toThrow("State custody could not be released");
  expect(sent).toEqual([]);
});

it("prepares one first-switch run without restarting or reopening state after trial publication", async () => {
  const readRun = vi
    .spyOn(updateRunReader, "getUpdateRunAsync")
    .mockRejectedValue(new Error("old reader opened state after publication"));
  prepareReply.mockImplementationOnce(async (params) => {
    expect(createRun).toHaveBeenCalledOnce();
    expect(mutateConfig).toHaveBeenCalledOnce();
    const record = createUpdateRunRecordFixture(params.runId, {
      status: "running",
      phase: "activating",
    });
    return { status: "pending", record };
  });
  await runReleaseUpdateCli({
    json: true,
    restart: false,
    runningRoot: root,
    channel: "dev",
    firstDevSwitch: {},
  });
  expect(prepared).toEqual([expect.objectContaining({ runId: gatewayRunId })]);
  expect(createRun).toHaveBeenCalledOnce();
  expect(mutateConfig).toHaveBeenCalledOnce();
  expect(sent).toEqual([]);
  expect(readRun).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

it("keeps a stable-tag checkout on stable when it updates without the Gateway", async () => {
  await runReleaseUpdateCli({ json: true, restart: false, runningRoot: root });
  expect(prepared).toEqual([expect.objectContaining({ channel: "stable" })]);
});

it("prepares this checkout itself instead of updating a remote Gateway", async () => {
  vi.stubEnv("OPENCLAW_GATEWAY_URL", "wss://remote.example.invalid");
  try {
    await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
    expect(sent).toEqual([]);
    expect(prepared).toEqual([expect.objectContaining({ runningRoot: root })]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps following the run while the restarting Gateway refuses connections", async () => {
  const { GatewayClientRequestError } = await import("../gateway/client.js");
  runsGet.push(
    () => {
      throw new GatewayClientRequestError({
        code: "UNAVAILABLE",
        retryable: true,
        message:
          "gateway rejected websocket upgrade (HTTP 503): Gateway websocket admission closed",
      });
    },
    () => ({
      run: {
        status: "succeeded",
        phase: "finished",
        steps: [],
        after: { version: "2.0.0" },
        origin: {},
      },
    }),
  );
  await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
  expect(process.exitCode).toBe(0);
});

it("follows the same update when shutdown aborts an in-flight status poll", async () => {
  const { createAgentRunRestartAbortError } = await import("../agents/run-termination.js");
  const { GatewayClientRequestError } = await import("../gateway/client.js");
  const { formatForLog } = await import("../gateway/ws-log.js");
  runsGet.push(
    () => {
      throw new GatewayClientRequestError({
        code: "UNAVAILABLE",
        message: formatForLog(createAgentRunRestartAbortError()),
      });
    },
    () => ({ run: { status: "succeeded", phase: "finished" } }),
  );
  await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
  expect(runsGet).toHaveLength(0);
  expect(sent).toHaveLength(1);
  expect(process.exitCode).toBe(0);
});

it("propagates unrelated non-retryable status errors", async () => {
  const { GatewayClientRequestError } = await import("../gateway/client.js");
  const failure = new GatewayClientRequestError({
    code: "UNAVAILABLE",
    message: "AbortError: agent run aborted",
  });
  runsGet.push(() => {
    throw failure;
  });
  await expect(runReleaseUpdateCli({ json: true, restart: true, runningRoot: root })).rejects.toBe(
    failure,
  );
  expect(sent).toHaveLength(1);
});

it.each(["missing", "committed", "unreadable"] as const)(
  "stops following when the Gateway preparing the update has exited (trial: %s)",
  async (trialFile) => {
    const { GatewayClientRequestError } = await import("../gateway/client.js");
    const owner = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await once(owner, "exit");
    const lock = path.join(resolvePrefix(), "releases", ".update.lock");
    await fs.mkdir(path.dirname(lock), { recursive: true });
    await fs.writeFile(
      lock,
      JSON.stringify({
        runId: gatewayRunId,
        pid: owner.pid,
        startedAt: Date.now(),
        deadlineMs: 60_000,
      }),
    );
    const unavailable = () => {
      throw new GatewayClientRequestError({
        code: "UNAVAILABLE",
        retryable: true,
        message: "gone",
      });
    };
    const finished = () => ({ run: { status: "succeeded" as const, phase: "finished" as const } });
    runsGet.push(unavailable, unavailable, finished);
    if (trialFile === "committed") {
      // A previous update's committed trial stays on disk and must not hide this exit.
      await fs.writeFile(
        path.join(path.dirname(lock), ".trial"),
        JSON.stringify({ runId: "earlier-run", phase: "committed" }),
      );
    }
    if (trialFile === "unreadable") {
      // An unreadable trial is inconclusive, so the CLI keeps polling until the run finishes.
      await fs.writeFile(path.join(path.dirname(lock), ".trial"), "{");
      await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
      expect(process.exitCode).toBe(0);
      return;
    }
    await expect(
      runReleaseUpdateCli({ json: true, restart: true, runningRoot: root }),
    ).rejects.toThrow(`The Gateway exited while preparing update ${gatewayRunId}.`);
    expect(runsGet).toHaveLength(2);
  },
);

it.each(["restart window", "--timeout", "reconnect", "last poll"] as const)(
  "reports a rollback when the restored Gateway cannot (ends by: %s)",
  async (end) => {
    const { GatewayClientRequestError } = await import("../gateway/client.js");
    const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    const local = end === "--timeout";
    const trial = await createTrialPending({
      runId: local ? "run-cli" : gatewayRunId,
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: "2026.11.10",
    });
    const failure = "new build failed to start";
    const reason = `${failure}; ${end === "reconnect" ? "v2026.11.9 is still running" : "the previous release was restored"}`;
    const outcome = {
      status: "rolled-back",
      ...(local ? {} : { reason: failure }),
      at: Date.now() - 120_000,
    } as const;
    await writeTrial({ ...trial, phase: "rolled-back", outcome });
    const target = { kind: "git", sha: "a".repeat(40) } as const;
    const running = () => ({
      run: {
        status: "running" as const,
        phase: "activating" as const,
        steps: [{ step: "activating", status: "in_progress" as const }],
        verification: { coreReady: true },
        target,
      },
    });
    const unavailable = () => {
      vi.setSystemTime(Date.now() + 35_000);
      throw new GatewayClientRequestError({ code: "UNAVAILABLE", retryable: true, message: "" });
    };
    if (local) {
      install.kind = "package";
      Object.assign(localRun, running().run);
      runsGet.push(unavailable, () => ({ run: null }), unavailable);
    } else if (end === "reconnect") {
      runsGet.push(running, unavailable, () => ({ run: { status: "failed", reason } }));
    } else if (end === "last poll") {
      runsGet.push(() => {
        vi.setSystemTime(Date.now() + 200_000);
        return running();
      });
    } else {
      runsGet.push(running, unavailable, running, unavailable, unavailable, unavailable);
    }
    await runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: local ? "/tmp/openclaw-package" : root,
      tag: local ? "2026.11.10" : undefined,
      timeoutMs: local ? 60_000 : 200_000,
    });
    expect(process.exitCode).toBe(1);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", reason }));
    if (end !== "reconnect") {
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          target,
          steps: [expect.objectContaining({ step: "activating", status: "failed" })],
          verification: { rollbackOutcome: { status: "succeeded", reason } },
        }),
      );
    }
    expect(runsGet).toHaveLength(end === "restart window" ? 1 : 0);
  },
);

registerReleaseUpdateGatewayTests(() => ({
  home,
  root,
  localRun,
  useWireGateway,
  createRun,
  prepared,
}));

it.each(["status", "restart"] as const)(
  "keeps the %s result when RPC cleanup settles after expiry",
  async (method) => {
    const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const deadline = Date.now() + 5_000;
    const record = createUpdateRunRecordFixture(gatewayRunId, { status: "succeeded" });
    if (method === "status") {
      runsGet.push(() => {
        vi.setSystemTime(deadline + 1);
        return { run: record };
      });
    } else {
      localRun.status = "running";
      localRun.phase = "activating";
      localRun.origin.releaseAdmission = {
        owner: "candidate",
        candidateVersion: VERSION,
        verdict: "admit",
        warnings: [],
      };
      restartReply.mockImplementationOnce(async () => {
        vi.setSystemTime(deadline + 1);
        return { ok: true };
      });
    }
    await runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      yes: true,
      tag: method === "restart" ? VERSION : undefined,
      timeoutMs: 5_000,
    });
    expect(json).toHaveBeenCalledWith(
      method === "status"
        ? record
        : expect.objectContaining({
            status: "running",
            phase: "activating",
            origin: localRun.origin,
          }),
    );
    expect(sent).toHaveLength(1);
    expect(process.exitCode).toBe(0);
  },
);

it("shows the Gateway's refusal when only plugins changed", async () => {
  prepareReply.mockResolvedValueOnce({ status: "current", version: VERSION, pluginsChanged: true });
  const message = "Restart the Gateway to finish the update.";
  restartReply.mockResolvedValueOnce({ ok: false, message });
  await expect(
    runReleaseUpdateCli({ json: true, restart: true, runningRoot: root, yes: true, tag: VERSION }),
  ).rejects.toThrow(message);
});

it("distinguishes completed plugin maintenance from an unconfirmed restart at expiry", async () => {
  const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const deadline = Date.now() + 5_000;
  prepareReply.mockImplementationOnce(async () => {
    vi.setSystemTime(deadline);
    return { status: "current", version: VERSION, pluginsChanged: true };
  });
  await expect(
    runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      yes: true,
      tag: VERSION,
      timeoutMs: 5_000,
    }),
  ).rejects.toThrow("Plugin maintenance completed, but the Gateway restart could not be confirmed");
  expect(sent).toEqual([]);
  expect(json).not.toHaveBeenCalled();
  expect(prepared).toHaveLength(1);
});

it("gives a short --timeout budget to the update request", async () => {
  await expect(
    runReleaseUpdateCli({ json: true, restart: true, runningRoot: root, timeoutMs: 5_000 }),
  ).rejects.toThrow("refused for the test");
  expect(sent).toEqual([{ timeoutMs: expect.any(Number) }]);
});

it("says the update is still running when the --timeout budget ends first", async () => {
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const deadline = Date.now() + 100;
  runsGet.push(() => {
    vi.setSystemTime(deadline);
    return { run: { status: "running", phase: "staging", steps: [], after: {}, origin: {} } };
  });
  await runReleaseUpdateCli({
    json: false,
    restart: true,
    runningRoot: root,
    timeoutMs: 100,
  });
  expect(error.mock.calls.map(([message]) => message)).toEqual([
    "The update did not finish in time. Run `openclaw update status` to see it.",
  ]);
  expect(process.exitCode).toBe(1);
});

it.each([true, false])(
  "reports activation expiry without changing JSON (json=%s)",
  async (json) => {
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const deadline = Date.now() + 5_000;
    runsGet.push(() => {
      vi.setSystemTime(deadline);
      return {
        run: {
          status: "running",
          phase: "activating",
          finishedAtMs: null,
          steps: [{ step: "notice:activating", status: "completed" }],
        },
      };
    });
    await runReleaseUpdateCli({ json, restart: true, runningRoot: root, timeoutMs: 5_000 });
    if (json) {
      expect(output).toHaveBeenCalledWith(
        expect.objectContaining({ status: "running", phase: "activating", finishedAtMs: null }),
      );
      expect(log).not.toHaveBeenCalled();
    } else {
      expect(log.mock.calls.map(([message]) => message)).toContain(
        "The CLI's update time limit ended, but the update is still switching to the new release and continues without the CLI. Run `openclaw update status` to see the result.",
      );
      expect(log.mock.calls.flat().join("\n")).not.toMatch(
        /notice:activating|starts the next time/,
      );
    }
    expect(process.exitCode).toBe(0);
  },
);

const nextStartScenarios = [
  "followed",
  "expired-before-restart",
  "restart-unconfirmed",
  "no-restart",
  "no-service",
] as const;
it.each(nextStartScenarios)(
  "reserves next-start guidance for --no-restart (%s)",
  async (scenario) => {
    const restart = scenario !== "no-restart";
    serviceInstalled.value = scenario !== "no-service";
    install.kind = "package";
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const deadline = Date.now() + 5_000;
    localRun.status = "running";
    localRun.phase = "activating";
    vi.spyOn(updateRunReader, "getUpdateRunAsync").mockResolvedValueOnce(
      createUpdateRunRecordFixture("run-cli", { ...localRun, after: { version: VERSION } }),
    );
    prepareReply.mockImplementationOnce(async () => {
      if (scenario === "expired-before-restart") {
        vi.setSystemTime(deadline);
      }
      return { status: "pending" };
    });
    if (scenario === "restart-unconfirmed" || scenario === "no-service") {
      restartReply.mockRejectedValueOnce(
        new GatewayCredentialsRequiredError({
          method: "gateway.restart.request",
          configPath: "/tmp/openclaw-package/openclaw.json",
        }),
      );
    }
    if (scenario === "followed") {
      runsGet.push(() => {
        vi.setSystemTime(deadline);
        return { run: { status: "running", phase: "activating", steps: [] } };
      });
    }
    await runReleaseUpdateCli({
      json: false,
      restart,
      runningRoot: "/tmp/openclaw-package",
      yes: true,
      tag: VERSION,
      timeoutMs: 5_000,
    });
    expect(
      log.mock.calls.flat().join("\n").includes("starts the next time the Gateway starts."),
    ).toBe(!restart);
    if (scenario === "no-service") {
      expect(log).toHaveBeenCalledWith(
        `OpenClaw ${VERSION} is prepared but not active: no Gateway service is installed. Start the Gateway with openclaw gateway run, or stop and rerun it if it is already running.`,
      );
    } else if (scenario === "expired-before-restart") {
      expect(log).toHaveBeenCalledWith(
        "The CLI's update time limit ended before requesting the Gateway restart; the update did not finish and the current version keeps serving. Run `openclaw update status` to see the result.",
      );
      expect(sent).toEqual([]);
    } else if (scenario === "restart-unconfirmed") {
      expect(log).toHaveBeenCalledWith(
        "The release is prepared, but the Gateway restart could not be confirmed. Run `openclaw update status` to see the result.",
      );
      expect(log.mock.calls.flat().join("\n")).not.toContain("continues without the CLI");
      expect(sent).toEqual([expect.objectContaining({ method: "gateway.restart.request" })]);
    } else if (restart) {
      expect(log).toHaveBeenCalledWith(expect.stringContaining("continues without the CLI"));
      expect(sent).toEqual([expect.objectContaining({ method: "gateway.restart.request" })]);
    }
    expect(process.exitCode).toBe(0);
  },
);

it.each(
  ([undefined, "stable"] as const).flatMap((storedChannel) =>
    (
      [
        "refused",
        "rejected",
        "unanswered",
        "failed",
        "local-failed",
        "rolled-back",
        "succeeded",
        "skipped",
        "running",
        "unknown",
        "lost-observation",
        "consent-failed",
      ] as const
    ).map((outcome) => ({ storedChannel, outcome })),
  ),
)(
  "persists the correct channel after $outcome (previous=$storedChannel)",
  async ({ storedChannel, outcome }) => {
    install.kind = "package";
    await fs.rm(path.join(root, ".git"), { recursive: true });
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    await fs.writeFile(
      configPath,
      JSON.stringify({ update: { channel: storedChannel, checkOnStart: false } }),
    );
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig.mockImplementation(actual.mutateConfigFileWithRetry);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    if (outcome === "consent-failed") {
      capabilities.push(false, true);
      runsGet.push(() => ({ run: { status: "succeeded" } }));
    }
    if (outcome === "local-failed") {
      const reason = "database-schema-preflight";
      prepareReply.mockImplementationOnce(async ({ admitTarget }) => {
        await admitTarget?.(false);
        return {
          status: "failed",
          reason,
          message: "Target schema is older",
          record: createUpdateRunRecordFixture(gatewayRunId, { status: "failed", reason }),
        };
      });
      vi.spyOn(updateRunReader, "getUpdateRunAsync").mockResolvedValueOnce(undefined);
    } else if (outcome === "rejected") {
      const { GatewayClientRequestError } = await import("../gateway/client.js");
      const message = "The Gateway rejected the token.";
      updateRunFailure.cause = () =>
        new GatewayClientRequestError({ code: "INVALID_REQUEST", message });
    } else if (outcome === "unanswered") {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
      updateRunFailure.cause = () => {
        vi.advanceTimersByTime(5_000);
        return createAbortError("gateway request aborted for update.run");
      };
    } else if (outcome !== "refused") {
      vi.useFakeTimers({ toFake: ["Date"] });
      const deadline = Date.now() + 5_000;
      runsGet.push(() => {
        vi.setSystemTime(deadline);
        if (outcome === "lost-observation") {
          throw new Error("The Gateway outcome is unavailable.");
        }
        return {
          run:
            outcome === "unknown"
              ? null
              : { status: outcome === "consent-failed" ? "failed" : outcome, phase: "staging" },
        };
      });
    }
    const update = runReleaseUpdateCli({
      json: true,
      restart: outcome !== "local-failed",
      runningRoot: root,
      channel: "beta",
      storedChannel,
      timeoutMs: 5_000,
      acceptCapabilities: outcome === "consent-failed",
    });
    const failures = {
      refused: "refused for the test",
      rejected: "The Gateway rejected the token.",
      unanswered: "openclaw update status",
      "lost-observation": "The Gateway outcome is unavailable.",
    };
    if (outcome in failures) {
      await expect(update).rejects.toThrow(failures[outcome as keyof typeof failures]);
    } else {
      await update;
    }
    if (outcome === "local-failed") {
      expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: gatewayRunId,
          status: "failed",
          reason: "database-schema-preflight",
        }),
      );
      expect(process.exitCode).toBe(1);
    }
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    const restore = ["refused", "rejected", "failed", "local-failed", "rolled-back"].includes(
      outcome,
    );
    expect(saved.update).toEqual({
      ...(restore ? storedChannel && { channel: storedChannel } : { channel: "beta" }),
      checkOnStart: false,
    });
  },
);

async function configureGatewayToken(
  token: unknown = "${UPDATE_TEST_GATEWAY_TOKEN}",
  secrets = {},
) {
  install.kind = "package";
  await fs.rm(path.join(root, ".git"), { recursive: true });
  const configPath = path.join(home.home, "openclaw.json");
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv("UPDATE_TEST_GATEWAY_TOKEN", undefined);
  const raw = JSON.stringify({ gateway: { auth: { mode: "token", token } }, secrets });
  await fs.writeFile(configPath, raw);
  const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
  mutateConfig.mockImplementation(actual.mutateConfigFileWithRetry);
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  return { raw, read: () => fs.readFile(configPath, "utf8") };
}

it.each([
  { cause: "a missing variable", expected: /variable UPDATE_TEST_GATEWAY_TOKEN is missing/ },
  {
    cause: "a missing variable on the first dev switch",
    options: { channel: "dev", firstDevSwitch: {} } as const,
    expected: /variable UPDATE_TEST_GATEWAY_TOKEN is missing/,
  },
  {
    cause: "a missing variable outside the provider allowlist",
    secrets: { providers: { default: { source: "env", allowlist: ["OTHER"] } } },
    expected: /variable UPDATE_TEST_GATEWAY_TOKEN is missing/,
  },
  {
    cause: "an unconfigured provider",
    token: { source: "env", provider: "unconfigured", id: "UPDATE_TEST_GATEWAY_TOKEN" },
    expected: /check that the secret provider is configured/,
  },
  {
    cause: "a reference the provider does not allow",
    token: { source: "env", provider: "default", id: "UPDATE_TEST_GATEWAY_TOKEN" },
    secrets: { providers: { default: { source: "env", allowlist: ["OTHER"] } } },
    expected:
      /variable UPDATE_TEST_GATEWAY_TOKEN is missing, empty or not allowed by its secret provider/,
  },
])(
  "explains $cause before the Gateway update saves a channel",
  async ({ cause, token, secrets, options, expected }) => {
    const config = await configureGatewayToken(token, secrets);
    const error = await runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      channel: "beta",
      yes: true,
      ...options,
    }).catch((caught: unknown) => caught);

    const message = formatErrorMessage(error);
    expect(message).toMatch(/No new version was activated\. gateway\.auth\.token/);
    expect(message).toMatch(expected);
    expect(message).toContain("--no-restart");
    expect(message).not.toContain("***");
    expect(message).not.toContain("OPENCLAW_GATEWAY_TOKEN");
    expect(message.includes("UPDATE_TEST_GATEWAY_TOKEN")).toBe(
      cause !== "an unconfigured provider",
    );
    expect(sent).toEqual([]);
    expect(prepared).toEqual([]);
    expect(await config.read()).toBe(config.raw);
  },
);

it.each([
  { current: true, restart: true, refused: false },
  { current: false, restart: true, refused: true },
  { current: false, restart: false, refused: false },
])(
  "needs the Gateway credential only for a tag that restarts it (current=$current, restart=$restart)",
  async ({ current, restart, refused }) => {
    const config = await configureGatewayToken();
    prepareReply.mockImplementationOnce(async (params) => {
      await params.admitTarget?.(current);
      return { status: "current", version: VERSION, pluginsChanged: false };
    });
    const update = runReleaseUpdateCli({
      json: true,
      restart,
      runningRoot: root,
      channel: "beta",
      tag: VERSION,
      yes: true,
    });

    if (refused) {
      await expect(update).rejects.toMatchObject({ reason: "gateway-credentials-unavailable" });
      expect(await config.read()).toBe(config.raw);
    } else {
      await update;
      expect(JSON.parse(await config.read()).update).toEqual({ channel: "beta" });
      expect(process.exitCode).toBe(0);
    }
    expect(sent).toEqual([]);
  },
);

it.each(["before", "during"] as const)(
  "stops an update whose time runs out %s the credential lookup",
  async (when) => {
    const config = await configureGatewayToken();
    vi.useFakeTimers({ toFake: ["Date"] });
    const expire = () => vi.setSystemTime(Date.now() + 5_000);
    const lookup = vi
      .spyOn(gatewayCall, "prepareLocalGatewayRestartConnection")
      .mockImplementation(async () => {
        expire();
        return undefined;
      });
    prepareReply.mockImplementationOnce(async (params) => {
      if (when === "before") {
        expire();
      }
      await params.admitTarget?.(false);
      return { status: "current", version: VERSION, pluginsChanged: false };
    });

    await expect(
      runReleaseUpdateCli({
        json: true,
        restart: true,
        runningRoot: root,
        channel: "beta",
        tag: VERSION,
        yes: true,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ reason: "timeout" });
    expect(lookup).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
    expect(await config.read()).toBe(config.raw);
  },
);

it.each([
  { path: "a current release", tag: VERSION },
  { path: "a Gateway request", tag: undefined },
])("restores the channel when time runs out while it is saved for $path", async ({ tag }) => {
  const config = await configureGatewayToken("test-token");
  const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
  const saved: unknown[] = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  mutateConfig.mockImplementation(async (params) => {
    const result = await actual.mutateConfigFileWithRetry(params);
    saved.push(JSON.parse(await config.read()).update?.channel);
    vi.setSystemTime(Date.now() + 5_000);
    return result;
  });
  if (tag) {
    prepareReply.mockImplementationOnce(async (params) => {
      await params.admitTarget?.(true);
      return { status: "current", version: VERSION, pluginsChanged: false };
    });
  }

  await expect(
    runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      channel: "beta",
      tag,
      yes: true,
      timeoutMs: 5_000,
    }),
  ).rejects.toMatchObject({ reason: "timeout" });
  expect(saved).toEqual(["beta", undefined]);
  expect(sent).toEqual([]);
});

it.each(["succeeded", "refused", "failed", "local-failed", "rolled-back"] as const)(
  "leaves openclaw.json untouched after %s when --channel already matches storedChannel",
  async (outcome) => {
    install.kind = "package";
    await fs.rm(path.join(root, ".git"), { recursive: true });
    const configPath = path.join(home.home, "openclaw.json");
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    const initialRaw = JSON.stringify({ update: { channel: "beta", checkOnStart: false } });
    await fs.writeFile(configPath, initialRaw);
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig.mockImplementation(actual.mutateConfigFileWithRetry);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    if (outcome === "local-failed") {
      const reason = "database-schema-preflight";
      prepareReply.mockImplementationOnce(async ({ admitTarget }) => {
        await admitTarget?.(false);
        return {
          status: "failed",
          reason,
          message: "Target schema is older",
          record: createUpdateRunRecordFixture(gatewayRunId, { status: "failed", reason }),
        };
      });
      vi.spyOn(updateRunReader, "getUpdateRunAsync").mockResolvedValueOnce(undefined);
    } else if (outcome !== "refused") {
      runsGet.push(() => ({ run: { status: outcome, phase: "staging" } }));
    }
    const update = runReleaseUpdateCli({
      json: true,
      restart: outcome !== "local-failed",
      runningRoot: root,
      channel: "beta",
      storedChannel: "beta",
      timeoutMs: 5_000,
    });
    if (outcome === "refused") {
      await expect(update).rejects.toThrow("refused for the test");
    } else {
      await update;
    }
    expect(mutateConfig).not.toHaveBeenCalled();
    expect(await fs.readFile(configPath, "utf8")).toBe(initialRaw);
  },
);

it.each(["refused", "failed"] as const)(
  "surfaces a config restore write failure after a known %s update",
  async (outcome) => {
    install.kind = "package";
    await fs.rm(path.join(root, ".git"), { recursive: true });
    const actual = await vi.importActual<typeof ConfigMutate>("../config/mutate.js");
    mutateConfig
      .mockImplementationOnce(actual.mutateConfigFileWithRetry)
      .mockRejectedValueOnce(new Error("Config storage is unavailable."));
    if (outcome === "failed") {
      runsGet.push(() => ({ run: { status: "failed" } }));
    }
    await expect(
      runReleaseUpdateCli({
        json: true,
        restart: true,
        runningRoot: root,
        channel: "beta",
        storedChannel: "stable",
      }),
    ).rejects.toThrow("Config storage is unavailable.");
  },
);

it.each([true, false])(
  "gates consent and checkout fields on the capability (%s)",
  async (supported) => {
    capabilities.push(supported);
    await expect(
      runReleaseUpdateCli({
        json: true,
        restart: true,
        runningRoot: root,
        acceptCapabilities: true,
      }),
    ).rejects.toThrow("refused for the test");
    expect(sent).toEqual([
      supported
        ? {
            checkout: { gitCommonDir: await fs.realpath(path.join(root, ".git")) },
            acceptCapabilities: true,
          }
        : {},
    ]);
  },
);

it("does not open the failure menu when only the Gateway credential is missing", async () => {
  const reason = "gateway-credentials-unavailable";
  prepareReply.mockResolvedValueOnce({
    status: "failed",
    reason,
    message: reason,
    record: createUpdateRunRecordFixture(gatewayRunId, { status: "failed", reason }),
  });
  vi.spyOn(terminal, "isTerminalInteractive").mockReturnValue(true);
  const select = vi.spyOn(prompts, "select").mockResolvedValue("dismiss");
  await runReleaseUpdateCli({ json: false, restart: true, runningRoot: root, tag: VERSION });
  expect(select).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it("offers recovery before exiting a failed interactive tagged update", async () => {
  const reason = "database-schema-preflight";
  prepareReply.mockResolvedValueOnce({
    status: "failed",
    reason,
    message: reason,
    record: createUpdateRunRecordFixture(gatewayRunId, { status: "failed", reason }),
  });
  vi.spyOn(terminal, "isTerminalInteractive").mockReturnValue(true);
  vi.spyOn(prompts, "select").mockResolvedValueOnce("report").mockResolvedValue("dismiss");
  vi.spyOn(prompts, "confirm").mockResolvedValue(false);
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  await runReleaseUpdateCli({ json: false, restart: true, runningRoot: root, tag: VERSION });
  expect(log).toHaveBeenCalledWith(expect.stringContaining(`Reason code: ${reason}`));
  expect(process.exitCode).toBe(1);
});

it.each([
  {
    cause: "missing",
    token: undefined,
    value: undefined,
    fix: "variable UPDATE_TEST_GATEWAY_TOKEN is missing",
  },
  {
    cause: "redacted",
    token: { source: "env", provider: "default", id: "UPDATE_TEST_GATEWAY_TOKEN" },
    value: REDACTED_SENTINEL,
    fix: "resolves to a redaction placeholder. Run openclaw doctor --fix",
  },
])(
  "prints the $cause credential without offering recovery actions",
  async ({ token, value, fix }) => {
    const config = await configureGatewayToken(token);
    vi.stubEnv("UPDATE_TEST_GATEWAY_TOKEN", value);
    prepareReply.mockImplementationOnce(async (params) => {
      const refusal: unknown = await params.admitTarget?.(false).catch((error: unknown) => error);
      const { reason, message } = refusal as UpdatePreMutationError; // SAFETY: the credential refuses this update.
      const record = createUpdateRunRecordFixture(gatewayRunId, {
        status: "failed",
        reason,
        origin: { nextAction: message },
      });
      return { status: "failed", reason, message, record };
    });
    vi.spyOn(terminal, "isTerminalInteractive").mockReturnValue(true);
    const select = vi.spyOn(prompts, "select").mockResolvedValue("dismiss");
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    await runReleaseUpdateCli({ json: false, restart: true, runningRoot: root, tag: VERSION });
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(fix));
    expect(select).not.toHaveBeenCalled();
    expect(await config.read()).toBe(config.raw);
    expect(process.exitCode).toBe(1);
  },
);

it("keeps the repair advice for a redacted Gateway credential", async () => {
  const config = await configureGatewayToken({
    source: "env",
    provider: "default",
    id: "UPDATE_TEST_GATEWAY_TOKEN",
  });
  vi.stubEnv("UPDATE_TEST_GATEWAY_TOKEN", REDACTED_SENTINEL);

  await expect(
    runReleaseUpdateCli({ json: true, restart: true, runningRoot: root, channel: "beta" }),
  ).rejects.toThrow("resolves to a redaction placeholder. Run openclaw doctor --fix");
  expect(sent).toEqual([]);
  expect(prepared).toEqual([]);
  expect(await config.read()).toBe(config.raw);
});

it.each([undefined, "beta"] as const)(
  "preserves a one-off package tag with saved channel %s",
  async (storedChannel) => {
    install.kind = "package";
    await runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: "/tmp/openclaw-package",
      tag: "2026.11.6",
      storedChannel,
      acceptCapabilities: true,
    });
    expect(sent).toEqual([]);
    expect(prepared).toEqual([
      expect.objectContaining({
        runningRoot: "/tmp/openclaw-package",
        channel: storedChannel ?? "stable",
        tag: "2026.11.6",
        acceptCapabilities: true,
      }),
    ]);
  },
);

it("updates an older Gateway before applying capability consent through its replacement", async () => {
  capabilities.push(false, true);
  runsGet.push(
    () => ({ run: { status: "succeeded", phase: "finished", steps: [], after: {}, origin: {} } }),
    () => ({ run: { status: "skipped", phase: "finished", steps: [], after: {}, origin: {} } }),
  );
  await runReleaseUpdateCli({
    json: true,
    restart: true,
    runningRoot: root,
    acceptCapabilities: true,
  });
  expect(sent).toEqual([
    {},
    {
      checkout: { gitCommonDir: await fs.realpath(path.join(root, ".git")) },
      acceptCapabilities: true,
    },
  ]);
  expect(prepared).toEqual([]);
  expect(process.exitCode).toBe(0);
});

it("does not claim consent was applied when the replacement Gateway still lacks support", async () => {
  capabilities.push(false, false);
  runsGet.push(() => ({
    run: {
      status: "succeeded",
      phase: "finished",
      steps: [],
      after: {},
      origin: {
        nextAction: "Run `node /installation-a/openclaw.mjs update --accept-capabilities`.",
      },
    },
  }));
  await expect(
    runReleaseUpdateCli({
      json: true,
      restart: true,
      runningRoot: root,
      acceptCapabilities: true,
    }),
  ).rejects.toThrow(
    "Capability consent was not applied because the updated Gateway does not support it. Run `node /installation-a/openclaw.mjs update --accept-capabilities`.",
  );
  expect(sent).toEqual([{}]);
  expect(prepared).toEqual([]);
});

it("keeps a global package inside a Git prefix on the package update path", async () => {
  const pkg = path.join(root, "lib", "node_modules", "openclaw");
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(pkg, "package.json"), '{"name":"openclaw"}');
  expect(await installationIdentity.detectUpdateInstall(pkg)).toEqual({ kind: "package" });
  expect(await installationIdentity.resolveUpdateInstallationIdentity(pkg)).toEqual({
    packageRoot: await fs.realpath(pkg),
  });
});

it("refuses --no-restart from another checkout before preparation or creating a trial", async () => {
  const installed = path.join(home.home, "installation-a");
  await fs.mkdir(installed);
  await fs.writeFile(path.join(installed, "package.json"), '{"name":"openclaw"}');
  await runCommandWithTimeout(["git", "init", installed], { timeoutMs: 10_000 });
  await fs.mkdir(resolvePrefix(), { recursive: true });
  await switchLink(installed);
  await expect(
    runReleaseUpdateCli({ json: true, restart: false, runningRoot: root }),
  ).rejects.toThrow(/Nothing changed\. .*To update that installation, run:/);
  expect(await fs.realpath(path.join(resolvePrefix(), "openclaw"))).toBe(
    await fs.realpath(installed),
  );
  await expect(fs.stat(path.join(resolvePrefix(), "releases", ".trial"))).rejects.toThrow();
  expect(prepared).toEqual([]);
});

it("lets an accessible Gateway take over an opaque first-conversion owner", async () => {
  vi.spyOn(installationIdentity, "checkUpdateInstallationSlot").mockRejectedValueOnce(
    new installationIdentity.UnverifiedForegroundUpdateOwnerError(123),
  );
  runsGet.push(() => ({
    run: { status: "succeeded", phase: "finished", steps: [], after: {}, origin: {} },
  }));
  await runReleaseUpdateCli({ json: true, restart: true, runningRoot: root });
  expect(sent).toEqual([{}]);
  expect(prepared).toEqual([]);
});

it.each([
  { restart: false },
  { restart: true, tag: "beta" },
  { restart: true, sha: "a".repeat(40) },
])("refuses opaque foreground ownership when RPC cannot carry the update: %j", async (opts) => {
  vi.spyOn(installationIdentity, "checkUpdateInstallationSlot").mockRejectedValueOnce(
    new installationIdentity.UnverifiedForegroundUpdateOwnerError(123),
  );
  await expect(runReleaseUpdateCli({ json: true, runningRoot: root, ...opts })).rejects.toThrow(
    "operator access",
  );
  expect(sent).toEqual([]);
  expect(prepared).toEqual([]);
  expect(createRun).not.toHaveBeenCalled();
});

it("shows why the Gateway refused the restart and keeps the prepared update", async () => {
  install.kind = "package";
  localRun.status = "running";
  localRun.phase = "activating";
  const trial = await createTrialPending({
    runId: "run-cli",
    target: "releases/new/openclaw",
    previous: "releases/old/openclaw",
    version: "2026.11.6",
  });
  const message = "Restart the Gateway to finish the update.";
  restartReply.mockResolvedValueOnce({ ok: false, message });
  await expect(
    runReleaseUpdateCli({
      json: false,
      restart: true,
      runningRoot: "/tmp/openclaw-package",
      tag: "2026.11.6",
    }),
  ).rejects.toThrow(message);
  expect(await releaseStore.readTrial()).toEqual(trial);
});

it("restarts the local Gateway after preparing an explicit package tag and follows its outcome", async () => {
  install.kind = "package";
  localRun.status = "running";
  localRun.phase = "activating";
  const releaseAdmission = {
    owner: "candidate",
    candidateVersion: "2026.11.6",
    verdict: "admit",
    warnings: [{ code: "configured-plugin-path-unavailable", message: "Plugin path is absent" }],
  } satisfies NonNullable<UpdateRunRecord["origin"]["releaseAdmission"]>;
  localRun.origin.releaseAdmission = releaseAdmission;
  const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  runsGet.push(() => ({
    run: {
      runId: gatewayRunId,
      status: "succeeded",
      phase: "finished",
      steps: [],
      after: { version: "2026.11.6" },
      origin: {},
    },
  }));
  await runReleaseUpdateCli({
    json: true,
    restart: true,
    runningRoot: "/tmp/openclaw-package",
    tag: "2026.11.6",
  });
  expect(sent).toEqual([
    expect.objectContaining({
      method: "gateway.restart.request",
      params: { reason: "update.run" },
    }),
  ]);
  expect(process.exitCode).toBe(0);
  expect(json).toHaveBeenCalledWith(
    expect.objectContaining({
      status: "succeeded",
      after: { version: "2026.11.6" },
      origin: { releaseAdmission },
    }),
  );
});

it.each([
  { yes: false, decision: "confirmation-required", code: 1 },
  { yes: false, decision: "cancelled", code: 0 },
  { yes: true, decision: "confirmed", code: 0 },
  { yes: false, decision: "confirmation-required", code: 1, selected: "2026.12.2" },
] as const)(
  "requires downgrade consent before admission (yes=$yes, decision=$decision, selected=$selected)",
  async ({ yes, decision, code, ...scenario }) => {
    install.kind = "package";
    packageTarget.version = "2000.1.1";
    let runningRoot = "/tmp/openclaw-package";
    if ("selected" in scenario) {
      packageTarget.version = VERSION;
      runningRoot = path.join(home.home, "package");
      const release = path.join(resolvePrefix(), "releases", "selected", "openclaw");
      for (const [folder, version] of [
        [runningRoot, VERSION],
        [release, scenario.selected],
      ] as const) {
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(
          path.join(folder, "package.json"),
          JSON.stringify({ name: "openclaw", version }),
        );
      }
      await switchLink(release);
      await markForwarding(runningRoot, await writeLauncher(resolvePrefix()));
    }
    confirmDowngrade.mockResolvedValueOnce(decision);
    const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    await runReleaseUpdateCli({
      json: true,
      restart: false,
      runningRoot,
      channel: "beta",
      yes,
    });
    expect(process.exitCode).toBe(code);
    if (yes) {
      expect(confirmDowngrade).not.toHaveBeenCalled();
      expect(prepared).toHaveLength(1);
    } else {
      expect(createRun).not.toHaveBeenCalled();
      expect(mutateConfig).not.toHaveBeenCalled();
      expect(prepared).toEqual([]);
      expect(json).toHaveBeenCalledWith({
        status: "skipped",
        reason: decision === "cancelled" ? "cancelled" : "downgrade-confirmation-required",
      });
    }
  },
);

it("prepares locally when the local Gateway has no usable credentials", async () => {
  missingCredentials.enabled = true;
  install.kind = "package";
  await runReleaseUpdateCli({
    json: true,
    restart: true,
    runningRoot: root,
    yes: true,
  });
  expect(prepared).toEqual([expect.objectContaining({ runningRoot: root })]);
  expect(process.exitCode).toBe(0);
});

const newerBunPackage = {
  manager: "bun",
  version: "2026.11.10",
  target: true,
  pending: false,
} as const;

it.each([
  { manager: "npm", version: "2026.11.10", target: true, action: undefined, pending: false },
  { manager: "npm", version: "2026.11.10", target: true, action: undefined, profile: "ops" },
  { manager: "npm", version: "2026.11.10", action: undefined, profile: "ops", typed: true },
  { manager: "npm", version: "2026.11.7", target: false, action: undefined, pending: false },
  { manager: "npm", version: "2026.11.10", target: true, action: "restart", pending: false },
  { manager: "npm", version: "2026.11.10", target: false, action: "start", pending: true },
  { ...newerBunPackage, action: "restart", failedBuild: "different-build" },
  { ...newerBunPackage, action: undefined, failedBuild: "installed" },
  { manager: "bun", version: "2026.11.7", target: false, action: "restart", pending: false },
] as const)(
  "lets the resident update from $manager $version without an implicit downgrade ($action, pending=$pending, profile=$profile, typed=$typed)",
  async (scenario) => {
    const { manager, version, action } = scenario;
    const typed = "typed" in scenario;
    const target = typed || scenario.target;
    const pending = "pending" in scenario && scenario.pending;
    const profile = "profile" in scenario ? scenario.profile : undefined;
    vi.stubEnv("OPENCLAW_PROFILE", profile);
    const npmPrefix = path.join(home.home, "npm");
    const globalDir =
      manager === "bun"
        ? path.join(home.home, ".bun", "install", "global")
        : path.join(npmPrefix, ...(process.platform === "win32" ? [] : ["lib"]));
    const frontend = path.join(globalDir, "node_modules", "openclaw");
    const npmBin = process.platform === "win32" ? npmPrefix : path.join(npmPrefix, "bin");
    const resident = path.join(resolvePrefix(), "releases", "resident", "openclaw");
    await fs.mkdir(frontend, { recursive: true });
    await fs.mkdir(resident, { recursive: true });
    await fs.mkdir(npmBin, { recursive: true });
    await fs.writeFile(path.join(npmBin, process.platform === "win32" ? "npm.cmd" : "npm"), "");
    await fs.writeFile(
      path.join(frontend, "package.json"),
      JSON.stringify({ name: "openclaw", version }),
    );
    await fs.writeFile(
      path.join(resident, "package.json"),
      JSON.stringify({ name: "openclaw", version: "2026.11.8" }),
    );
    await switchLink(resident);
    const receipt = path.join(home.home, "resident-update.json");
    const launcher = await writeLauncher(resolvePrefix());
    await fs.mkdir(path.join(resident, "dist"));
    const shared = path.join(frontend, ".openclaw-launcher");
    let olderRelease = "";
    if (profile) {
      await fs.writeFile(path.join(frontend, "release-launcher-profile.generated.mjs"), "");
      await fs.writeFile(shared, "/main/openclaw-launcher.mjs\n");
      const trial = path.join(resolvePrefix(), "releases", ".trial");
      const newTrial = JSON.stringify({ v: 2, runId: "older-release", phase: "pending" });
      olderRelease = `const target = process.argv.at(-1).slice(5);
        if (fs.statSync(target).isDirectory()) fs.writeFileSync(${JSON.stringify(shared)}, ${JSON.stringify(`${launcher}\n`)});
        fs.writeFileSync(${JSON.stringify(trial)}, ${JSON.stringify(newTrial)});
        for (let n = 0; n < 100 && !fs.existsSync(${JSON.stringify(`${shared}.${profile}`)}); n++) await new Promise((resolve) => setTimeout(resolve, 50));`;
    }
    await fs.writeFile(
      path.join(resident, "dist", "entry.js"),
      `import fs from "node:fs"; ${olderRelease} fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(process.argv.slice(2))); if (process.argv.includes("--json")) console.log(JSON.stringify({status:"running",runId:"fixture",phase:"activating"}));`,
    );
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const failedBuild = "failedBuild" in scenario ? scenario.failedBuild : undefined;
    if (pending || failedBuild) {
      const trial = await createTrialPending({
        runId: "prepared-without-forwarding",
        target: "releases/prepared/openclaw",
        previous: resident,
        version,
        buildId: failedBuild,
      });
      if (failedBuild) {
        await fs.mkdir(path.join(frontend, "dist"));
        await fs.writeFile(path.join(frontend, "dist/build-info.json"), '{"buildId":"installed"}');
        await writeTrial({ ...trial, phase: "rolled-back" });
      }
    }
    if (failedBuild === "installed") {
      vi.spyOn(openclawRoot, "resolveOpenClawPackageRoot").mockResolvedValue(frontend);
      await tryAdoptInstalledPackageForGateway({ json: false, action: "restart" });
      await expect(
        fs.stat(receipt),
        "ordinary restart must leave the rolled-back build alone",
      ).rejects.toMatchObject({ code: "ENOENT" });
      await markForwarding(frontend, launcher);
      const failure = await waitForReleaseUpdateFailure();
      const retry = failure?.match(/Run (.+) to retry this build\./u)?.[1];
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(`Run ${retry} to retry this build.`),
      );
      const [command, ...args] = splitShellArgs(retry ?? "") ?? [];
      expect(command).toBe("openclaw");
      const entry = path.join(frontend, "openclaw.mjs");
      const forwarder = new URL("../../release-launcher-forward.mjs", import.meta.url).href;
      await fs.writeFile(
        entry,
        `import {forwardToReleaseLauncher} from ${JSON.stringify(forwarder)}; await forwardToReleaseLauncher(new URL("./", import.meta.url));`,
      );
      const forwarded = await runCommandWithTimeout([process.execPath, entry, ...args], {
        timeoutMs: 10_000,
      });
      expect(forwarded.code, forwarded.stderr).toBe(0);
      expect(JSON.parse(await fs.readFile(receipt, "utf8"))).toEqual([
        "update",
        "--tag",
        `file:${frontend}`,
      ]);
      return;
    }
    if (action) {
      vi.spyOn(openclawRoot, "resolveOpenClawPackageRoot").mockResolvedValue(frontend);
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      expect(await tryAdoptInstalledPackageForGateway({ json: true, action })).toBe(
        pending ? "prepared-without-forwarding" : undefined,
      );
      expect(stdout).not.toHaveBeenCalled();
      if (!target && !pending) {
        await expect(fs.stat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await fs.readFile(path.join(frontend, ".openclaw-launcher"), "utf8")).toBe(
          `${launcher}\n`,
        );
        return;
      }
    } else {
      const tag = typed ? `file:${frontend}${path.sep}` : undefined;
      await runReleaseUpdateCli({ json: false, restart: true, runningRoot: frontend, tag });
    }
    if (pending) {
      await expect(fs.stat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(path.join(frontend, ".openclaw-launcher"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      return;
    }
    const args: string[] = JSON.parse(await fs.readFile(receipt, "utf8"));
    const archive = expect.stringMatching(/^file:.+\.tgz$/u);
    expect(args).toEqual([
      "update",
      ...(target ? ["--tag", profile ? archive : `file:${frontend}`] : []),
      ...(action ? ["--json", "--no-restart"] : []),
    ]);
    expect(prepared).toEqual([]);
    expect(sent).toEqual([]);
    expect(process.exitCode).toBe(0);
    if (profile) {
      expect(await fs.readFile(shared, "utf8")).toBe("/main/openclaw-launcher.mjs\n");
      expect(await fs.readFile(`${shared}.${profile}`, "utf8")).toBe(`${launcher}\n`);
    }
    if (!target) {
      expect(log).toHaveBeenCalledWith(expect.stringContaining("It was not downgraded"));
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`openclaw update --tag ${version}`));
      expect(await fs.readFile(path.join(frontend, ".openclaw-launcher"), "utf8")).toBe(
        `${path.join(resolvePrefix(), "openclaw-launcher.mjs")}\n`,
      );
    }
  },
);

it.each([
  { phase: "committed", status: "succeeded", expected: undefined },
  {
    phase: "rolled-back",
    status: "rolled-back",
    expected: "Update failed: Candidate crashed after migration.",
  },
] as const)(
  "settles adopted $phase trials without opening the ledger or RPC",
  async ({ phase, status, expected }) => {
    const trial = await createTrialPending({
      runId: "adopted-run",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: "2026.11.10",
    });
    await writeTrial({
      ...trial,
      phase,
      outcome: { status, reason: "Candidate crashed after migration.", at: Date.now() },
    });
    const readRun = vi.spyOn(updateRunReader, "getUpdateRunAsync");
    runsGet.push(() => {
      throw new Error("An adoption waiter must not call the Gateway");
    });
    expect(await waitForReleaseUpdateFailure()).toBe(expected);
    expect(readRun).not.toHaveBeenCalled();
    expect(runsGet).toHaveLength(1);
  },
);

it("reports when the sole prepared trial is no longer available", async () => {
  expect(await waitForReleaseUpdateFailure()).toBe(
    "The update trial is no longer available. Run `openclaw update status` to see the result.",
  );
});

it.each(["pending", "trial", "restoring"] as const)(
  "bounds an adopted restart waiting on a %s trial",
  async (phase) => {
    const trial = await createTrialPending({
      runId: "adopted-run",
      target: "releases/new/openclaw",
      previous: "releases/old/openclaw",
      version: "2026.11.10",
    });
    const now = Date.now();
    await writeTrial({ ...trial, phase, createdAt: now - TRIAL_BUDGET_MS - 1 });
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(now)
      .mockReturnValue(now + TRIAL_BUDGET_MS);
    expect(await waitForReleaseUpdateFailure()).toBe(
      "The update did not finish in time. Run `openclaw update status` to see it.",
    );
  },
);

it("waits for activation of an old pending trial instead of expiring its preparation clock", async () => {
  const trial = await createTrialPending({
    runId: "delayed-adoption",
    target: "releases/new/openclaw",
    previous: "releases/old/openclaw",
    version: "2026.11.10",
  });
  const readTrial = vi
    .spyOn(releaseStore, "readTrial")
    .mockResolvedValueOnce({ ...trial, createdAt: Date.now() - 2 * TRIAL_BUDGET_MS })
    .mockResolvedValue({ ...trial, phase: "committed" });
  expect(await waitForReleaseUpdateFailure()).toBeUndefined();
  expect(readTrial).toHaveBeenCalledTimes(2);
});

it("logs phases once and deduplicates preparation progress across the restart", async () => {
  install.kind = "package";
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  localRun.status = "running";
  localRun.phase = "activating";
  vi.spyOn(updateRunReader, "getUpdateRunAsync").mockResolvedValueOnce(
    createUpdateRunRecordFixture("run-cli", {
      ...localRun,
      steps: [{ step: "activating", status: "in_progress" }],
      after: { version: VERSION },
    }),
  );
  const loggedDuringPrepare: string[] = [];
  let observedRunId = "";
  prepareReply.mockImplementationOnce(async (params) => {
    observedRunId = params.runId;
    const emit = (phase: UpdateRunRecord["phase"], steps: UpdateRunRecord["steps"] = []) =>
      params.onProgress?.(
        createUpdateRunRecordFixture(params.runId, { status: "running", phase, steps }),
      );
    emit("requested", [{ step: "requested", status: "in_progress" }]);
    emit("staging");
    emit("staging", [{ step: "staging", status: "in_progress" }]);
    emit("staging", [{ step: "prepare:install", status: "in_progress" }]);
    emit("staging", [{ step: "prepare:install", status: "completed" }]);
    emit("staging", [{ step: "notice:ack", status: "completed" }]);
    emit("validating", [{ step: "validating", status: "in_progress" }]);
    emit("validating", [{ step: "candidate-release-check", status: "completed" }]);
    emit("activating", [{ step: "activating", status: "in_progress" }]);
    loggedDuringPrepare.push(...log.mock.calls.map(([message]) => String(message)));
    return { status: "pending" };
  });
  runsGet.push(
    () => ({
      run: {
        status: "running",
        phase: "activating",
        steps: [{ step: "activating", status: "in_progress" }],
      },
    }),
    () => ({
      run: { status: "succeeded", phase: "finished", after: { version: VERSION }, steps: [] },
    }),
  );

  await runReleaseUpdateCli({
    json: false,
    restart: true,
    runningRoot: "/tmp/openclaw-package",
    yes: true,
    tag: "./openclaw-next.tgz",
  });

  expect(loggedDuringPrepare).toEqual([
    `Update run: ${observedRunId}`,
    "requested",
    "staging",
    "staging: prepare:install",
    "staging",
    "validating",
    "validating: candidate-release-check",
    "activating",
  ]);
  const allLogged = log.mock.calls.map(([message]) => String(message));
  expect(allLogged.filter((line) => line === "activating")).toHaveLength(1);
  expect(json).not.toHaveBeenCalled();
});

it("routes preparation progress to stderr for --tag --json", async () => {
  install.kind = "package";
  const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  prepareReply.mockImplementationOnce(async (params) => {
    params.onProgress?.(
      createUpdateRunRecordFixture("run-cli", {
        status: "running",
        phase: "staging",
        steps: [{ step: "prepare:install", status: "in_progress" }],
      }),
    );
    return { status: "current", version: VERSION, pluginsChanged: false };
  });

  await runReleaseUpdateCli({
    json: true,
    restart: false,
    runningRoot: "/tmp/openclaw-package",
    yes: true,
    tag: "./openclaw-next.tgz",
  });

  expect(log).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledWith("staging: prepare:install");
  expect(json).toHaveBeenCalledTimes(1);
});
