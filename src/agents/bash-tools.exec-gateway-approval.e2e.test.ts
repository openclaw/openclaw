import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { buildCommandExecApprovalDefaults } from "../auto-reply/reply/commands-private-route.js";
import { buildCommandTestParams } from "../auto-reply/reply/commands.test-harness.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store-writer-state.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE } from "../gateway/method-scopes.js";
import { startGatewayServer } from "../gateway/server.js";
import { connectGatewayClient, disconnectGatewayClient } from "../gateway/test-helpers.e2e.js";
import { GATEWAY_STARTUP_MUTATED_ENV_KEYS } from "../gateway/test-helpers.env.js";
import {
  acquireGatewayE2ePortBlock,
  startClaimedGateway,
} from "../gateway/test-helpers.listener.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { isEmbeddedMode } from "../infra/embedded-mode.js";
import { withTimeout } from "../infra/fs-safe.js";
import { bindInheritedNativeProcessOwner } from "../process/supervisor/inherited-process-lineage.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { createOpenClawCodingToolsInternalAsync } from "./agent-tools.async.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import { getFinishedSession } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import type { ExecApprovalFollowupOutcome } from "./bash-tools.exec-result.types.js";
import type { ExecApprovalFollowupFactory } from "./bash-tools.exec-types.js";
import { createExecTool } from "./bash-tools.js";

const staleAdmissionInjection = vi.hoisted(() => ({
  armed: false,
  prepareCalls: 0,
  delegationGatewayCalls: 0,
  databaseClosed: false,
  admissionInvalidated: false,
  admissionRecaptured: false,
}));

vi.mock("../infra/exec-approvals-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/exec-approvals-store.js")>();
  const { closeOpenClawStateDatabaseAsync } = await import("../state/openclaw-state-db.js");
  const lifecycle = await import("../state/openclaw-state-db-async-lifecycle.js");
  return {
    ...actual,
    prepareExecApprovalsCurrentRead: async (
      context: Parameters<typeof actual.prepareExecApprovalsCurrentRead>[0],
      onAdmissionRecaptured?: Parameters<typeof actual.prepareExecApprovalsCurrentRead>[1],
    ) => {
      staleAdmissionInjection.prepareCalls += 1;
      if (staleAdmissionInjection.armed) {
        staleAdmissionInjection.armed = false;
        await closeOpenClawStateDatabaseAsync();
        staleAdmissionInjection.databaseClosed = true;
      }
      try {
        return await actual.prepareExecApprovalsCurrentRead(context, (freshContext) => {
          onAdmissionRecaptured?.(freshContext);
          staleAdmissionInjection.admissionRecaptured = true;
        });
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        staleAdmissionInjection.admissionInvalidated ||=
          lifecycle.isStateDatabaseReadAdmissionInvalidatedError(cause ?? error);
        throw error;
      }
    },
  };
});

vi.mock("../state/openclaw-state-db-async-lifecycle.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../state/openclaw-state-db-async-lifecycle.js")>();
  return {
    ...actual,
    isStateDatabaseReadAdmissionInvalidatedError(error: unknown) {
      const invalidated = actual.isStateDatabaseReadAdmissionInvalidatedError(error);
      staleAdmissionInjection.admissionInvalidated ||= invalidated;
      return invalidated;
    },
  };
});

vi.mock("./tools/in-process-gateway.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tools/in-process-gateway.js")>();
  const callerScope = await import("./tools/gateway-caller-context.js");
  return {
    ...actual,
    callInProcessGatewayTool: async (
      ...args: Parameters<typeof actual.callInProcessGatewayTool>
    ) => {
      if (args[0] === "openclaw.chat" && staleAdmissionInjection.armed) {
        staleAdmissionInjection.delegationGatewayCalls += 1;
        await callerScope.getGatewayToolCallerIdentity()?.assertAutoApproveChangesCurrent?.();
        return { reply: "Delegated approval policy admitted." } as Awaited<
          ReturnType<typeof actual.callInProcessGatewayTool>
        >;
      }
      return actual.callInProcessGatewayTool(...args);
    },
  };
});

const TEST_ENV_KEYS = [
  "HOME",
  ...GATEWAY_STARTUP_MUTATED_ENV_KEYS,
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_GATEWAY_TOKEN",
  "OPENCLAW_SKIP_CHANNELS",
  "OPENCLAW_SKIP_GMAIL_WATCHER",
  "OPENCLAW_SKIP_CRON",
  "OPENCLAW_SKIP_CANVAS_HOST",
  "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER",
  "OPENCLAW_SKIP_PROVIDERS",
  "OPENCLAW_TEST_MINIMAL_GATEWAY",
];
const GATEWAY_CONNECT_TIMEOUT_MS = 120_000;
const EXEC_APPROVAL_E2E_TIMEOUT_MS = 180_000;

type Cleanup = () => Promise<void> | void;

function requireApprovalId(details: unknown): string {
  const record = asNonArrayRecord(details);
  if (record?.status !== "approval-pending" || typeof record.approvalId !== "string") {
    throw new Error("expected approval-pending exec result");
  }
  return record.approvalId;
}

function scheduledExec(
  config: OpenClawConfig,
  workspaceDir: string,
  approvalFollowup: ExecApprovalFollowupFactory,
) {
  return expectDefined(
    createOpenClawCodingTools({
      agentId: "main",
      config,
      workspaceDir,
      cwd: workspaceDir,
      sessionPermissionPolicy: { root: workspaceDir, mode: "full" },
      scheduledToolPolicy: {
        version: 1,
        mode: "trusted",
        execTarget: { host: "gateway", ask: "always" },
      },
      exec: { approvalRunningNoticeMs: 0, approvalFollowupMode: "direct", approvalFollowup },
    }).find((candidate) => candidate.name === "exec"),
    "scheduled exec tool",
  );
}

const approvedOutcome = (promise: Promise<ExecApprovalFollowupOutcome>) =>
  withTimeout(promise, 15_000, { message: "timed out waiting for approved exec outcome" });

describe("gateway-hosted exec approvals", () => {
  const cleanup: Cleanup[] = [];

  afterEach(async () => {
    for (const step of cleanup.splice(0).toReversed()) {
      await step();
    }
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearSessionStoreCacheForTest();
    resetProcessRegistryForTests();
  });

  async function startApprovalGateway(
    buildConfig: (workspaceDir: string) => Partial<OpenClawConfig>,
    options: {
      extraEnvKeys?: string[];
      configReload?: boolean;
      resourceProfile?: "standard" | "lean";
    } = {},
  ) {
    const extraEnvKeys = options.extraEnvKeys ?? [];
    const envSnapshot = captureEnv([...TEST_ENV_KEYS, ...extraEnvKeys]);
    cleanup.push(() => envSnapshot.restore());

    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-exec-approval-e2e-"));
    cleanup.push(() => fs.rm(tempHome, { recursive: true, force: true, maxRetries: 5 }));

    const stateDir = path.join(tempHome, ".openclaw");
    const workspaceDir = path.join(tempHome, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });

    const token = "exec-approval-e2e-token";
    const configPath = path.join(stateDir, "openclaw.json");
    await fs.mkdir(stateDir, { recursive: true });
    const claim = await acquireGatewayE2ePortBlock();
    const config: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { workspace: workspaceDir },
        entries: { main: {} },
      },
      gateway: {
        port: claim.port,
        auth: { mode: "token", token },
        ...(options.resourceProfile ? { resources: { profile: options.resourceProfile } } : {}),
      },
      tools: { exec: { host: "gateway", security: "full", ask: "off" } },
      ...buildConfig(workspaceDir),
    };
    const server = await startClaimedGateway(claim, async () => {
      await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

      setTestEnvValue("HOME", tempHome);
      setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", configPath);
      setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", token);
      setTestEnvValue("OPENCLAW_GATEWAY_PORT", String(claim.port));
      setTestEnvValue("OPENCLAW_SKIP_CHANNELS", "1");
      setTestEnvValue("OPENCLAW_SKIP_GMAIL_WATCHER", "1");
      setTestEnvValue("OPENCLAW_SKIP_CRON", "1");
      setTestEnvValue("OPENCLAW_SKIP_CANVAS_HOST", "1");
      setTestEnvValue("OPENCLAW_SKIP_BROWSER_CONTROL_SERVER", "1");
      setTestEnvValue("OPENCLAW_SKIP_PROVIDERS", "1");
      // The minimal test Gateway skips the managed config reloader that config.patch needs.
      setTestEnvValue("OPENCLAW_TEST_MINIMAL_GATEWAY", options.configReload ? "0" : "1");
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      clearSessionStoreCacheForTest();

      // Shared channel stubs make post-connect health checks load unrelated channel runtimes.
      setActivePluginRegistry(createEmptyPluginRegistry());
      return await startGatewayServer(claim.port, {
        bind: "loopback",
        auth: { mode: "token", token },
        controlUiEnabled: false,
        sidecarStartup: "defer",
      });
    });
    cleanup.push(() => server.close());

    const connect = async (clientDisplayName: string, reviewer?: string) => {
      const deviceIdentity = reviewer
        ? loadOrCreateDeviceIdentity({
            path: path.join(
              stateDir,
              "test-device-identities",
              reviewer,
              "client",
              "credentials.sqlite",
            ),
          })
        : undefined;
      const client = await connectGatewayClient({
        url: `ws://127.0.0.1:${claim.port}`,
        token,
        clientDisplayName,
        deviceIdentity,
        clientName: GATEWAY_CLIENT_NAMES.TEST,
        mode: GATEWAY_CLIENT_MODES.TEST,
        scopes: [reviewer ? APPROVALS_SCOPE : ADMIN_SCOPE],
        caps: [GATEWAY_CLIENT_CAPS.EXEC_APPROVALS],
        requestTimeoutMs: GATEWAY_CONNECT_TIMEOUT_MS,
        timeoutMs: GATEWAY_CONNECT_TIMEOUT_MS,
      });
      cleanup.push(() => disconnectGatewayClient(client));
      return { client, deviceIdentity };
    };
    const { client: operator } = await connect("approval operator");
    return { config, configPath, operator, connect, port: claim.port, workspaceDir };
  }

  it.skipIf(process.platform === "win32" || !existsSync("/usr/bin/printf"))(
    "gates dynamic predicates through real gateway approval and process owners",
    async () => {
      const { operator, workspaceDir } = await startApprovalGateway(() => ({
        tools: { exec: { host: "gateway", security: "allowlist", ask: "on-miss" } },
      }));
      await fs.writeFile(path.join(workspaceDir, "proof.txt"), "fixture");
      const command = "test -e *.txt && /usr/bin/printf 'approved\\n'";
      const setPolicy = async (security: "allowlist" | "deny", ask: "on-miss" | "off") => {
        const previous = await operator.request<{ hash: string }>("exec.approvals.get", {});
        await operator.request("exec.approvals.set", {
          baseHash: previous.hash,
          file: {
            version: 1,
            defaults: { security, ask, askFallback: "deny" },
            agents: { main: { allowlist: [{ pattern: "/usr/bin/printf" }] } },
          },
        });
        const current = await operator.request<{
          file: { defaults: { security: string; ask: string } };
        }>("exec.approvals.get", {});
        expect(current.file.defaults).toMatchObject({ security, ask });
      };
      const tool = createExecTool({
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
        safeBins: [],
        cwd: workspaceDir,
        agentId: "main",
      });
      const pendingApprovalId = async () => {
        let id: string | undefined;
        await vi.waitFor(
          async () => {
            const pending = await operator.request<
              Array<{ id: string; request: { command?: string } }>
            >("exec.approval.list", {});
            id = pending.find((entry) => entry.request.command === command)?.id;
            expect(id).toBeDefined();
          },
          { timeout: 15_000, interval: 100 },
        );
        return expectDefined(id, "pending dynamic predicate approval");
      };

      await setPolicy("allowlist", "off");
      const deniedTool = createExecTool({
        host: "gateway",
        security: "allowlist",
        ask: "off",
        safeBins: [],
        cwd: workspaceDir,
        agentId: "main",
      });
      await expect(
        deniedTool.execute("dynamic-predicate-denied", { command, workdir: workspaceDir }),
      ).rejects.toThrow("exec denied: allowlist miss");

      await setPolicy("allowlist", "on-miss");
      const approved = tool.execute("dynamic-predicate-approved", {
        command,
        workdir: workspaceDir,
      });
      const approvedId = await pendingApprovalId();
      await operator.request("exec.approval.resolve", {
        id: approvedId,
        decision: "allow-once",
      });
      expect((await approved).details).toMatchObject({
        status: "completed",
        exitCode: 0,
        aggregated: "approved\n",
      });

      const revoked = tool.execute("dynamic-predicate-revoked", {
        command,
        workdir: workspaceDir,
      });
      // Policy updates can reject execution before their driver RPC returns.
      const rejected = expect(revoked).rejects.toThrow("Exec approval changed before execution");
      const revokedId = await pendingApprovalId();
      await setPolicy("deny", "off");
      await operator.request("exec.approval.resolve", {
        id: revokedId,
        decision: "allow-once",
      });
      await rejected;
    },
    EXEC_APPROVAL_E2E_TIMEOUT_MS,
  );

  it(
    "keeps a scheduled approval floor in a reused full-permission session",
    async () => {
      const { config, operator, connect, workspaceDir } = await startApprovalGateway(
        (workspace) => ({
          agents: {
            ownership: "explicit",
            defaults: { workspace },
            entries: {
              main: { tools: { exec: { cleanupMs: 180_000 } } },
              helper: {},
            },
          },
          tools: {
            exec: {
              host: "gateway",
              security: "full",
              ask: "off",
              cleanupMs: 60_000,
            },
          },
        }),
      );

      const { client: originReviewer, deviceIdentity } = await connect(
        "origin approval reviewer",
        "origin-reviewer",
      );
      const { client: otherReviewer } = await connect("other approval reviewer", "other-reviewer");
      const allowed = createDeferredCore<ExecApprovalFollowupOutcome>();
      let approvedProcessId: string | undefined;
      let resolveOutcome: (outcome: ExecApprovalFollowupOutcome) => void = () => {};
      const tool = scheduledExec(config, workspaceDir, ({ outcome, sessionId }) => {
        approvedProcessId = sessionId;
        resolveOutcome(outcome);
        return undefined;
      });

      const markerPath = path.join(workspaceDir, "denied-marker");
      const deniedPending = await tool.execute("exec-approval-e2e-denied", {
        command: `touch ${JSON.stringify(markerPath)}`,
        workdir: workspaceDir,
        timeoutSeconds: 5,
      });
      const deniedApprovalId = requireApprovalId(deniedPending.details);
      await operator.request(
        "exec.approval.resolve",
        { id: deniedApprovalId, decision: "deny" },
        { timeoutMs: 10_000 },
      );
      await expect(fs.stat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });

      resolveOutcome = allowed.resolve;

      const pending = await tool.execute("exec-approval-e2e", {
        command: "printf 'smoke\\n'",
        workdir: workspaceDir,
        timeoutSeconds: 5,
      });
      const approvalId = requireApprovalId(pending.details);

      const helperTools = createOpenClawCodingTools({ agentId: "helper", config, workspaceDir });
      const helperProcess = expectDefined(
        helperTools.find((candidate) => candidate.name === "process"),
        "helper process tool",
      );
      await helperProcess.execute("helper-process-during-approval", { action: "list" });

      await operator.request(
        "exec.approval.resolve",
        { id: approvalId, decision: "allow-once" },
        { timeoutMs: 10_000 },
      );

      expect(await approvedOutcome(allowed.promise)).toMatchObject({
        status: "completed",
        exitCode: 0,
        aggregated: "smoke",
      });
      const finished = expectDefined(
        getFinishedSession(expectDefined(approvedProcessId, "approved process identity")),
        "retained approved process output",
      );
      expect(finished.expiresAt - finished.endedAt).toBe(180_000);

      const {
        messageProvider,
        currentChannelId,
        currentThreadTs,
        accountId,
        approvalReviewerDeviceId,
      } = buildCommandExecApprovalDefaults(
        buildCommandTestParams(
          "/diagnostics",
          config,
          {
            Provider: "webchat",
            Surface: "webchat",
            From: "owner",
            To: "owner",
            ApprovalReviewerDeviceId: expectDefined(deviceIdentity, "origin reviewer identity")
              .deviceId,
            OriginatingTo: "owner",
          },
          { workspaceDir },
        ),
      );
      const routed = createDeferredCore<ExecApprovalFollowupOutcome>();
      const routedTool = createExecTool({
        host: "gateway",
        security: "allowlist",
        ask: "always",
        allowBackground: true,
        approvalRunningNoticeMs: 0,
        approvalFollowupMode: "direct",
        approvalFollowup: ({ outcome: routedOutcome }) => {
          routed.resolve(routedOutcome);
          return undefined;
        },
        cwd: workspaceDir,
        agentId: "main",
        sessionKey: "agent:main:main",
        messageProvider,
        currentChannelId,
        currentThreadTs,
        accountId,
        approvalReviewerDeviceId,
      });
      const routedPending = await routedTool.execute("exec-approval-device-custody", {
        command: "printf 'device-bound-smoke\\n'",
        workdir: workspaceDir,
        background: true,
        timeoutSeconds: 5,
      });
      const routedApprovalId = requireApprovalId(routedPending.details);

      await expect(
        otherReviewer.request(
          "exec.approval.resolve",
          { id: routedApprovalId, decision: "allow-once" },
          { timeoutMs: 10_000 },
        ),
      ).rejects.toThrow("unknown or expired approval id");
      await originReviewer.request(
        "exec.approval.resolve",
        { id: routedApprovalId, decision: "allow-once" },
        { timeoutMs: 10_000 },
      );

      expect(await approvedOutcome(routed.promise)).toMatchObject({
        status: "completed",
        exitCode: 0,
        aggregated: "device-bound-smoke",
      });
    },
    EXEC_APPROVAL_E2E_TIMEOUT_MS,
  );

  it(
    "withholds the active hook token source from exec children at startup and across reload",
    async () => {
      const oldName = "OPENCLAW_E2E_HOOK_SOURCE_OLD";
      const newName = "OPENCLAW_E2E_HOOK_SOURCE_NEW";
      const oldValue = "synthetic-old-hook-ingress-value";
      const newValue = "synthetic-new-hook-ingress-value";
      const { config, operator, port, workspaceDir } = await startApprovalGateway(
        () => {
          setTestEnvValue(oldName, oldValue);
          setTestEnvValue(newName, newValue);
          return {
            plugins: { enabled: false },
            hooks: { enabled: true, token: `\${${oldName}}` },
          };
        },
        { extraEnvKeys: [oldName, newName], configReload: true },
      );
      // An empty wake text fails validation after authentication (400) while a rejected
      // bearer stops at 401, so the probe checks ingress auth without enqueueing a wake.
      const wake = async (bearer: string) =>
        (
          await fetch(`http://127.0.0.1:${port}/hooks/wake`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
            body: JSON.stringify({ text: "", mode: "next-heartbeat" }),
          })
        ).status;

      let resolveOutcome: (outcome: ExecApprovalFollowupOutcome) => void = () => {};
      const tool = scheduledExec(config, workspaceDir, ({ outcome }) => {
        resolveOutcome(outcome);
        return undefined;
      });
      const queue = async (id: string) => {
        const outcome = new Promise<ExecApprovalFollowupOutcome>((resolve) => {
          resolveOutcome = resolve;
        });
        const pending = await tool.execute(id, {
          command: "env",
          workdir: workspaceDir,
          timeoutSeconds: 5,
        });
        return { id, approvalId: requireApprovalId(pending.details), outcome };
      };
      const allowOnce = (approvalId: string) =>
        operator.request(
          "exec.approval.resolve",
          { id: approvalId, decision: "allow-once" },
          { timeoutMs: 10_000 },
        );
      const approve = async (queued: Awaited<ReturnType<typeof queue>>) => {
        await allowOnce(queued.approvalId);
        const outcome = await approvedOutcome(queued.outcome);
        expect(outcome.status).toBe("completed");
        const inherited = new Set(outcome.aggregated.split("\n").map((line) => line.split("=")[0]));
        return [oldName, newName].filter((name) => inherited.has(name));
      };

      // Startup: hook ingress accepts the referenced value; exec children never see it.
      await vi.waitFor(async () => expect(await wake(oldValue)).toBe(400), {
        timeout: 15_000,
        interval: 500,
      });
      expect(await wake(newValue)).toBe(401);
      expect(await approve(await queue("hook-token-startup"))).toEqual([newName]);

      // An approval still pending when hooks.token is reloaded to another env name.
      const queued = await queue("hook-token-queued");
      const before = await operator.request<{ hash: string }>("config.get", {});
      await operator.request("config.patch", {
        baseHash: before.hash,
        raw: JSON.stringify({ hooks: { token: `\${${newName}}` } }),
      });
      await vi.waitFor(async () => expect(await wake(newValue)).toBe(400), {
        timeout: 15_000,
        interval: 500,
      });
      // The started exec still launches. Its env was prepared at startup without the old
      // name, and launch drops the newly referenced one. Awaiting it keeps its follow-up
      // from settling the next probe's outcome.
      expect(await approve(queued)).toEqual([]);

      // After reload: ingress follows the new name and only that name is withheld.
      expect(await approve(await queue("hook-token-after-reload"))).toEqual([oldName]);
      expect(await wake(newValue)).toBe(400);
      expect(await wake(oldValue)).toBe(401);
    },
    EXEC_APPROVAL_E2E_TIMEOUT_MS,
  );

  it(
    "recaptures stale admission and launches a real command through Gateway",
    async () => {
      staleAdmissionInjection.armed = false;
      staleAdmissionInjection.prepareCalls = 0;
      staleAdmissionInjection.delegationGatewayCalls = 0;
      staleAdmissionInjection.databaseClosed = false;
      staleAdmissionInjection.admissionInvalidated = false;
      staleAdmissionInjection.admissionRecaptured = false;
      const nativeOwner = pathToFileURL(
        path.join(process.cwd(), "dist", "process", "supervisor", "service-child-group-anchor.js"),
      ).href;
      // Teardown must close the Gateway before releasing its inherited native owner.
      cleanup.push(bindInheritedNativeProcessOwner(nativeOwner));
      // Exercise the regular worker topology in small-container proof runners.
      const { config, operator, workspaceDir } = await startApprovalGateway(
        () => ({
          tools: { exec: { host: "gateway", security: "full", ask: "off" } },
          // Keep the optional browser loopback reader out of this exec-preparation probe.
          browser: { ssrfPolicy: {} },
        }),
        { resourceProfile: "standard" },
      );
      const approvals = await operator.request<{ hash: string }>("exec.approvals.get", {});
      await operator.request("exec.approvals.set", {
        baseHash: approvals.hash,
        file: {
          version: 1,
          defaults: { security: "full", ask: "off", askFallback: "deny" },
          agents: { main: { allowlist: [{ pattern: "/usr/bin/printf" }] } },
        },
      });

      staleAdmissionInjection.armed = true;
      let toolReady = false;
      let delegateToolReady = false;
      let delegationSucceeded = false;
      let delegationError: unknown;
      let toolConstructionError: unknown;
      let launchResult: unknown;
      let launchError: unknown;
      try {
        const tools = await createOpenClawCodingToolsInternalAsync({
          agentId: "main",
          config,
          workspaceDir,
          cwd: workspaceDir,
          runSessionKey: "agent:main:gateway-stale-admission",
          exec: { approvalRunningNoticeMs: 0 },
        });
        const tool = expectDefined(
          tools.find((candidate) => candidate.name === "exec"),
          "production exec tool",
        );
        const delegate = expectDefined(
          tools.find((candidate) => candidate.name === "openclaw"),
          "production OpenClaw delegate tool",
        );
        toolReady = true;
        delegateToolReady = tools.some((candidate) => candidate.name === "openclaw");
        try {
          await delegate.execute("stale-admission-delegation", {
            message: "config get tools.exec",
          });
          delegationSucceeded = true;
        } catch (error) {
          delegationError = error;
        }
        if (delegationSucceeded) {
          try {
            launchResult = await tool.execute("stale-admission-gateway-proof", {
              command: "/usr/bin/printf 'PR203858_GATEWAY_EXEC_LAUNCHED\\n'",
              workdir: workspaceDir,
              timeoutSeconds: 5,
            });
          } catch (error) {
            launchError = error;
          }
        }
      } catch (error) {
        toolConstructionError = error;
      }
      let launchTranscript = "";
      try {
        launchTranscript = JSON.stringify({ launchResult, launchError });
      } catch {
        launchTranscript = String(launchResult ?? launchError ?? "");
      }
      const commandLaunched = launchTranscript.includes("PR203858_GATEWAY_EXEC_LAUNCHED");
      const side = process.env.PROOF_SIDE === "base" ? "base" : "candidate";
      process.stderr.write(
        `PR203858_GATEWAY_PROOF ${JSON.stringify({
          side,
          testedSha: process.env.PROOF_HEAD_SHA ?? null,
          gateway: "loopback",
          embeddedMode: isEmbeddedMode(),
          approvalPreparationCalls: staleAdmissionInjection.prepareCalls,
          delegationGatewayCalls: staleAdmissionInjection.delegationGatewayCalls,
          databaseClosedAfterAdmissionCapture: staleAdmissionInjection.databaseClosed,
          staleAdmissionObserved: staleAdmissionInjection.admissionInvalidated,
          admissionRecaptured: staleAdmissionInjection.admissionRecaptured,
          toolReady,
          delegateToolReady,
          delegationSucceeded,
          delegationFailed: delegationError !== undefined,
          constructionFailed: toolConstructionError !== undefined,
          commandLaunched,
          commandOutput: commandLaunched ? "PR203858_GATEWAY_EXEC_LAUNCHED" : null,
        })}\n`,
      );
      expect(staleAdmissionInjection.prepareCalls).toBeGreaterThan(0);
      expect(staleAdmissionInjection.delegationGatewayCalls).toBe(1);
      expect(staleAdmissionInjection.databaseClosed).toBe(true);
      expect(staleAdmissionInjection.admissionInvalidated).toBe(true);
      expect(staleAdmissionInjection.admissionRecaptured).toBe(side === "candidate");
      if (side === "candidate") {
        expect(
          toolReady,
          toolConstructionError instanceof Error ? toolConstructionError.message : undefined,
        ).toBe(true);
        expect(toolConstructionError).toBeUndefined();
        expect(delegationSucceeded).toBe(true);
        expect(delegationError).toBeUndefined();
        expect(commandLaunched).toBe(true);
        expect(launchError).toBeUndefined();
      } else {
        expect(toolReady).toBe(true);
        expect(toolConstructionError).toBeUndefined();
        expect(delegationSucceeded).toBe(false);
        expect(delegationError).toBeDefined();
        expect(commandLaunched).toBe(false);
      }
    },
    EXEC_APPROVAL_E2E_TIMEOUT_MS,
  );
});
