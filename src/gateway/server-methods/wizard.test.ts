import fs from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { __setFsSafeTestHooksForTest } from "@openclaw/fs-safe/test-hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WizardStartResult } from "../../../packages/gateway-protocol/src/schema/wizard.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { waitForAbortSignal } from "../../infra/abort-signal.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getPluginCache,
  type PluginCache,
} from "../../plugins/plugin-cache.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../../plugins/runtime/generation-state.js";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import type { RuntimeEnv } from "../../runtime.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { WizardPrompter } from "../../wizard/prompts.js";
import type { WizardSession } from "../../wizard/session.js";
import {
  captureGatewayDeviceRevocation,
  invalidateGatewayDeviceRevocation,
} from "../device-revocation.js";
import { authorizationClient } from "../server-methods.authorization.test-support.js";
import {
  bindWizardLoginOwner,
  createWizardSessionTracker,
  keepWizardTerminalResult,
} from "../server-wizard-sessions.js";
import { gatewayProfile } from "../server/client-fixtures.test-support.js";

const setupTargetLock = vi.hoisted(() => ({
  beforeRelease: undefined as Promise<void> | undefined,
  releaseReached: undefined as (() => void) | undefined,
}));

vi.mock("../../infra/file-lock.js", async () => {
  const actual = await vi.importActual<typeof import("../../infra/file-lock.js")>(
    "../../infra/file-lock.js",
  );
  return {
    ...actual,
    withFileLock: async <T>(
      filePath: string,
      options: Parameters<typeof actual.acquireFileLock>[1],
      run: () => Promise<T>,
    ): Promise<T> => {
      const lock = await actual.acquireFileLock(filePath, options);
      try {
        return await run();
      } finally {
        setupTargetLock.releaseReached?.();
        await setupTargetLock.beforeRelease;
        await lock.release();
      }
    },
  };
});

import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { expectRpcError } from "./rpc-response.test-support.js";
import {
  runExclusiveSystemAgentSetupActivation,
  whenAdmittedWizardSessionSettled,
} from "./setup-admission.js";
import { systemAgentHandlers } from "./system-agent.js";
import type { GatewayRequestContext } from "./types.js";
import { type SetupWizardRunner, wizardHandlers } from "./wizard.js";

afterEach(() => __setFsSafeTestHooksForTest(undefined));

type WizardTestContext = Pick<
  GatewayRequestContext,
  "wizardSessions" | "wizardRunner" | "findRunningWizard" | "purgeWizardSession"
>;

function createWizardContext(wizardRunner: WizardTestContext["wizardRunner"]): WizardTestContext {
  return { ...createWizardSessionTracker(), wizardRunner };
}
function getSession(context: WizardTestContext, id: string | undefined) {
  return expectDefined(
    context.wizardSessions.get(expectDefined(id, "wizard session id")),
    "admitted wizard session",
  );
}

function readSuccessfulResponse(respond: ReturnType<typeof vi.fn>): Partial<WizardStartResult> {
  expect(respond).toHaveBeenCalledOnce();
  const [ok, result] = respond.mock.calls[0] ?? [];
  expect(ok).toBe(true);
  return expectDefined(result, "wizard result") as Partial<WizardStartResult>;
}

async function invokeWizard(
  method: string,
  params: Record<string, unknown>,
  context: WizardTestContext,
): Promise<Partial<WizardStartResult>> {
  return readSuccessfulResponse(await callWizard(method, params, context));
}

async function callWizard(
  method: string,
  params: Record<string, unknown>,
  context: WizardTestContext,
  respond = vi.fn(),
  hasCurrentClientAuthority?: () => boolean,
  client?: ReturnType<typeof authorizationClient>,
) {
  const handlers =
    method === "computer.status"
      ? (await import("./computer.js")).computerHandlers
      : wizardHandlers;
  await expectDefined(
    handlers[method],
    method,
  )({ params, respond, context, hasCurrentClientAuthority, client } as never);
  return respond;
}

async function startWizard(context: WizardTestContext) {
  const result = await invokeWizard("wizard.start", { mode: "local" }, context);
  expect(result).toMatchObject({ status: "running" });
  return result;
}

function expectBusy(respond: ReturnType<typeof vi.fn>, extra = {}) {
  expectRpcError(respond, {
    code: "UNAVAILABLE",
    details: { code: "SETUP_ADMISSION_BUSY" },
    ...extra,
  });
}

function expectStatus(respond: ReturnType<typeof vi.fn>, status: string) {
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ status }), undefined);
}

function suspendedWizard(runnerSettled: Promise<void>, terminal = "done") {
  return createWizardContext(async (_opts, _runtime, prompter) => {
    prompter.progress("working");
    await runnerSettled;
    if (terminal === "error") {
      throw new Error("Provider rejected sign-in");
    }
  });
}

async function cancelWizardSessions(sessions: Map<string, WizardSession>) {
  for (const session of sessions.values()) {
    session.cancel();
    await whenAdmittedWizardSessionSettled(session);
  }
}

it.each(["wizard.next", "wizard.cancel", "wizard.status"] as const)(
  "returns structured details from %s",
  async (method) => {
    const respond = await callWizard(
      method,
      { sessionId: "expired" },
      createWizardContext(vi.fn()),
    );
    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith(false, undefined, {
      code: "INVALID_REQUEST",
      message: "wizard not found",
      details: { code: "WIZARD_NOT_FOUND" },
    });
  },
);

async function withHostedDesktop(
  run: (
    fixture: ReturnType<typeof desktopRpc> & {
      file: string;
      passiveStatus: () => Promise<unknown>;
      service: import("../desktop/computer-service.js").GatewayComputerService;
      check: ReturnType<
        typeof vi.fn<typeof import("../desktop/computer-process.js").checkNativeGatewayDesktop>
      >;
    },
  ) => Promise<void>,
  manual = false,
) {
  const { withTempHome } = await import("openclaw/plugin-sdk/test-env");
  const { resolveConfigPath } = await import("../../config/paths.js");
  const { resetConfigRuntimeState } = await import("../../config/io.js");
  const machine = await import("../../infra/current-machine-identity.js");
  const processOwner = await import("../desktop/computer-process.js");
  const { computerCapabilities } = await import("../desktop/computer.test-support.js");
  const { createGatewayComputerService } = await import("../desktop/computer-service.js");
  const { closeOpenClawStateDatabaseAsync } = await import("../../state/openclaw-state-db.js");
  const path = await import("node:path");
  const { mockProcessPlatform } = await import("../../test-utils/vitest-spies.js");
  const platform = mockProcessPlatform("linux");
  try {
    await withTempHome(async (home) => {
      const dir = path.join(home, ".openclaw");
      await fs.mkdir(dir, { recursive: true });
      vi.stubEnv("OPENCLAW_STATE_DIR", dir);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(dir, "openclaw.json"));
      resetConfigRuntimeState();
      const file = resolveConfigPath();
      const cfg = {
        gateway: { mode: "local" as const },
        ...(manual ? { plugins: { entries: { "cua-computer": { enabled: true } } } } : {}),
        agents: { defaults: { model: "openai/gpt-6-astra" } },
      };
      await fs.writeFile(file, JSON.stringify(cfg));
      using identity = vi
        .spyOn(machine, "readProcessMachineIdentity")
        .mockReturnValue("example-host");
      using check = vi
        .spyOn(processOwner, "checkNativeGatewayDesktop")
        .mockResolvedValue(
          computerCapabilities({ id: "cua-computer", label: "Example", generation: "test" }, [
            "screenshot",
            "type",
            "left_click",
          ]),
        );
      const registry = createEmptyPluginRegistry();
      let accepted: import("../config-reload-status.types.js").AcceptedGatewaySource | undefined;
      const service = createGatewayComputerService({
        getAcceptedSource: () => accepted,
        getConfig: () => cfg,
        getPluginRegistry: () => registry,
      });
      const runner = vi.fn();
      const context = { ...createWizardContext(runner), gatewayComputerService: service };
      const client = authorizationClient("desktop", ["operator.admin"], {
        internal: { isLocalClient: true },
      });

      const authority = captureGatewayDeviceRevocation(
        context,
        { deviceId: "fixture" },
        () => true,
      );
      try {
        const passiveStatus = async () => {
          accepted = {
            path: file,
            hash: null,
            config: JSON.parse(await fs.readFile(file, "utf8")),
          };
          const respond = await callWizard(
            "computer.status",
            { probe: false, includeDesktop: true },
            context,
            vi.fn(),
            authority.isCurrent,
            client,
          );
          expect(respond).toHaveBeenCalledExactlyOnceWith(true, expect.anything());
          return respond.mock.calls[0]?.[1];
        };
        await run({
          ...desktopRpc(context, client, authority.isCurrent),
          file,
          check,
          service,
          passiveStatus,
        });
        if (!manual) {
          expect(identity).toHaveBeenCalled();
        }
        expect(runner).not.toHaveBeenCalled();
      } finally {
        authority.release();
        await cancelWizardSessions(context.wizardSessions);
        await service.close();
        await closeOpenClawStateDatabaseAsync();
      }
    });
  } finally {
    platform.mockRestore();
    vi.unstubAllEnvs();
    resetConfigRuntimeState();
  }
}
it("revokes through successive requests on the same live ingress binding", async () => {
  await withHostedDesktop(async ({ context, start, file, passiveStatus }) => {
    const { createGatewayControlUiIngressFactory } =
      await import("../remote-control-ui-ingress.js");
    const { captureComputerConsent, hasStoredComputerConsent } =
      await import("../desktop/computer-consent.js");
    const grant = await start("setup");
    let saved = await grant.next("allow");
    while (saved.step?.type === "progress") {
      saved = await grant.next();
    }
    expect(saved.desktopOutcome).toBe("saved");
    expect(await hasStoredComputerConsent(file)).toBe(true);
    const selection = JSON.parse(await fs.readFile(file, "utf8")).desktop.computer;
    const permitted = expectDefined(await captureComputerConsent(selection, file), "live consent");
    expect(await permitted()).toBe(true);
    const lifetime = new AbortController();
    const getRuntimeConfig = () => ({});
    const { createContext } = await import("../server-plugin-in-process-dispatch.test-support.js");
    const gateway = Object.assign(createContext(), context);
    gateway.resolveGatewayContext = () => gateway;
    const factory = createGatewayControlUiIngressFactory({
      pluginId: "test-plugin",
      signal: lifetime.signal,
      assertCurrent: () => lifetime.signal.throwIfAborted(),
      host: {
        controlUiBasePath: "/",
        getResolvedAuth: () => ({ mode: "token", token: "synthetic", allowTailscale: false }),
        getRuntimeConfig,
        resolveGatewayContext: gateway.resolveGatewayContext,
        signal: lifetime.signal,
        admissionSignal: lifetime.signal,
        handleRequest: vi.fn(),
        handleSandboxRequest: vi.fn(),
        handleUpgrade: vi.fn(),
      },
    });
    const bind = (signal = lifetime.signal) =>
      factory.bindPrincipal({
        audienceId: "desktop-test",
        principal: { kind: "owner" },
        operatorScopeCeiling: ["operator.admin"],
        signal,
        assertCurrent: () => signal.throwIfAborted(),
      });
    try {
      const owner = await bind();
      const peer = await bind();
      const off = { flow: "desktop", desktopAction: "off" };
      const abandoned = await peer.request<WizardStartResult>("wizard.start", off);
      const pending = getSession(context, abandoned.sessionId);
      await peer.close();
      await whenAdmittedWizardSessionSettled(pending);
      expect(pending.getStatus()).toBe("error");
      expect(pending.getError()).toBe("Desktop setup stopped. Refresh desktop status.");
      expect(pending.getDesktopOutcome()).toBe("unchanged");
      await expect(
        peer.request("wizard.next", { sessionId: abandoned.sessionId }),
      ).rejects.toThrow();
      const replacement = await bind();
      await expect(
        replacement.request("wizard.next", { sessionId: abandoned.sessionId }),
      ).rejects.toThrow("wizard not found");
      const cancelled = await replacement.request<WizardStartResult>("wizard.start", off);
      const cancelling = getSession(context, cancelled.sessionId);
      expect(
        await replacement.request("wizard.cancel", { sessionId: cancelled.sessionId }),
      ).toMatchObject({ desktopOutcome: "unchanged" });
      await whenAdmittedWizardSessionSettled(cancelling);
      expect(await permitted()).toBe(true);
      const grantSignal = new AbortController();
      const temporary = await bind(grantSignal.signal);
      const handle = await temporary.openControlUi({
        publicOrigin: "https://ui.example.test",
        sandboxOrigin: "https://sandbox.example.test",
        frameAncestors: ["https://host.example.test"],
      });
      const opened = await handle.requestGateway<WizardStartResult>("wizard.start", off);
      const active = getSession(context, opened.sessionId);
      const resume = { sessionId: opened.sessionId };
      await expect(temporary.request("wizard.next", resume)).rejects.toThrow("wizard not found");
      expect(await handle.requestGateway("wizard.status", resume)).toMatchObject({
        status: "running",
      });
      grantSignal.abort();
      await whenAdmittedWizardSessionSettled(active);
      await expect(handle.requestGateway("wizard.next", resume)).rejects.toThrow();
      await handle.close();
      expect(await permitted()).toBe(true);
      const request = new AbortController();
      const initial = await owner.request<WizardStartResult>("wizard.start", off, {
        signal: request.signal,
      });
      const { sessionId } = initial;
      expect(initial.step?.type).toBe("note");
      const next = { sessionId, answer: { stepId: initial.step?.id } };
      await expect(replacement.request("wizard.next", next)).rejects.toThrow("wizard not found");
      request.abort();
      await expect(replacement.request("wizard.start", off)).rejects.toMatchObject({
        details: { code: "SETUP_ADMISSION_BUSY" },
      });
      expect(await owner.request("wizard.start", off)).toEqual(initial);
      await owner.request("wizard.next", next);
      const choice = await owner.request<WizardStartResult>("wizard.next", { sessionId });
      expect(choice.step?.initialValue).toBe("skip");
      expect(await permitted()).toBe(true);
      const receipt = await owner.request<WizardStartResult>("wizard.next", {
        sessionId,
        answer: { stepId: choice.step?.id, value: "off" },
      });
      expect(receipt.step?.message).toContain("as Off");
      await expect(owner.request("wizard.start", off)).rejects.toMatchObject({
        details: { code: "SETUP_ADMISSION_BUSY" },
      });
      expect(await permitted()).toBe(false);
      expect(await hasStoredComputerConsent(file)).toBe(false);
      expect(
        await owner.request("wizard.next", { sessionId, answer: { stepId: receipt.step?.id } }),
      ).toMatchObject({ desktopOutcome: "off" });
      expect(JSON.parse(await fs.readFile(file, "utf8")).desktop.computer).toBe("off");
      await expect(owner.request("wizard.cancel", { sessionId })).rejects.toThrow(
        "wizard not found",
      );
      await passiveStatus();
      expect(
        await owner.request("computer.status", { probe: false, includeDesktop: true }),
      ).toMatchObject({ desktop: { selection: "off", approval: "missing" } });
    } finally {
      lifetime.abort();
    }
  });
});

function desktopRpc(
  context: WizardTestContext,
  client: ReturnType<typeof authorizationClient>,
  isCurrent: () => boolean,
) {
  let caller = client;
  const rpc = async (method: string, params: Record<string, unknown>) =>
    readSuccessfulResponse(await callWizard(method, params, context, vi.fn(), isCurrent, caller));
  const start = async (desktopAction?: string) => {
    const initial = await rpc(
      "wizard.start",
      desktopAction ? { flow: "desktop", desktopAction } : { flow: "setup", mode: "local" },
    );
    const sessionId = initial.sessionId;
    let result = initial;
    const next = async (value?: string) => {
      result = await rpc("wizard.next", {
        sessionId,
        ...(result.step?.type === "progress" ? {} : { answer: { stepId: result.step?.id, value } }),
      });
      return result;
    };
    expect(initial.step?.type).toBe("note");
    if (desktopAction) {
      expect(initial.step?.message).not.toContain("configure --section");
    }
    expect((await next()).step?.initialValue).toBe("skip");
    return { next, sessionId, disclosure: initial.step?.message };
  };

  return {
    context,
    client,
    rpc,
    start,
    switchToRemote: () => {
      caller = authorizationClient("remote", ["operator.admin"]);
    },
  };
}
function useFullDesktopSetup(context: WizardTestContext, file: string) {
  context.wizardRunner = async (opts, _runtime, prompter) => {
    const { desktopPrompter } = await import("../../wizard/desktop-prompter.js");
    const { setupGatewayDesktop } = await import("../../wizard/setup.desktop.js");
    await setupGatewayDesktop({
      config: JSON.parse(await fs.readFile(file, "utf8")),
      configPath: file,
      agentId: "main",
      prompter: desktopPrompter(prompter, opts.desktopSetupScope?.signal),
      scope: opts.desktopSetupScope,
    });
  };
}

it.each(["disclosure", "disconnected choice"])(
  "expires the first hosted desktop %s before approval",
  async (stage) => {
    await withHostedDesktop(async ({ context, file, check }) => {
      const { hasStoredComputerConsent } = await import("../desktop/computer-consent.js");
      const original = await fs.readFile(file, "utf8");
      useFullDesktopSetup(context, file);
      const connection = new AbortController();
      const local = authorizationClient("local", ["operator.admin"], {
        internal: { isLocalClient: true },
        connectionSignal: connection.signal,
      });
      const peer = authorizationClient("peer", ["operator.admin"], {
        internal: { isLocalClient: true },
      });
      const { rpc } = desktopRpc(context, local, () => !connection.signal.aborted);
      const begin = () =>
        callWizard(
          "wizard.start",
          { flow: "setup", mode: "local" },
          context,
          vi.fn(),
          undefined,
          peer,
        );
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "desktop.answer": 4000 }));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const initial = await rpc("wizard.start", { flow: "setup", mode: "local" });
        const { sessionId } = initial;
        const session = getSession(context, sessionId);
        let step = expectDefined(initial.step, "disclosure");
        expect(step.type).toBe("note");
        if (stage === "disconnected choice") {
          await vi.advanceTimersByTimeAsync(3999);
          step = expectDefined(
            (await rpc("wizard.next", { sessionId, answer: { stepId: step.id } })).step,
            "choice",
          );
          expect(step.initialValue).toBe("skip");
          connection.abort();
        }
        await vi.advanceTimersByTimeAsync(3999);
        expectBusy(await begin());
        await vi.advanceTimersByTimeAsync(1);
        expect(session.getStatus()).toBe("cancelled");
        await whenAdmittedWizardSessionSettled(session);
        expect(session.getDesktopOutcome()).toBeUndefined();
        expectRpcError(
          await callWizard(
            "wizard.next",
            { sessionId, answer: { stepId: step.id, value: "allow" } },
            context,
            vi.fn(),
            undefined,
            peer,
          ),
          { code: "INVALID_REQUEST", message: "wizard not running" },
        );
        const other = desktopRpc(context, peer, () => true);
        const run = context.wizardRunner;
        context.wizardRunner = async (...args) => {
          await run(...args);
          await args[2].note("Tool profile");
        };
        const next = await other.start();
        expect((await next.next("skip")).step?.message).toBe("Tool profile");
        await vi.advanceTimersByTimeAsync(4001);
        expect(await next.next()).toMatchObject({ done: true, status: "done" });
        expect(check).not.toHaveBeenCalled();
        const active = await other.start();
        const entered = createDeferred<AbortSignal>();
        check.mockImplementationOnce(async ({ signal }) => {
          entered.resolve(signal);
          await waitForAbortSignal(signal);
          throw new Error("Desktop check cancelled");
        });
        expect((await active.next("allow")).step?.type).toBe("progress");
        const signal = await entered.promise;
        await vi.advanceTimersByTimeAsync(4001);
        expect(signal.aborted).toBe(false);
        expect(await other.rpc("wizard.cancel", { sessionId: active.sessionId })).toMatchObject({
          status: "cancelled",
        });
        expect(signal.aborted).toBe(true);
        expect(await fs.readFile(file, "utf8")).toBe(original);
        expect(await hasStoredComputerConsent(file)).toBe(false);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(context.wizardSessions.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

it.each(["inline", "disconnected follow-up"])(
  "expires an unanswered %s prompt after desktop approval",
  async (stage) => {
    await withHostedDesktop(async ({ context, file }) => {
      const { hasStoredComputerConsent } = await import("../desktop/computer-consent.js");
      useFullDesktopSetup(context, file);
      const run = context.wizardRunner;
      context.wizardRunner = async (...args) => {
        await run(...args);
        await args[2].note("Tool profile");
      };
      const connection = new AbortController();
      const local = authorizationClient("local", ["operator.admin"], {
        internal: { isLocalClient: true },
        connectionSignal: connection.signal,
      });
      const remote = authorizationClient("remote", ["operator.admin"]);
      const grant = captureGatewayDeviceRevocation(
        context,
        { deviceId: "fixture", role: "operator" },
        () => !connection.signal.aborted,
        connection.signal,
      );
      try {
        const setup = await desktopRpc(context, local, grant.isCurrent).start();
        const session = getSession(context, setup.sessionId);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        let view = await setup.next("allow");
        while (view.step?.type === "progress") {
          view = await setup.next();
        }
        expect(view.step?.initialValue).toBe("continue");
        if (stage !== "inline") {
          await vi.advanceTimersByTimeAsync(60_000);
          view = await setup.next("continue");
          expect(view.step?.message).toBe("Tool profile");
          connection.abort();
        }
        await vi.advanceTimersByTimeAsync(25 * 60_000 - 1);
        expectBusy(
          await callWizard(
            "wizard.start",
            { flow: "desktop", desktopAction: "off" },
            context,
            vi.fn(),
            undefined,
            remote,
          ),
        );
        await vi.advanceTimersByTimeAsync(1);
        expect(session.getStatus()).toBe("cancelled");
        await whenAdmittedWizardSessionSettled(session);
        expect(session.getError()).toContain("Gateway desktop access was saved");
        expectRpcError(
          await callWizard(
            "wizard.next",
            { sessionId: setup.sessionId, answer: { stepId: view.step?.id, value: "continue" } },
            context,
            vi.fn(),
            undefined,
            remote,
          ),
          { code: "INVALID_REQUEST", message: "wizard not running" },
        );
        expect(await hasStoredComputerConsent(file)).toBe(true);
        if (stage === "inline") {
          expect(
            await desktopRpc(context, local, grant.isCurrent).rpc("wizard.next", {
              sessionId: setup.sessionId,
            }),
          ).toMatchObject({
            status: "cancelled",
            error: expect.stringContaining("Gateway desktop access was saved"),
          });
          expect(context.wizardSessions.size).toBe(0);
        }
        const revoke = await desktopRpc(context, remote, () => true).start("off");
        await revoke.next("off");
        expect((await revoke.next()).desktopOutcome).toBe("off");
        expect(await hasStoredComputerConsent(file)).toBe(false);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(context.wizardSessions.size).toBe(0);
      } finally {
        grant.release();
        vi.useRealTimers();
      }
    });
  },
);

it.each(["cancelled", "error"])("reports settled inline Off on %s", async (status) => {
  await withHostedDesktop(async ({ context, file, start, rpc }) => {
    const disabled = status === "cancelled";
    if (disabled) {
      const cfg = JSON.parse(await fs.readFile(file, "utf8"));
      cfg.gateway.reload = { mode: "off" };
      await fs.writeFile(file, JSON.stringify(cfg));
    }
    useFullDesktopSetup(context, file);
    const run = context.wizardRunner;
    context.wizardRunner = async (...args) => {
      await run(...args);
      throw new Error("Fixture finalization failed");
    };
    const setup = await start();
    let view = await setup.next("allow");
    while (view.step?.type === "progress") {
      view = await setup.next();
    }
    expect(view.step?.initialValue).toBe("continue");
    const notice = (await setup.next("off")).step?.message;
    expect(notice).toContain(disabled ? "Restart the Gateway" : "until it reloads");
    expect(JSON.parse(await fs.readFile(file, "utf8")).desktop.computer).toBe("off");
    const terminal = disabled
      ? await rpc("wizard.cancel", { sessionId: setup.sessionId })
      : await setup.next();
    expect(terminal.status).toBe(status);
    expect(terminal.error).toContain("Saved Gateway desktop control as Off.");
    expect(terminal.error).toContain(disabled ? "Restart the Gateway" : "until it reloads");
    expect(terminal.error).not.toContain("was turned off");
  });
});

it("releases a saved desktop grant for a different administrator to revoke", async () => {
  await withHostedDesktop(async ({ context, client, start, file, passiveStatus, check }) => {
    const { hasStoredComputerConsent } = await import("../desktop/computer-consent.js");
    const { sendAuthorizationRequest } =
      await import("../server-methods.authorization.test-support.js");
    expectRpcError(
      await sendAuthorizationRequest(
        "wizard.start",
        { flow: "desktop", desktopAction: "off" },
        { scopes: ["operator.read"], context },
      ),
      { code: "FORBIDDEN" },
    );
    const remote = authorizationClient("remote", ["operator.admin"]);
    const other = desktopRpc(context, remote, () => true);
    const grant = await start("setup");
    expect(grant.disclosure).toContain("approve permissions");
    const stale = {
      sessionId: grant.sessionId,
      answer: { stepId: getSession(context, grant.sessionId).getCurrentStep()?.id, value: "allow" },
    };
    expectRpcError(await callWizard("wizard.next", stale, context, vi.fn(), undefined, remote), {
      code: "INVALID_REQUEST",
    });
    expectBusy(
      await callWizard(
        "wizard.start",
        { flow: "desktop", desktopAction: "off" },
        context,
        vi.fn(),
        undefined,
        remote,
      ),
    );
    let saved = await grant.next("allow");
    while (saved.step?.type === "progress") {
      saved = await grant.next();
    }
    expect(await hasStoredComputerConsent(file)).toBe(true);
    expect(await passiveStatus()).toMatchObject({
      desktop: {
        selection: "on",
        actions: expect.arrayContaining(["off"]),
        lastTest: { outcome: "passed" },
      },
    });
    const skip = await other.start("off");
    expect(skip.disclosure).toContain("No new system permissions are needed.");
    expect(skip.disclosure).not.toContain("test window");
    expect((await skip.next("skip")).desktopOutcome).toBe("unchanged");
    expect(await hasStoredComputerConsent(file)).toBe(true);
    expect(await passiveStatus()).toMatchObject({ desktop: { selection: "on" } });
    const retry = { flow: "desktop", desktopAction: "off" };
    const lost = await other.rpc("wizard.start", retry);
    expectBusy(await callWizard("wizard.start", retry, context, vi.fn(), undefined, client));
    const off = await other.start("off");
    expect(off.sessionId).toBe(lost.sessionId);
    expectBusy(await callWizard("wizard.start", retry, context, vi.fn(), undefined, remote));
    expect(saved).toMatchObject({ done: true, status: "done", desktopOutcome: "saved" });
    expect(saved.step).toBeUndefined();
    expect((await off.next("off")).step?.message).toContain("as Off");
    expect((await off.next()).desktopOutcome).toBe("off");
    expectRpcError(await callWizard("wizard.next", stale, context, vi.fn(), undefined, client), {
      code: "INVALID_REQUEST",
    });
    expect(await hasStoredComputerConsent(file)).toBe(false);
    expect(await passiveStatus()).toMatchObject({ desktop: { selection: "off", lastTest: null } });
    expectRpcError(
      await callWizard(
        "wizard.start",
        { flow: "desktop", desktopAction: "setup" },
        context,
        vi.fn(),
        undefined,
        remote,
      ),
      { code: "UNAVAILABLE" },
    );
    const again = await start("setup");
    let result = await again.next("allow");
    while (result.step?.type === "progress") {
      result = await again.next();
    }
    expect(result).toMatchObject({ done: true, desktopOutcome: "saved" });
    expect(await hasStoredComputerConsent(file)).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const expire = async (action: "setup" | "test", value: string) => {
        const { sessionId } = await start(action);
        const session = getSession(context, sessionId);
        const stepId = expectDefined(session.getCurrentStep(), "pending desktop choice").id;
        await vi.advanceTimersByTimeAsync(25 * 60_000);
        expect(session.getStatus()).toBe("cancelled");
        await whenAdmittedWizardSessionSettled(session);
        expectRpcError(
          await sendAuthorizationRequest(
            "wizard.next",
            { sessionId, answer: { stepId, value } },
            { context, client },
          ),
          { code: "INVALID_REQUEST", message: "wizard not running" },
        );
      };
      await expire("test", "test");
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(context.wizardSessions.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(context.wizardSessions.size).toBe(0);
      expect(await hasStoredComputerConsent(file)).toBe(true);
      const disclosure = await other.rpc("wizard.start", retry);
      const unanswered = getSession(context, disclosure.sessionId);
      await vi.advanceTimersByTimeAsync(25 * 60_000 - 1);
      expect(await other.rpc("wizard.start", retry)).toEqual(disclosure);
      await vi.advanceTimersByTimeAsync(1);
      expect(unanswered.didDesktopAnswerExpire()).toBe(true);
      await whenAdmittedWizardSessionSettled(unanswered);
      expect(await hasStoredComputerConsent(file)).toBe(true);
      const connection = new AbortController();
      const peer = authorizationClient("peer", ["operator.admin"], {
        connectionSignal: connection.signal,
      });
      const abandoned = await desktopRpc(context, peer, () => true).start("off");
      const disconnected = getSession(context, abandoned.sessionId);
      connection.abort();
      await whenAdmittedWizardSessionSettled(disconnected);
      expect(disconnected.signal.aborted).toBe(true);
      expect(await hasStoredComputerConsent(file)).toBe(true);
      const revoke = await other.start("off");
      expect((await revoke.next("off")).step?.message).toContain("as Off");
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      expect(await other.rpc("wizard.next", { sessionId: revoke.sessionId })).toMatchObject({
        done: true,
        status: "cancelled",
        desktopOutcome: "off",
      });
      await expire("setup", "allow");
      expect(check).toHaveBeenCalledTimes(2);
      expect(await hasStoredComputerConsent(file)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each(["setup", "desktop"])(
  "reports hosted %s readiness through passive computer status",
  async (flow) => {
    await withHostedDesktop(async ({ context, start, file, check, passiveStatus, service }) => {
      const { hasStoredComputerConsent } = await import("../desktop/computer-consent.js");
      if (flow === "setup") {
        useFullDesktopSetup(context, file);
      }
      const action = flow === "desktop" ? "setup" : undefined;
      const skip = await start(action);
      expect((await skip.next("skip")).done).toBe(true);
      expect(check).not.toHaveBeenCalled();
      expect(await hasStoredComputerConsent(file)).toBe(false);
      expect(await passiveStatus()).toMatchObject({ desktop: { lastTest: null } });
      check.mockRejectedValueOnce(new Error("DESKTOP_CHECK_FAILED:capture"));
      const setup = await start(action);
      let result = await setup.next("allow");
      while (result.step?.type === "progress") {
        result = await setup.next();
      }
      expect(result.step?.type).toBe("note");
      expect(await passiveStatus()).toMatchObject({
        desktop: { selection: "unset", lastTest: { outcome: "failed", step: "capture" } },
      });
      expect(await hasStoredComputerConsent(file)).toBe(false);
      expect((await setup.next()).step?.initialValue).toBe("skip");
      result = await setup.next("retry");
      while (result.step?.type === "progress") {
        result = await setup.next();
      }
      if (flow === "setup") {
        expect(result.step?.initialValue).toBe("continue");
        expectBusy(
          await callWizard(
            "wizard.start",
            { flow: "desktop", desktopAction: "off" },
            context,
            vi.fn(),
            undefined,
            authorizationClient("remote", ["operator.admin"]),
          ),
          { retryable: true },
        );
        expect((await setup.next("continue")).done).toBe(true);
      } else {
        expect(result).toMatchObject({ done: true, desktopOutcome: "saved" });
      }
      expect(await passiveStatus()).toMatchObject({
        desktop: {
          selection: "on",
          approval: "valid",
          lastTest: { outcome: "passed", atMs: expect.any(Number) },
        },
      });
      const saved = JSON.parse(await fs.readFile(file, "utf8"));
      expect(service.desktopTests.read(saved, file + ".other")).toBeNull();
      expect(check).toHaveBeenCalledTimes(2);
    });
  },
);

it.each([
  { remoteOff: false, permission: "accessibility", pane: "Accessibility" },
  { remoteOff: true, permission: "screenRecording", pane: "Screen & System Audio Recording" },
  { remoteOff: false, permission: "eventPosting", pane: "Accessibility" },
] as const)(
  "runs the desktop-only wizard with explicit local consent and reports the durable outcome ($permission, remote Off: $remoteOff)",
  async ({ remoteOff, permission, pane }) => {
    const { hasStoredComputerConsent } = await import("../desktop/computer-consent.js");
    const { closeOpenClawStateDatabaseAsync } = await import("../../state/openclaw-state-db.js");
    await withHostedDesktop(async ({ context, rpc, start, check, file, switchToRemote }) => {
      expectRpcError(
        await callWizard(
          "wizard.start",
          { flow: "desktop", desktopAction: "setup" },
          context,
          vi.fn(),
          undefined,
          authorizationClient("remote", ["operator.admin"]),
        ),
        { code: "UNAVAILABLE" },
      );
      const skip = await start("setup");
      expect((await skip.next("off")).error).toContain("offered");
      expect(await skip.next("skip")).toMatchObject({
        done: true,
        desktopOutcome: "unchanged",
      });
      expect(check).not.toHaveBeenCalled();
      {
        const blocked = await start("setup");
        const pending = createDeferred<AbortSignal>();
        const nextPermission = createDeferred();
        check.mockImplementationOnce(async (options) => {
          const { signal } = options;
          options.update("private fixture diagnostic");
          pending.resolve(signal);
          await nextPermission.promise;
          options.update("private fixture diagnostic", permission);
          return await new Promise<never>((_, reject) => {
            signal.throwIfAborted();
            signal.addEventListener("abort", () => reject(new Error("Desktop check cancelled")), {
              once: true,
            });
          });
        });
        const checking = await blocked.next("allow");
        expect(checking.step?.type).toBe("progress");
        const waiting = await pending.promise;
        const generic = await blocked.next();
        expect(generic.step?.message).toContain("Checking desktop access");
        expect(generic.step?.message).not.toContain("private fixture");
        nextPermission.resolve();
        const guidance = await blocked.next();
        expect(guidance.step?.message).toContain(`System Settings → Privacy & Security → ${pane}`);
        expect(guidance.step?.message).toContain("Gateway Mac");
        expect(guidance.step?.message).toContain("OpenClaw Gateway Desktop");
        expect(guidance.step?.message).not.toContain("private fixture");
        expect(waiting.aborted).toBe(false);
        const live = getSession(context, blocked.sessionId);
        expect(await rpc("wizard.cancel", { sessionId: blocked.sessionId })).toMatchObject({
          status: "cancelled",
          desktopOutcome: "unchanged",
        });
        await whenAdmittedWizardSessionSettled(live);
        expect(waiting.aborted).toBe(true);
        expect(await hasStoredComputerConsent(file)).toBe(false);
        expect(check).toHaveBeenCalledOnce();
        check.mockClear();
      }
      const grant = await start("setup");
      const session = getSession(context, grant.sessionId);
      const machine = await import("../../state/config-machine-state-async.js");
      const write = machine.writeConfigMachineStateAsync;
      const committed = createEnteredGate();
      using barrier = vi
        .spyOn(machine, "writeConfigMachineStateAsync")
        .mockImplementation(async (...args) => {
          const version = await write(...args);
          if (args[3]?.onCommitting && args[1] !== null) {
            await committed.hold();
          }
          return version;
        });
      try {
        const view = await grant.next("allow");
        expect(view.step?.type).toBe("progress");
        await committed.waitForEntry(session.whenSettled(), "Desktop approval was not committed");
        expect(barrier).toHaveBeenCalledWith(
          expect.stringMatching(/^desktop[.]computer[.]/u),
          expect.any(String),
          {},
          expect.objectContaining({ onCommitting: expect.any(Function) }),
        );
        expect(await hasStoredComputerConsent(file)).toBe(true);
        const stopped = await rpc("wizard.cancel", { sessionId: grant.sessionId });
        expect(stopped).toMatchObject({ status: "cancelled", desktopOutcome: "saved" });
        expect(stopped.error).not.toContain("configure --section");
      } finally {
        committed.release();
        await whenAdmittedWizardSessionSettled(session);
      }
      await closeOpenClawStateDatabaseAsync();
      expect(await hasStoredComputerConsent(file)).toBe(true);
      if (remoteOff) {
        switchToRemote();
      }
      const off = await start("off");
      expect((await off.next("off")).step?.message).toContain("as Off");
      expect(await off.next()).toMatchObject({ done: true, desktopOutcome: "off" });
      await closeOpenClawStateDatabaseAsync();
      expect(await hasStoredComputerConsent(file)).toBe(false);
      expect(check).toHaveBeenCalledOnce();
    });
  },
  30000,
);

it.each([
  "manual",
  "manual-failure",
  "failure",
  "cancel",
  "revoke",
  "published",
  "managed",
  "external",
  "unset",
  "already-off",
  "inline",
])("settles hosted Off at routing publication: %s", async (scenario) => {
  const manual = scenario.startsWith("manual");
  const failure = scenario.endsWith("failure");
  const { resetConfigRuntimeState } = await import("../../config/io.js");
  const shared = await import("../../wizard/setup.shared.js");
  const { hasStoredComputerConsent } = await import("../desktop/computer-consent.js");
  const { closeOpenClawStateDatabaseAsync } = await import("../../state/openclaw-state-db.js");
  await withHostedDesktop(async ({ context, rpc, start, check, file }) => {
    const read = async (): Promise<import("../../config/types.openclaw.js").OpenClawConfig> =>
      JSON.parse(await fs.readFile(file, "utf8"));
    const release = createDeferred();
    try {
      let inline;
      if (!manual) {
        if (scenario === "inline") {
          useFullDesktopSetup(context, file);
        }
        const setup = await start(scenario === "inline" ? undefined : "setup");
        let view = await setup.next("allow");
        while (view.step?.type === "progress") {
          view = await setup.next();
        }
        if (scenario === "inline") {
          expect(view.step?.initialValue).toBe("continue");
          expect(view.step?.options).toContainEqual(expect.objectContaining({ value: "off" }));
          inline = setup;
        } else {
          expect(view).toMatchObject({ done: true, desktopOutcome: "saved" });
        }
        expect(await hasStoredComputerConsent(file)).toBe(true);
      }
      const cleanup = ["managed", "external", "unset", "already-off"].includes(scenario);
      if (cleanup) {
        const restored =
          scenario === "managed"
            ? { desktop: { host: { enabled: true, managed: true } } }
            : scenario === "already-off"
              ? { desktop: { computer: "off" } }
              : {};
        await fs.writeFile(file, JSON.stringify(restored));
        resetConfigRuntimeState();
        if (scenario === "external") {
          vi.stubEnv("OPENCLAW_CUA_DRIVER_ENDPOINT", "http://desktop.example.test");
        }
        const before = await start("off");
        const beforeSession = getSession(context, before.sessionId);
        expect(await rpc("wizard.cancel", { sessionId: before.sessionId })).toMatchObject({
          status: "cancelled",
          desktopOutcome: "unchanged",
        });
        await whenAdmittedWizardSessionSettled(beforeSession);
        expect(await hasStoredComputerConsent(file)).toBe(true);
      }
      const prior = await read();
      const off = inline ?? (await start("off"));
      const session = getSession(context, off.sessionId);
      const entered = createDeferred();
      const write = shared.writeWizardConfigFile;
      using publish = vi
        .spyOn(shared, "writeWizardConfigFile")
        .mockImplementationOnce(async (cfg, opts) => {
          if (scenario === "published") {
            const result = await write(cfg, opts);
            entered.resolve();
            await release.promise;
            return result;
          }
          return write(cfg, {
            ...opts,
            writeOptions: {
              ...opts?.writeOptions,
              beforeCommit: async () => {
                await opts?.writeOptions?.beforeCommit?.();
                entered.resolve();
                if (failure) {
                  throw new Error("fixture publication refused");
                }
                await release.promise;
              },
            },
          });
        });
      const pending = off.next("off");
      if (cleanup) {
        const notice = (await pending).step?.message;
        expect(notice).toContain(
          scenario === "managed"
            ? "managed desktop is unchanged"
            : scenario === "external"
              ? "external driver is unchanged"
              : scenario === "already-off"
                ? "saved setting is Off"
                : "Cleared the previous desktop approval",
        );
        const terminal =
          scenario === "external"
            ? await rpc("wizard.cancel", { sessionId: off.sessionId })
            : await off.next();
        expect(publish).not.toHaveBeenCalled();
        expect(terminal).toMatchObject({
          status: scenario === "external" ? "cancelled" : "done",
          desktopOutcome: scenario === "already-off" ? "off" : "cleared",
        });
      } else {
        await entered.promise;
        if (failure) {
          expect(await pending).toMatchObject({ status: "error", desktopOutcome: "unknown" });
        } else if (scenario === "revoke") {
          invalidateGatewayDeviceRevocation(context, "fixture");
          release.resolve();
          expect((await pending).desktopOutcome).toBe("unknown");
        } else {
          const stopped = await rpc("wizard.cancel", { sessionId: off.sessionId });
          if (inline) {
            expect(stopped).toMatchObject({
              status: "cancelled",
              error: expect.stringContaining("could not be confirmed"),
            });
          } else {
            expect(stopped).toMatchObject({
              status: "cancelled",
              desktopOutcome: scenario === "published" ? "off" : "unknown",
            });
          }
          release.resolve();
          await pending;
        }
      }
      await whenAdmittedWizardSessionSettled(session);
      await closeOpenClawStateDatabaseAsync();
      expect(await hasStoredComputerConsent(file)).toBe(false);
      if (scenario === "published") {
        expect((await read()).desktop?.computer).toBe("off");
      } else {
        expect(await read()).toEqual(prior);
      }
      if (!cleanup && !["published", "revoke"].includes(scenario)) {
        const retry = await start("off");
        expect((await retry.next("off")).step?.message).toContain("as Off");
        expect((await retry.next()).desktopOutcome).toBe("off");
        expect((await read()).desktop?.computer).toBe("off");
      }
      expect(check).toHaveBeenCalledTimes(manual ? 0 : 1);
    } finally {
      release.resolve();
    }
  }, manual);
});

it.each(["off", "failed publication", "cleanup", "grant", "unchanged"])(
  "keeps delayed desktop status current across hosted %s",
  async (scenario) => {
    await withHostedDesktop(async ({ context, start, file, passiveStatus }) => {
      const consent = await import("../desktop/computer-consent.js");
      const shared = await import("../../wizard/setup.shared.js");
      const grant = async () => {
        const setup = await start("setup");
        let result = await setup.next("allow");
        while (result.step?.type === "progress") {
          result = await setup.next();
        }
        expect(result.desktopOutcome).toBe("saved");
      };
      await grant();
      if (scenario === "cleanup") {
        await fs.writeFile(file, "{}");
        (await import("../../config/io.js")).resetConfigRuntimeState();
      } else if (scenario === "grant") {
        const off = await start("off");
        await off.next("off");
        expect((await off.next()).desktopOutcome).toBe("off");
      }
      await passiveStatus();
      const gate = createEnteredGate();
      const status = await import("../desktop/computer-setup-status.js");
      const read = status.readDesktopSetupStatus;
      using held = vi
        .spyOn(status, "readDesktopSetupStatus")
        .mockImplementationOnce(async (...args) => {
          const result = await read(...args);
          await gate.hold();
          return result;
        });
      const pending = callWizard(
        "computer.status",
        { probe: false, includeDesktop: true },
        context,
        vi.fn(),
        undefined,
        authorizationClient("reader", ["operator.admin"]),
      );
      try {
        await gate.waitForEntry(pending, "passive desktop read not reached");
        expect(held).toHaveBeenCalledOnce();
        if (scenario === "grant") {
          await grant();
        } else if (scenario !== "unchanged") {
          const off = await start("off");
          if (scenario === "cleanup") {
            expect(off.disclosure).toContain("clear the previous desktop approval");
          }
          if (scenario === "failed publication") {
            const previous = await fs.readFile(file, "utf8");
            const write = shared.writeWizardConfigFile;
            using failure = vi
              .spyOn(shared, "writeWizardConfigFile")
              .mockImplementationOnce((config, options) =>
                write(config, {
                  ...options,
                  writeOptions: {
                    ...options?.writeOptions,
                    beforeCommit: async () => {
                      await options?.writeOptions?.beforeCommit?.();
                      throw new Error("fixture publication refused");
                    },
                  },
                }),
              );
            expect((await off.next("off")).status).toBe("error");
            expect(failure).toHaveBeenCalledOnce();
            expect(await fs.readFile(file, "utf8")).toBe(previous);
          } else {
            await off.next("off");
            expect((await off.next()).desktopOutcome).toBe(
              scenario === "cleanup" ? "cleared" : "off",
            );
          }
          expect(await consent.hasStoredComputerConsent(file)).toBe(false);
        }
      } finally {
        gate.release();
      }
      const response = await pending;
      if (scenario === "unchanged") {
        expect(response).toHaveBeenCalledWith(
          true,
          expect.objectContaining({ desktop: expect.objectContaining({ approval: "valid" }) }),
        );
      } else {
        expectRpcError(response, { code: "UNAVAILABLE" });
      }
    });
  },
);

it("replaces a passed desktop test when plugin policy refuses the retest", async () => {
  await withHostedDesktop(async ({ start, file, check, passiveStatus }) => {
    const setup = await start("setup");
    let result = await setup.next("allow");
    while (result.step?.type === "progress") {
      result = await setup.next();
    }
    expect(result.desktopOutcome).toBe("saved");
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    saved.plugins.deny = ["cua-computer"];
    await fs.writeFile(file, JSON.stringify(saved));
    const { resetConfigRuntimeState } = await import("../../config/io.js");
    resetConfigRuntimeState();
    expect(await passiveStatus()).toMatchObject({ desktop: { lastTest: { outcome: "passed" } } });
    const test = await start("test");
    expect((await test.next("test")).step?.message).toContain("blocked by denylist");
    expect((await test.next()).desktopOutcome).toBe("unchanged");
    expect(check).toHaveBeenCalledOnce();
    expect(await passiveStatus()).toMatchObject({
      desktop: {
        approval: "valid",
        lastTest: { outcome: "failed", step: "policy" },
        actions: ["off"],
      },
    });
    const off = await start("off");
    await off.next("off");
    expect((await off.next()).desktopOutcome).toBe("off");
  });
});

it("keeps Windows retest available when identity times out but not when approval is missing", async () => {
  await withHostedDesktop(async ({ start, file, service, check }) => {
    const setup = await start("setup");
    let result = await setup.next("allow");
    while (result.step?.type === "progress") {
      result = await setup.next();
    }
    expect(result).toMatchObject({ done: true, desktopOutcome: "saved" });
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    const { mockProcessPlatform } = await import("../../test-utils/vitest-spies.js");
    const roots = await import("../../infra/windows-install-roots.js");
    const exec = await import("../../process/exec.js");
    const platform = mockProcessPlatform("win32");
    try {
      using shell = vi
        .spyOn(roots, "getWindowsPowerShellExePath")
        .mockReturnValue("powershell.exe");
      using run = vi
        .spyOn(exec, "runExec")
        .mockRejectedValueOnce(new Error("timeout"))
        .mockResolvedValue({ stdout: "a".repeat(64), stderr: "" });
      const { readDesktopSetupStatus } = await import("../desktop/computer-setup-status.js");
      for (const missing of [false, true]) {
        const test = await start("test");
        expect(await test.next("test")).toMatchObject({ done: true, status: "error" });
        const status = await readDesktopSetupStatus(
          saved,
          saved,
          file,
          service.desktopTests,
          false,
        );
        expect(status).toMatchObject({
          approval: missing ? "missing" : "unknown",
          actions: missing ? ["setup", "off"] : ["test", "off"],
          lastTest: { outcome: "failed", step: missing ? "approval" : "identity" },
        });
      }
      expect(run).toHaveBeenCalledTimes(2);
      expect(shell).toHaveBeenCalledTimes(2);
      expect(check).toHaveBeenCalledOnce();
    } finally {
      platform.mockRestore();
    }
  });
});

it("chooses a readiness agent without limiting approval or prompting for Off", async () => {
  await withHostedDesktop(async ({ start, file, check, service }) => {
    const { resetConfigRuntimeState } = await import("../../config/io.js");
    const { hasStoredComputerConsent } = await import("../desktop/computer-consent.js");
    const config = {
      gateway: { mode: "local" },
      agents: {
        ownership: "explicit",
        entries: { alpha: { model: "openai/gpt-6-astra" }, beta: { model: "fixture/unknown" } },
      },
    };
    await fs.writeFile(file, JSON.stringify(config));
    resetConfigRuntimeState();
    const skip = await start("setup");
    const picker = await skip.next("allow");
    expect(picker.step?.message).toContain("does not limit");
    expect(picker.step?.initialValue).toBe("skip");
    expect(picker.step?.options?.map((o) => o.label)).toEqual(["Skip for now", "alpha", "beta"]);
    expect((await skip.next("skip")).desktopOutcome).toBe("unchanged");
    expect(check).not.toHaveBeenCalled();
    const setup = await start("setup");
    await setup.next("allow");
    let result = await setup.next("agent:alpha");
    while (result.step?.type === "progress") {
      result = await setup.next();
    }
    expect(result).toMatchObject({ done: true, desktopOutcome: "saved" });
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    expect(service.desktopTests.read(saved, file)?.outcome).toBe("passed");
    const test = await start("test");
    expect((await test.next("test")).step?.initialValue).toBe("skip");
    const failed = await test.next("agent:beta");
    expect(failed.step?.message).toContain("vision");
    expect(failed.step?.message).not.toContain("fixture/unknown");
    await test.next();
    expect(service.desktopTests.read(saved, file)).toMatchObject({
      outcome: "failed",
      step: "model",
    });
    expect(await hasStoredComputerConsent(file)).toBe(true);
    expect(check).toHaveBeenCalledOnce();
    const off = await start("off");
    expect((await off.next("off")).step?.message).toContain("as Off");
    expect((await off.next()).desktopOutcome).toBe("off");
  });
});

it("shows only safe Mac preparation guidance for hosted setup and explicit repair", async () => {
  await withHostedDesktop(async ({ start, check, context, file }) => {
    const { withMockedPlatform } = await import("../../test-utils/vitest-spies.js");
    const mac = await import("../desktop/mac-gateway-desktop.js");
    const diagnostic = "COMPUTER_DRIVER_UNAVAILABLE: private fixture download";
    useFullDesktopSetup(context, file);
    const failedSetup = (action?: string) =>
      withMockedPlatform("darwin", async () => {
        const setup = await start(action);
        let result = await setup.next("allow");
        while (result.step?.type === "progress") {
          result = await setup.next();
        }
        expect(result.step?.type).toBe("note");
        expect(result.step?.message).not.toContain("private fixture");
        expect((await setup.next()).step?.initialValue).toBe("skip");
        return { setup, message: result.step?.message };
      });
    check.mockRejectedValueOnce(new Error(diagnostic));
    const full = await failedSetup();
    expect(full.message).not.toContain("network connection");
    expect((await full.setup.next("skip")).done).toBe(true);
    check.mockRejectedValueOnce(Object.assign(new Error(diagnostic), { reason: "download" }));
    const { setup, message } = await failedSetup("setup");
    expect(message).toContain("network connection");
    expect(message).not.toMatch(/Accessibility|Screen Recording/);
    let saved = await setup.next("retry");
    while (saved.step?.type === "progress") {
      saved = await setup.next();
    }
    expect(saved.desktopOutcome).toBe("saved");
    await withMockedPlatform("darwin", async () => {
      using inspect = vi.spyOn(mac, "inspectMacGatewayDesktop").mockResolvedValue("unverified");
      using repair = vi
        .spyOn(mac, "repairMacGatewayDesktop")
        .mockRejectedValue(Object.assign(new Error(diagnostic), { reason: "install" }));
      const wizard = await start("repair");
      const note = await wizard.next("repair");
      expect(note.step?.message).toContain("Update OpenClaw on the Gateway Mac");
      expect(note.step?.message).not.toMatch(/private fixture|Accessibility|Screen Recording/);
      expect(await wizard.next()).toMatchObject({ status: "error", desktopOutcome: "unchanged" });
      expect(inspect).toHaveBeenCalledOnce();
      expect(repair).toHaveBeenCalledOnce();
      expect(check).toHaveBeenCalledTimes(3);
    });
  });
});

it("distinguishes cached helper recovery before and after approval without exposing diagnostics", async () => {
  await withHostedDesktop(async ({ start, check }) => {
    const error = Object.assign(new Error("private fixture"), { reason: "cached" });
    check.mockRejectedValueOnce(error);
    const setup = await start("setup");
    let r = await setup.next("allow");
    while (r.step?.type === "progress") {
      r = await setup.next();
    }
    expect(r.step?.message).toContain("Finder");
    expect(r.step?.message).not.toContain("private fixture");
    expect(r.step?.message).not.toContain("Repair and test");
    await setup.next();
    r = await setup.next("retry");
    while (r.step?.type === "progress") {
      r = await setup.next();
    }
    expect(r).toMatchObject({ done: true, desktopOutcome: "saved" });
    check.mockRejectedValueOnce(error);
    const test = await start("test");
    r = await test.next("test");
    while (r.step?.type === "progress") {
      r = await test.next();
    }
    expect(r.step?.message).toContain("Repair");
    expect(r.step?.message).not.toContain("private fixture");
  });
});

it("shows only allowlisted Windows cleanup guidance on hosted attempts and retries", async () => {
  const { hasStoredComputerConsent } = await import("../desktop/computer-consent.js");
  const guidance =
    "Could not confirm Windows desktop cleanup. Verify that the previous desktop helper has stopped, then restart the Gateway. If you cannot verify this, restart Windows instead.";
  await withHostedDesktop(async ({ start, rpc, check, file }) => {
    const diagnostic = "COMPUTER_DRIVER_UNAVAILABLE: private fixture windowsCleanupUnconfirmed";
    check
      .mockRejectedValueOnce(new Error(diagnostic))
      .mockRejectedValue(
        Object.assign(new Error(diagnostic), { reason: "windowsCleanupUnconfirmed" }),
      );
    const setup = await start("setup");
    for (const answer of ["allow", "retry", "retry"]) {
      let result = await setup.next(answer);
      while (result.step?.type === "progress") {
        result = await setup.next();
      }
      expect(result.step?.type).toBe("note");
      expect(result.step?.message).not.toContain("private fixture");
      if (answer === "allow") {
        expect(result.step?.message).not.toContain(guidance);
      } else {
        expect(result.step?.message).toContain(guidance);
      }
      expect((await setup.next()).step?.initialValue).toBe("skip");
    }
    expect(await rpc("wizard.cancel", { sessionId: setup.sessionId })).toMatchObject({
      status: "cancelled",
      desktopOutcome: "unchanged",
    });
    expect(check).toHaveBeenCalledTimes(3);
    expect(await hasStoredComputerConsent(file)).toBe(false);
  });
});

describe("hosted wizard runtime isolation", () => {
  it.each([true, false])(
    "only offers desktop in full onboarding to a local reader: %s",
    async (local) => {
      const offers: boolean[] = [];
      const context = createWizardContext(async (opts, _runtime, prompter) => {
        const scope = expectDefined(opts.desktopSetupScope, "desktop scope");
        offers.push(scope.canOffer?.() === true);
        await prompter.note("Continue setup");
        offers.push(scope.canOffer?.() === true);
        expect(scope.assertCurrent).toThrow("Gateway computer");
      });
      const starter = authorizationClient(
        "start",
        ["operator.admin"],
        local ? { internal: { isLocalClient: true } } : {},
      );
      const start = readSuccessfulResponse(
        await callWizard("wizard.start", { mode: "local" }, context, vi.fn(), undefined, starter),
      );
      const remote = authorizationClient("remote", ["operator.admin"]);
      const done = readSuccessfulResponse(
        await callWizard(
          "wizard.next",
          { sessionId: start.sessionId, answer: { stepId: start.step?.id } },
          context,
          vi.fn(),
          undefined,
          remote,
        ),
      );
      expect(done.status).toBe("done");
      expect(offers).toEqual([local, false]);
    },
  );
  it.each(["note", "select", "disconnect", "cancel"])(
    "holds desktop setup only while the admitted prompt is live: %s",
    async (action) => {
      const afterDesktop = vi.fn();
      const context = createWizardContext(async (opts, _runtime, prompter) => {
        const { desktopPrompter } = await import("../../wizard/desktop-prompter.js");
        const { setupGatewayDesktop } = await import("../../wizard/setup.desktop.js");
        await setupGatewayDesktop({
          config: {},
          configPath: "unused",
          prompter: desktopPrompter(prompter, opts.desktopSetupScope?.signal),
          scope: opts.desktopSetupScope,
        });
        afterDesktop();
      });
      const connection = new AbortController();
      const client = authorizationClient("first", ["operator.admin"], {
        connectionSignal: connection.signal,
      });
      const grant = captureGatewayDeviceRevocation(
        context,
        { deviceId: "fixture", role: "operator" },
        () => !connection.signal.aborted,
        connection.signal,
      );
      try {
        const start = readSuccessfulResponse(
          await callWizard(
            "wizard.start",
            { mode: "local" },
            context,
            vi.fn(),
            grant.isCurrent,
            client,
          ),
        );
        const session = getSession(context, start.sessionId);
        const sessionId = start.sessionId;
        expect(start.step?.type).toBe("note");
        const step =
          action === "note"
            ? start.step
            : (
                await invokeWizard(
                  "wizard.next",
                  {
                    sessionId,
                    answer: { stepId: start.step?.id, value: null },
                  },
                  context,
                )
              ).step;
        expect(step?.type).toBe(action === "note" ? "note" : "select");
        await expect(runExclusiveSystemAgentSetupActivation(async () => {})).rejects.toThrow(
          "already in progress",
        );
        if (action === "disconnect") {
          connection.abort();
          expectBusy(await callWizard("wizard.start", {}, context));
          const resumed = authorizationClient("second", ["operator.admin"]);
          const result = readSuccessfulResponse(
            await callWizard(
              "wizard.next",
              {
                sessionId,
                answer: { stepId: step?.id, value: "skip" },
              },
              context,
              vi.fn(),
              undefined,
              resumed,
            ),
          );
          expect(result.status).toBe("done");
          expect(afterDesktop).toHaveBeenCalledOnce();
        } else {
          if (action === "cancel") {
            await invokeWizard("wizard.cancel", { sessionId }, context);
          } else {
            invalidateGatewayDeviceRevocation(context, "fixture", "operator");
          }
          await setImmediate();
          expect(session.getStatus()).toBe(action === "cancel" ? "cancelled" : "error");
          await expect(session.answer(step!.id, "skip")).rejects.toThrow("no pending step");
          expect(afterDesktop).not.toHaveBeenCalled();
        }
        await whenAdmittedWizardSessionSettled(session);
        await expect(runExclusiveSystemAgentSetupActivation(async () => "free")).resolves.toBe(
          "free",
        );
        await startWizard(context);
      } finally {
        grant.release();
        await cancelWizardSessions(context.wizardSessions);
      }
    },
  );

  it("reports saved access when cancellation races the desktop receipt", async () => {
    const receipt = createDeferred<boolean>();
    const cancelled = createDeferred();
    const context = createWizardContext(async (opts, _runtime, prompter) => {
      const scope = expectDefined(opts.desktopSetupScope, "desktop scope");
      scope.onDesktopCommit?.(receipt.promise, "saved", "openclaw configure --section desktop");
      scope.signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      await prompter.note("Saved");
    });
    try {
      const { sessionId } = await invokeWizard("wizard.start", { mode: "local" }, context);
      const response = invokeWizard("wizard.cancel", { sessionId }, context);
      await cancelled.promise;
      receipt.resolve(true);
      expect(await response).toMatchObject({
        status: "cancelled",
        error: expect.stringContaining(
          "access was saved. Run openclaw configure --section desktop and choose Turn off",
        ),
      });
    } finally {
      receipt.resolve(false);
      await cancelWizardSessions(context.wizardSessions);
    }
  });

  it.each(["cancel", "revoke"])("interrupts a pending desktop check on %s", async (action) => {
    const finish = createDeferred();
    const pending = createDeferred<AbortSignal>();
    const context = createWizardContext(async (opts, _runtime, prompter) => {
      prompter.progress("Checking desktop access");
      pending.resolve(expectDefined(opts.desktopSetupScope, "desktop scope").signal);
      await finish.promise;
    });
    const device = captureGatewayDeviceRevocation(context, { deviceId: "fixture" }, () => true);
    const respond = vi.fn();
    try {
      await callWizard("wizard.start", { mode: "local" }, context, respond, device.isCurrent);
      const { sessionId } = readSuccessfulResponse(respond);
      const signal = await pending.promise;
      expect(signal.aborted).toBe(false);
      if (action === "cancel") {
        await invokeWizard("wizard.cancel", { sessionId }, context);
      } else {
        invalidateGatewayDeviceRevocation(context, "fixture");
      }
      expect(signal.aborted).toBe(true);
    } finally {
      finish.resolve();
      device.release();
      await cancelWizardSessions(context.wizardSessions);
    }
  });
  it.each([
    { flow: "setup", cancel: false },
    { flow: "channels", cancel: false },
    { flow: "channels", cancel: true },
  ] as const)(
    "$flow isolates plugin resources until settlement (cancel=$cancel)",
    async ({ flow, cancel }) => {
      await using bootCache = createPluginCache({ kind: "process" });
      const metadataSnapshot = createPluginMetadataSnapshotFixture();
      bindPluginMetadataSnapshotCache(metadataSnapshot, bootCache);
      const pluginRegistry = createEmptyPluginRegistry();
      const bootInstance = new PluginInstance("gateway-boot");
      bootCache.instances.add(bootInstance);
      const readBoot = bootInstance.wrap(() => "gateway available");
      const wizardInstance = new PluginInstance("hosted-wizard");
      const events: string[] = [];
      wizardInstance.lifecycle.onDispose(() => {
        events.push("wizard disposed");
      });
      const readWizard = wizardInstance.wrap(() => "post-write complete");
      const finishPostWrite = createDeferred();
      const observed = createDeferred<{
        cache: PluginCache;
        metadata: ReturnType<typeof getCurrentPluginMetadataSnapshot>;
        registry: ReturnType<typeof getPluginRuntimeGenerationRegistry>;
      }>();
      const runner = async (_opts: unknown, _runtime: RuntimeEnv, prompter: WizardPrompter) => {
        const cache = getPluginCache();
        cache.instances.add(wizardInstance);
        observed.resolve({
          cache,
          metadata: getCurrentPluginMetadataSnapshot(),
          registry: getPluginRuntimeGenerationRegistry(),
        });
        prompter.progress("Finishing channel setup");
        await finishPostWrite.promise;
        events.push(readWizard());
      };
      const context = { ...createWizardContext(runner), channelWizardRunner: runner };

      try {
        const start = await withPluginRuntimeGenerationScope(
          { metadataSnapshot, pluginRegistry },
          async () => {
            const result = await invokeWizard(
              "wizard.start",
              flow === "channels" ? { flow } : { mode: "local" },
              context,
            );
            expect(getPluginCache()).toBe(bootCache);
            expect(getCurrentPluginMetadataSnapshot()).toBe(metadataSnapshot);
            expect(getPluginRuntimeGenerationRegistry()).toBe(pluginRegistry);
            return result;
          },
        );
        expect(start).toMatchObject({ status: "running", done: false });
        const session = getSession(context, start.sessionId);
        const scope = await observed.promise;
        expect(scope.cache).not.toBe(bootCache);
        expect(scope).toMatchObject({ metadata: undefined, registry: undefined });

        if (cancel) {
          expect(
            await invokeWizard("wizard.cancel", { sessionId: start.sessionId }, context),
          ).toMatchObject({ status: "cancelled" });
        }

        expect(events).toEqual([]);
        expect(readWizard()).toBe("post-write complete");
        finishPostWrite.resolve();
        await whenAdmittedWizardSessionSettled(session);
        expect(events).toEqual(["post-write complete", "wizard disposed"]);
        expect(() => readWizard()).toThrow("reloaded or disabled");
        expect(readBoot()).toBe("gateway available");
      } finally {
        finishPostWrite.resolve();
        await cancelWizardSessions(context.wizardSessions);
        await wizardInstance.dispose();
      }
    },
  );

  it.each([
    { flow: "setup", exitCode: 0, status: "done" },
    { flow: "channels", exitCode: 23, status: "error" },
  ] as const)(
    "contains a $flow wizard exit $exitCode without exiting the Gateway",
    async ({ flow, exitCode, status }) => {
      const processExit = vi.spyOn(process, "exit").mockImplementation((code) => {
        throw new Error(`Gateway process exit ${code}`);
      });
      const runner = async (_opts: unknown, runtime: RuntimeEnv, prompter: WizardPrompter) => {
        await prompter.outro("wizard complete");
        runtime.exit(exitCode);
      };
      const context = { ...createWizardContext(runner), channelWizardRunner: runner };

      try {
        const start = await invokeWizard(
          "wizard.start",
          flow === "channels" ? { flow } : { mode: "local" },
          context,
        );
        expect(start).toMatchObject({ done: false, status: "running" });

        const result = await invokeWizard(
          "wizard.next",
          {
            sessionId: start.sessionId,
            answer: { stepId: expectDefined(start.step, "wizard step").id, value: null },
          },
          context,
        );
        expect(result).toMatchObject({ done: true, status });
        if (exitCode !== 0) {
          expect(result.error).toContain(String(exitCode));
        }
        expect(processExit).not.toHaveBeenCalled();
      } finally {
        processExit.mockRestore();
      }
    },
  );
});

describe("wizard setup ownership", () => {
  it("rejects classic setup while structured setup owns admission, then permits it", async () => {
    const structuredStartedGate = createEnteredGate();
    const structured = runExclusiveSystemAgentSetupActivation(structuredStartedGate.wait);
    await structuredStartedGate.entered;
    const wizardRunner = vi.fn(async (_opts, _runtime, prompter: WizardPrompter) => {
      await prompter.note("ready");
    });
    const context = createWizardContext(wizardRunner);

    const blockedRespond = await callWizard("wizard.start", { mode: "local" }, context);
    try {
      expectBusy(blockedRespond);
      expect(wizardRunner).not.toHaveBeenCalled();
    } finally {
      structuredStartedGate.release();
      await structured;
    }

    await startWizard(context);
    const session = getSession(context, context.wizardSessions.keys().next().value);
    session.cancel();
    await whenAdmittedWizardSessionSettled(session);
  });

  it("makes structured setup retry while a classic runner owns admission, then releases", async () => {
    const runnerSettled = createDeferred();
    const context = suspendedWizard(runnerSettled.promise);
    await startWizard(context);

    const activateRespond = vi.fn();
    await expectDefined(
      systemAgentHandlers["openclaw.setup.activate"],
      "openclaw.setup.activate test invariant",
    )({ params: { kind: "claude-cli" }, respond: activateRespond } as never);
    try {
      expectBusy(activateRespond, { retryable: true });
    } finally {
      runnerSettled.resolve();
      await whenAdmittedWizardSessionSettled(
        getSession(context, context.wizardSessions.keys().next().value),
      );
    }
    const structuredTask = vi.fn(async () => "ok");
    await expect(runExclusiveSystemAgentSetupActivation(structuredTask)).resolves.toBe("ok");
    expect(structuredTask).toHaveBeenCalledOnce();
  });

  it("retains gateway work admission between requests until the wizard settles", async () => {
    resetGatewayWorkAdmission();
    const runnerSettled = createDeferred();
    const context = suspendedWizard(runnerSettled.promise);

    try {
      await runWithGatewayIndependentRootWorkAdmission(() => startWizard(context));

      expect(getActiveGatewayRootWorkCount()).toBe(1);
      runnerSettled.resolve();
      await vi.waitFor(() => {
        expect(getActiveGatewayRootWorkCount()).toBe(0);
      });
    } finally {
      runnerSettled.resolve();
      resetGatewayWorkAdmission();
    }
  });

  it("cleans up detached wizard owners when setup lock release fails", async () => {
    resetGatewayWorkAdmission();
    const runnerSettled = createDeferred();
    const context = suspendedWizard(runnerSettled.promise);
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    let lockPath: string | undefined;

    try {
      let sessionId = "";
      await runWithGatewayIndependentRootWorkAdmission(async () => {
        const start = await invokeWizard("wizard.start", { mode: "local" }, context);
        sessionId = start.sessionId ?? "";
      });
      expect(sessionId).not.toBe("");
      expect(getActiveGatewayRootWorkCount()).toBe(1);

      expect(await invokeWizard("wizard.cancel", { sessionId }, context)).toMatchObject({
        status: "cancelled",
      });

      const releaseError = new Error("setup lock release failed");
      __setFsSafeTestHooksForTest({
        beforeSidecarLockSnapshotOpen: (candidate) => {
          lockPath = candidate;
          throw releaseError;
        },
      });
      runnerSettled.resolve();
      const session = getSession(context, sessionId);
      await expect(whenAdmittedWizardSessionSettled(session)).rejects.toBe(releaseError);
      await setImmediate();

      expect.soft(unhandledRejections).toEqual([]);
      expect.soft(getActiveGatewayRootWorkCount()).toBe(0);
      expect.soft(context.wizardSessions.has(sessionId)).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      __setFsSafeTestHooksForTest(undefined);
      runnerSettled.resolve();
      resetGatewayWorkAdmission();
      if (lockPath) {
        await fs.rm(lockPath, { force: true });
      }
    }
  });

  it("blocks a replacement wizard until the cancelled runner settles", async () => {
    const runnerSettled = createDeferred();
    const context = suspendedWizard(runnerSettled.promise);
    const start = await startWizard(context);

    const cancelRespond = await callWizard(
      "wizard.cancel",
      { sessionId: start.sessionId },
      context,
    );
    expectStatus(cancelRespond, "cancelled");

    const blockedRespond = await callWizard("wizard.start", { mode: "local" }, context);
    try {
      expectBusy(blockedRespond);
    } finally {
      runnerSettled.resolve();
      await vi.waitFor(() => {
        expect(context.wizardSessions.has(String(start.sessionId))).toBe(false);
      });
    }

    await startWizard(context);

    await cancelWizardSessions(context.wizardSessions);
  });

  it.each([
    ["wizard.status", "done"],
    ["wizard.status", "error"],
    ["wizard.next", "done"],
    ["wizard.next", "error"],
  ] as const)("settles setup admission before %s returns %s", async (method, terminal) => {
    const runnerSettled = createDeferred();
    const releaseSetupTargetLock = createDeferred();
    const setupTargetLockReleaseReached = createDeferred();
    setupTargetLock.beforeRelease = releaseSetupTargetLock.promise;
    setupTargetLock.releaseReached = setupTargetLockReleaseReached.resolve;
    const context = suspendedWizard(runnerSettled.promise, terminal);
    let admittedSession: WizardSession | undefined;

    try {
      const start = await startWizard(context);
      admittedSession = getSession(context, start.sessionId);

      runnerSettled.resolve();
      await setupTargetLockReleaseReached.promise;
      expect(admittedSession.getStatus()).toBe(terminal);
      await expect(runExclusiveSystemAgentSetupActivation(async () => undefined)).rejects.toThrow(
        "setup is already in progress",
      );

      const replacementRespond = vi.fn();
      let replacementStart: Promise<void> | undefined;
      const statusRespond = vi.fn(() => {
        replacementStart = callWizard(
          "wizard.start",
          { mode: "local" },
          context,
          replacementRespond,
        ).then(() => {});
      });
      const statusTask = callWizard(method, { sessionId: start.sessionId }, context, statusRespond);

      await Promise.resolve();
      expect(statusRespond).not.toHaveBeenCalled();
      releaseSetupTargetLock.resolve();
      await statusTask;
      await vi.waitFor(() => expect(replacementStart).toBeDefined());
      await replacementStart;

      expectStatus(statusRespond, terminal);
      expectStatus(replacementRespond, "running");
    } finally {
      runnerSettled.resolve();
      releaseSetupTargetLock.resolve();
      if (admittedSession) {
        await whenAdmittedWizardSessionSettled(admittedSession);
      }
      await cancelWizardSessions(context.wizardSessions);
      setupTargetLock.beforeRelease = undefined;
      setupTargetLock.releaseReached = undefined;
    }
  });

  it.each([
    { label: "false", params: { installDaemon: false }, expected: false },
    { label: "true", params: { installDaemon: true }, expected: true },
    { label: "omitted", params: {}, expected: undefined },
  ])("projects installDaemon when $label", async ({ params, expected }) => {
    let receivedInstallDaemon: boolean | undefined;
    const wizardRunner: SetupWizardRunner = async (opts, _runtime, prompter) => {
      receivedInstallDaemon = opts.installDaemon;
      await prompter.note("ready");
    };
    const context = createWizardContext(wizardRunner);
    const respond = await callWizard("wizard.start", { mode: "local", ...params }, context);
    expect(receivedInstallDaemon).toBe(expected);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ done: false, status: "running" });

    await cancelWizardSessions(context.wizardSessions);
  });
});

it.each([false, true])("redacts sensitive defaults after plain step=%s", async (afterPlain) => {
  const context = createWizardContext(async (_opts, _runtime, prompter) => {
    if (afterPlain) {
      await prompter.text({ message: "Display name", initialValue: "OpenClaw" });
    }
    await prompter.text({
      message: "Bot token",
      sensitive: true,
      initialValue: "123456:REAL-SECRET",
    });
  });
  let result = await invokeWizard("wizard.start", {}, context);
  if (afterPlain) {
    expect(result.step).toMatchObject({ initialValue: "OpenClaw" });
    expect(typeof result.sessionId).toBe("string");
    result = await invokeWizard(
      "wizard.next",
      {
        sessionId: result.sessionId,
        answer: { stepId: expectDefined(result.step, "wizard step").id, value: "Renamed" },
      },
      context,
    );
  }
  expect(result.step).toMatchObject({ sensitive: true });
  expect(result.step).not.toHaveProperty("initialValue");
  await cancelWizardSessions(context.wizardSessions);
});

describe("channel setup operator profile", () => {
  it.each(["person", "shared owner", "anonymous"] as const)(
    "offers the operator-account link only to a signed-in person administrator: %s",
    async (kind) => {
      await withOpenClawTestState(
        { scenario: "minimal", prepareProfileCatalog: true },
        async () => {
          const profile =
            kind === "person"
              ? ensureProfileForEmail("ada@example.test")
              : kind === "shared owner"
                ? ensureGatewayOwnerProfile(null)
                : undefined;
          const seen = createDeferred<unknown>();
          const runner = vi.fn(async (opts: { operatorProfile?: unknown }) => {
            seen.resolve(opts.operatorProfile);
          });
          const context = {
            ...createWizardContext(vi.fn()),
            channelWizardRunner: runner,
            getRuntimeConfig: () => ({}),
          };
          const client = authorizationClient(
            "wizard-operator",
            ["operator.admin"],
            profile ? { authenticatedUserProfile: gatewayProfile(profile.id, "Ada") } : {},
          );
          try {
            await expectDefined(
              wizardHandlers["wizard.start"],
              "wizard.start",
            )({
              req: { type: "req", id: "wizard-operator-profile", method: "wizard.start" },
              params: { flow: "channels" },
              respond: vi.fn(),
              context,
              client,
            } as never);
            expect(await seen.promise).toEqual(
              kind === "person" ? { profileId: profile?.id, label: expect.any(String) } : undefined,
            );
          } finally {
            await cancelWizardSessions(context.wizardSessions);
          }
        },
      );
    },
  );
});

describe("lost terminal results", () => {
  async function nextAs(context: WizardTestContext, sessionId: unknown, client: unknown) {
    const respond = vi.fn();
    await expectDefined(
      wizardHandlers["wizard.next"],
      "wizard.next",
    )({
      params: { sessionId },
      respond,
      context,
      client,
    } as never);
    return respond.mock.calls[0];
  }
  async function finish(context: WizardTestContext, sessionId: unknown, client: unknown) {
    for (;;) {
      const [ok, result] = expectDefined(await nextAs(context, sessionId, client), "reply");
      expect(ok).toBe(true);
      if ((result as { done?: boolean }).done) {
        return result;
      }
    }
  }
  const notFound = [
    false,
    undefined,
    expect.objectContaining({ details: { code: "WIZARD_NOT_FOUND" } }),
  ];

  it("answers a kept session's terminal result once more, to its owner only", async () => {
    const runnerSettled = createDeferred();
    const context = suspendedWizard(runnerSettled.promise, "error");
    const start = await startWizard(context);
    const session = getSession(context, start.sessionId);
    const owner = authorizationClient("owner", ["operator.admin"]);
    const other = authorizationClient("other", ["operator.admin"]);
    bindWizardLoginOwner(session, owner);
    keepWizardTerminalResult(session);
    runnerSettled.resolve();

    const terminal = await finish(context, start.sessionId, owner);
    expect(terminal).toMatchObject({
      done: true,
      status: "error",
      error: "Provider rejected sign-in",
    });
    expect(context.wizardSessions.has(String(start.sessionId))).toBe(false);

    expect(await nextAs(context, start.sessionId, other)).toEqual(notFound);
    expect(await nextAs(context, start.sessionId, owner)).toEqual([true, terminal, undefined]);
    expect(await nextAs(context, start.sessionId, owner)).toEqual(notFound);
  });

  it.each(["setup", "channels"] as const)(
    "still forgets a finished %s wizard after its terminal reply",
    async (flow) => {
      const runnerSettled = createDeferred();
      const runner = vi.fn(async (_opts: unknown, _runtime: unknown, prompter: WizardPrompter) => {
        prompter.progress("working");
        await runnerSettled.promise;
      });
      const context = { ...createWizardContext(runner), channelWizardRunner: runner };
      const start = await invokeWizard(
        "wizard.start",
        flow === "channels" ? { flow } : { mode: "local" },
        context,
      );
      runnerSettled.resolve();
      expect(await finish(context, start.sessionId, null)).toMatchObject({ done: true });
      expect(await nextAs(context, start.sessionId, null)).toEqual(notFound);
    },
  );
});
