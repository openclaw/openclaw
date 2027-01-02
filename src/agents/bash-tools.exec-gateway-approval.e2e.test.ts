import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { buildCommandExecApprovalDefaults } from "../auto-reply/reply/commands-private-route.js";
import { buildCommandTestParams } from "../auto-reply/reply/commands.test-harness.js";
import { clearRuntimeConfigSnapshot } from "../config/config.js";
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
import { withTimeout } from "../infra/fs-safe.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { writeSecretStoreEntry } from "../secrets/store/secret-store.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  activateTestChannelRegistry,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../test-utils/channel-plugins.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import { getFinishedSession } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import type { ExecApprovalFollowupOutcome } from "./bash-tools.exec-result.types.js";
import type { ExecApprovalFollowupFactory } from "./bash-tools.exec-types.js";
import { createExecTool } from "./bash-tools.js";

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
    clearSessionStoreCacheForTest();
    resetProcessRegistryForTests();
  });

  async function startApprovalGateway(
    buildConfig: (workspaceDir: string) => Partial<OpenClawConfig>,
    options: { extraEnvKeys?: string[]; configReload?: boolean } = {},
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
      gateway: { port: claim.port, auth: { mode: "token", token } },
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
      setTestEnvValue("OPENCLAW_TEST_MINIMAL_GATEWAY", options.configReload ? "0" : "1");
      clearRuntimeConfigSnapshot();
      clearSessionStoreCacheForTest();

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

  it(
    "delivers the protected override warning with the approved command output",
    { timeout: EXEC_APPROVAL_E2E_TIMEOUT_MS },
    async () => {
      const completion = createDeferredCore<string>();
      const name = "GOG_KEYRING_PASSWORD";
      const { operator, workspaceDir, config } = await startApprovalGateway(
        () => ({
          secrets: { egressProxy: { enabled: true } },
        }),
        { extraEnvKeys: [name] },
      );
      const channel = "approval-proof";
      const plugin = createOutboundTestPlugin({
        id: channel,
        outbound: {
          deliveryMode: "direct",
          sendText: async ({ text }) => {
            completion.resolve(text);
            return { channel, messageId: "completed" };
          },
        },
      });
      await activateTestChannelRegistry(
        createTestRegistry([{ pluginId: channel, plugin, source: "test" }]),
      );
      setTestEnvValue(name, "synthetic-inherited");
      await writeSecretStoreEntry({
        scope: { kind: "team" },
        name,
        value: "synthetic-protected",
        kind: "secret",
        allowedHosts: ["api.example.com"],
        updatedBy: "test",
      });
      const tool = createExecTool({
        config,
        host: "gateway",
        security: "allowlist",
        ask: "always",
        approvalFollowupMode: "direct",
        approvalRunningNoticeMs: 0,
        messageProvider: channel,
        currentChannelId: "operator",
        cwd: workspaceDir,
        sessionKey: "agent:main:collision",
        agentId: "main",
        operationalRunInstance: { instanceId: "approval-proof", runId: "collision" },
      });
      const pending = await tool.execute("collision", {
        command: `node -p "process.env.GOG_KEYRING_PASSWORD?.startsWith('oc-sent-') ? 'SENTINEL_WON' : 'UNEXPECTED'"`,
      });
      const id = requireApprovalId(pending.details);
      expect(JSON.stringify(pending.content)).not.toContain("overrides the inherited");
      await operator.request("exec.approval.resolve", { id, decision: "allow-once" });
      const delivered = await withTimeout(completion.promise, 15_000, {
        message: "missing approved exec follow-up",
      });
      expect(delivered).toContain(
        `SENTINEL_WON\nWarning: secret store entry "${name}" overrides the inherited "${name}"`,
      );
      expect(delivered).not.toMatch(/synthetic-inherited|synthetic-protected|oc-sent-v2\./u);
    },
  );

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
      const resolveFromOlderClient = async (decision: "allow-once" | "deny") => {
        const resolved = await operator.request("approval.resolve", {
          id: await pendingApprovalId(),
          kind: "exec",
          decision,
          note: "Use a copy instead.",
        });
        expect(resolved).toMatchObject({ applied: true, approval: { decision, reason: "user" } });
      };
      const approved = tool.execute("dynamic-predicate-approved", {
        command,
        workdir: workspaceDir,
      });
      await resolveFromOlderClient("allow-once");
      const result = await approved;
      expect(result.content).toMatchObject([
        { type: "text", text: expect.stringContaining("approved") },
      ]);
      expect(result.details).not.toHaveProperty("approvalNote");
      expect(result.details).toMatchObject({
        status: "completed",
        exitCode: 0,
        aggregated: "approved\n",
      });

      const denied = tool.execute("dynamic-predicate-declined", { command, workdir: workspaceDir });
      await resolveFromOlderClient("deny");
      const declined = await denied;
      expect(declined.details).toMatchObject({ code: "SYSTEM_RUN_DENIED" });
      expect(declined.content).not.toContainEqual({
        type: "text",
        text: expect.stringContaining("Use a copy instead."),
      });

      const revoked = tool.execute("dynamic-predicate-revoked", {
        command,
        workdir: workspaceDir,
      });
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

      await vi.waitFor(async () => expect(await wake(oldValue)).toBe(400), {
        timeout: 15_000,
        interval: 500,
      });
      expect(await wake(newValue)).toBe(401);
      expect(await approve(await queue("hook-token-startup"))).toEqual([newName]);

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
      expect(await approve(queued)).toEqual([]);

      expect(await approve(await queue("hook-token-after-reload"))).toEqual([oldName]);
      expect(await wake(newValue)).toBe(400);
      expect(await wake(oldValue)).toBe(401);
    },
    EXEC_APPROVAL_E2E_TIMEOUT_MS,
  );
});
