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
import { withTimeout } from "../infra/fs-safe.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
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
    clearConfigCache();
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

  it.skipIf(process.platform !== "linux")(
    "runs isolated foreground exec under the selected placement's Gateway approval policy",
    async () => {
      const ambientKey = "OPENCLAW_ISOLATED_EXEC_TEST_MARKER";
      const { operator, workspaceDir } = await startApprovalGateway(() => ({}), {
        extraEnvKeys: [ambientKey],
      });
      setTestEnvValue(ambientKey, "synthetic Gateway-only environment");
      await fs.writeFile(path.join(workspaceDir, "proof.txt"), "fixture");
      const executable = path.join(workspaceDir, "runner-fixture");
      const receipt = path.join(workspaceDir, "runner-receipt");
      await fs.writeFile(
        executable,
        [
          "#!/bin/sh",
          'test "$#" = 3 && test "$1" = -- && test "$PWD" = / || exit 70',
          'test -z "$OPENCLAW_ISOLATED_EXEC_TEST_MARKER" || exit 71',
          'cd -- "$2" || exit 72',
          'printf "%s\\n" "$3" >> runner-receipt',
          'exec /bin/sh -c "$3"',
          "",
        ].join("\n"),
        { mode: 0o700 },
      );
      // This stub proves the exact local process ABI, not its OS identity. The
      // packaged three-principal qualification exercises the deployment runner.
      const runnerPlacement = { isolatedLocalRunner: { executable } };
      const runId = "isolated-foreground-guarded-run";
      const tool = createExecTool({
        cwd: workspaceDir,
        mode: "ask",
        host: "gateway",
        agentId: "main",
        runId,
        ...runnerPlacement,
      });
      const command = "test -e *.txt && /usr/bin/printf 'approved literal\\n'";
      await expect(tool.execute("isolated-pty", { command, pty: true })).rejects.toThrow(
        "only supports approved foreground commands",
      );
      const listApprovals = () =>
        operator.request<
          Array<{
            id: string;
            request: { command?: string; runId?: string; ask?: string; cwd?: string };
          }>
        >("exec.approval.list", {});
      const waitForApproval = (expectedCommand: string, expectedRunId: string) =>
        vi.waitFor(
          async () => {
            const request = expectDefined(
              (await listApprovals()).find((entry) => entry.request.command === expectedCommand),
              "isolated command approval",
            );
            expect(request.request).toMatchObject({
              runId: expectedRunId,
              ask: "always",
              cwd: workspaceDir,
            });
            return request.id;
          },
          { timeout: 15_000, interval: 100 },
        );
      expect(await listApprovals()).toEqual([]);

      for (const decision of ["deny", "allow-once"] as const) {
        const pending = tool.execute("isolated-" + decision, { command, timeoutSeconds: 10 });
        const approvalId = await waitForApproval(command, runId);
        expect(existsSync(receipt)).toBe(false);
        await operator.request("exec.approval.resolve", { id: approvalId, decision });
        if (decision === "deny") {
          expect((await pending).details).toMatchObject({ status: "failed" });
          expect(existsSync(receipt)).toBe(false);
        } else {
          expect((await pending).details).toMatchObject({
            status: "completed",
            exitCode: 0,
            aggregated: "approved literal\n",
          });
          // The reviewer sees the submitted text. Execution uses the pinned operands.
          expect(await fs.readFile(receipt, "utf8")).toBe(
            "'/usr/bin/test' -e *.txt && '/usr/bin/printf' 'approved literal\\n'\n",
          );
        }
      }

      const fullDefaults = {
        cwd: workspaceDir,
        host: "gateway",
        security: "full",
        ask: "off",
        agentId: "main",
        runId: "isolated-foreground-full-run",
        approvalFollowupMode: "direct",
        isolatedLocalRunner: { executable, profile: "full" },
      } as const;
      const full = createExecTool({ ...fullDefaults, safeBins: [], nonInteractiveApproval: true });
      await expect(
        full.execute("isolated-full-policy", { command: "/usr/bin/printf 'full policy\\n'" }),
      ).resolves.toMatchObject({
        details: { status: "completed", exitCode: 0, aggregated: "full policy\n" },
      });
      expect(await fs.readFile(receipt, "utf8")).toContain("/usr/bin/printf 'full policy\\n'");

      // The approval owner matches the executable’s real path (including usrmerge and coreutils shims).
      const printfPath = await fs.realpath("/usr/bin/printf");
      const setPolicy = async (security: "deny" | "allowlist" | "full", ask: "off" | "always") => {
        const { hash } = await operator.request<{ hash: string }>("exec.approvals.get", {});
        await operator.request("exec.approvals.set", {
          baseHash: hash,
          file: {
            version: 1,
            defaults: { security, ask, askFallback: "full" },
            agents: { main: { allowlist: [{ pattern: printfPath }] } },
          },
        });
      };
      const blocked = "/usr/bin/touch should-not-start";
      await setPolicy("allowlist", "off");
      const guardedHeadless = createExecTool({
        ...fullDefaults,
        mode: "ask",
        isolatedLocalRunner: { executable },
        safeBins: [],
        nonInteractiveApproval: true,
      });
      await expect(
        guardedHeadless.execute("isolated-guarded-strict-miss", { command: blocked }),
      ).rejects.toThrow("allowlist miss");
      expect(await listApprovals()).toEqual([]);
      await expect(
        full.execute("isolated-full-allowlist", { command: "/usr/bin/printf 'allowlisted'" }),
      ).resolves.toMatchObject({ details: { status: "completed", aggregated: "allowlisted" } });
      await expect(full.execute("isolated-full-miss", { command: blocked })).rejects.toThrow(
        "allowlist miss",
      );
      await expect(
        createExecTool({ ...fullDefaults, safeBins: [], ask: "always" }).execute(
          "isolated-full-allowlist-with-mandatory-ask",
          { command: blocked },
        ),
      ).rejects.toThrow("allowlist miss");
      await setPolicy("deny", "off");
      await expect(full.execute("isolated-full-deny", { command: blocked })).rejects.toThrow(
        "security=deny",
      );
      await setPolicy("full", "always");
      await expect(
        full.execute("isolated-full-headless", { command: blocked }),
      ).resolves.toMatchObject({
        details: { status: "failed" },
      });
      expect(await listApprovals()).toEqual([]);
      const manualCommand = "/usr/bin/printf 'reviewed full'";
      const pending = createExecTool({ ...fullDefaults, safeBins: [] }).execute(
        "isolated-full-mandatory-ask",
        { command: manualCommand, ask: "off" },
      );
      const approvalId = await waitForApproval(manualCommand, fullDefaults.runId);
      expect(await fs.readFile(receipt, "utf8")).not.toContain("reviewed full");
      await operator.request("exec.approval.resolve", { id: approvalId, decision: "allow-once" });
      expect((await pending).details).toMatchObject({
        status: "completed",
        aggregated: "reviewed full",
      });
      expect(await fs.readFile(receipt, "utf8")).toContain("reviewed full");

      await setPolicy("full", "off");
      await expect(
        full.execute("isolated-full-remote", { host: "node", command: blocked }),
      ).rejects.toThrow("only supports approved foreground commands");
      await fs.unlink(executable);
      await expect(
        full.execute("isolated-full-missing-runner", { command: blocked }),
      ).rejects.toThrow("ENOENT");
      expect(existsSync(path.join(workspaceDir, "should-not-start"))).toBe(false);
      expect(await listApprovals()).toEqual([]);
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
});
