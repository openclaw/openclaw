import { expect, it, vi } from "vitest";
import "../agents/openclaw-tools.js";
import type {
  ChannelMessageActionContext,
  ChannelPlugin,
} from "../channels/plugins/types.public.js";
import * as configSnapshot from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../gateway/agent-runtime-approval-authority.js";
import { createGatewayMethodRegistry } from "../gateway/methods/registry.js";
import type { OperatorRunRecoverySnapshot } from "../gateway/operator-run-recovery-source.codec.js";
import { recoveryFixture } from "../gateway/operator-run-recovery.test-support.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { createTestPluginRegistry } from "../plugins/registry-runtime.test-helpers.js";
import * as plugins from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-fixtures.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { bindCronJobAdmittedRun, clearCronJobActive, markCronJobActive } from "./active-jobs.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import type { CronScheduledToolCallerOrigin } from "./scheduled-tool-policy.js";
import { cronTestDeps } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { resolveCronOperatorExecutionRevision } from "./service/jobs-tool-policy.js";
import { withCronStore } from "./store.worker.test-support.js";
import { cronJobNeedsCreatorReauthorization } from "./tools-allow.js";
import { createCronScriptRuntime } from "./trigger-script.js";
import type { CronStoredJob } from "./types.js";

it.each(["trigger", "payload"] as const)(
  "preserves creator account authority through real %s preparation and execution",
  async (entry) => {
    await withCronStore("cron-account-policy", async (state) => {
      const registrySnapshot = plugins.captureActivePluginRegistrySnapshot();
      try {
        const config: OpenClawConfig = {
          agents: { defaults: { workspace: state.workspaceDir, skipBootstrap: true } },
          tools: { allow: ["message"] },
          channels: {
            telegram: {
              accounts: {
                work: { botToken: "synthetic-work-token" },
                disabled: { enabled: false, botToken: "synthetic-disabled-token" },
              },
            },
          },
        };
        configSnapshot.setRuntimeConfigSnapshot(config, config);
        const sendText = vi.fn(async (_params: { accountId?: string | null }) => ({
          channel: "telegram" as const,
          messageId: "sent-1",
        }));
        const registry = createTestRegistry([
          {
            pluginId: "telegram",
            source: "test",
            plugin: {
              ...createChannelTestPluginBase({
                id: "telegram",
                config: {
                  listAccountIds: (cfg) => Object.keys(cfg.channels?.telegram?.accounts ?? {}),
                  resolveAccount: (cfg, accountId) =>
                    cfg.channels?.telegram?.accounts?.[accountId ?? "default"] ?? {},
                },
              }),
              messaging: { targetResolver: { looksLikeId: (value: string) => value === "123" } },
              actions: { describeMessageTool: () => ({ actions: ["send"] }) },
              outbound: {
                deliveryMode: "direct",
                resolveTarget: ({ to }: { to?: string }) => ({ ok: true, to: to ?? "123" }),
                sendText,
              },
            },
          },
        ]);
        const runtime = createCronScriptRuntime({ config, loadPluginRegistry: () => registry });
        const signal = new AbortController().signal;
        const invoke = async (accountId: string, channel?: string, runEntry = entry) => {
          const script = `await message({ action: "send", channel: "telegram", accountId: ${JSON.stringify(accountId)}, target: "123", message: "Scheduled report" }); return { fire: false };`;
          const jobId = `account-${runEntry}-${accountId}`;
          const marker = markCronJobActive(jobId);
          const ownerSessionKey = `agent:main:telegram:${accountId}:direct:123`;
          const job: CronStoredJob = makeCronJob({
            id: jobId,
            agentId: "main",
            payload:
              runEntry === "trigger"
                ? { kind: "agentTurn", message: "Collect the report", toolsAllow: ["message"] }
                : {
                    kind: "script",
                    script,
                    toolsAllow: ["message"],
                    ...(runEntry !== entry ? { timeoutSeconds: 60 } : {}),
                  },
            delivery: { mode: "none", channel: "slack", accountId: "delivery" },
            owner: { agentId: "main", sessionKey: ownerSessionKey, accountId },
            scheduledToolPolicy: {
              version: 1,
              mode: "account",
              ownerSessionKey,
              ownerAccountId: accountId,
            },
          });
          if (channel) {
            job.toolsAllowProvenance = {
              version: 1,
              source: "final-executable-surface",
              callerOrigin: { kind: "external", channel },
            };
          }
          const params = {
            occurrence: TEST_SCHEDULED_OCCURRENCE,
            job,
            script,
            state: null,
            abortSignal: signal,
            deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent: () => {} },
            executionIdentity: {
              ingress: { kind: "schedule", boundary: "cron.script", state: "present" } as const,
              onPostAdmission: (admitted) => bindCronJobAdmittedRun(marker, admitted, signal),
            },
          } satisfies Parameters<typeof runtime.evaluateTrigger>[0];
          try {
            return await (runEntry === "trigger"
              ? runtime.evaluateTrigger(params)
              : runtime.executePayload(params));
          } finally {
            clearCronJobActive(jobId, marker);
          }
        };
        plugins.setActivePluginRegistry(createTestRegistry([]));
        const scopedOnly = await invoke("work", "telegram");
        expect(scopedOnly).toMatchObject({
          kind: "error",
          error: expect.stringContaining(
            'Scheduled account "work" is unavailable on channel "telegram". Process registry: plugin not loaded; scoped registry: account listed.',
          ),
        });
        expect(sendText).not.toHaveBeenCalled();
        plugins.setActivePluginRegistry(registry);
        if (entry === "trigger") {
          const warmup = await invoke("work", "telegram", "payload");
          expect(warmup, `fixture warmup: ${JSON.stringify(warmup)}`).toMatchObject({
            kind: "completed",
          });
          expect(sendText).toHaveBeenCalledOnce();
          expect(sendText.mock.calls[0]?.[0]).toMatchObject({ accountId: "work" });
          sendText.mockClear();
        }
        const expected =
          entry === "trigger" ? { kind: "evaluated", fire: false } : { kind: "completed" };
        for (const [accountId, channel, error, sends] of [
          ["work", "telegram", undefined, 1],
          ["work", "slack", 'Scheduled account "work" is unavailable', 1],
          ["work", undefined, 'Scheduled account "work" is unavailable', 1],
          ["work", "telegram", undefined, 2],
          ["missing", "telegram", 'Scheduled account "missing" is unavailable', 2],
          ["disabled", "telegram", "disabled", 2],
        ] as const) {
          const result = await invoke(accountId, channel);
          expect(result, JSON.stringify(result)).toMatchObject(
            error ? { kind: "error", error: expect.stringContaining(error) } : expected,
          );
          expect(sendText).toHaveBeenCalledTimes(sends);
          if (!error && sends === 1) {
            expect(sendText.mock.calls[0]?.[0]).toMatchObject({ accountId: "work" });
          }
        }
      } finally {
        configSnapshot.clearRuntimeConfigSnapshot();
        plugins.restoreActivePluginRegistrySnapshot(registrySnapshot);
      }
    });
  },
);

it("uses the current account or cloner grant for scheduled writes across warm cache changes", async () => {
  await withCronStore("cron-script-delete-origin", async (state) => {
    const registrySnapshot = plugins.captureActivePluginRegistrySnapshot();
    try {
      const accountId = "account-a";
      const target = "123";
      const messageId = "message-a";
      const accounts = { [accountId]: { botToken: "synthetic-account-token" } };
      const config: OpenClawConfig = {
        agents: { defaults: { workspace: state.workspaceDir, skipBootstrap: true } },
        tools: {
          allow: ["exec", "message"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
        channels: { telegram: { accounts } },
      };
      configSnapshot.setRuntimeConfigSnapshot(config, config);
      const handleAction = vi.fn(async (_context: ChannelMessageActionContext) => ({
        content: [{ type: "text" as const, text: "deleted" }],
        details: { ok: true },
      }));
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: "telegram",
          config: {
            listAccountIds: (cfg) => Object.keys(cfg.channels?.telegram?.accounts ?? {}),
            resolveAccount: (cfg, selectedAccountId) =>
              cfg.channels?.telegram?.accounts?.[selectedAccountId ?? "default"] ?? {},
          },
        }),
        messaging: { targetResolver: { looksLikeId: (value) => value === target } },
        actions: {
          describeMessageTool: () => ({ actions: ["delete", "pin"] }),
          providerOwnedReadGates: ["delete"],
          writeAuthorityActions: ["delete"],
          handleAction,
        },
      };
      const owner = createTestPluginRegistry();
      const record = createPluginRecord({
        id: "cron-script-delete-provider",
        origin: "global",
        trustedOfficialInstall: true,
      });
      owner.registry.plugins.push(record);
      owner.createApi(record, { config, registrationMode: "full" }).registerChannel({ plugin });
      const registry = owner.registry;
      plugins.setActivePluginRegistry(registry);

      const script = `await message({ action: "delete", channel: "telegram", accountId: ${JSON.stringify(accountId)}, target: ${JSON.stringify(target)}, messageId: ${JSON.stringify(messageId)} }); return { ok: true };`;
      const controller = new AbortController();
      const ownerSessionKey = `agent:main:telegram:${accountId}:direct:${target}`;
      const { sendHandlers } = await import("../gateway/server-methods/send.js");
      const messageActionHandler = sendHandlers["message.action"];
      if (!messageActionHandler) {
        throw new Error("missing message.action Gateway handler");
      }
      const methods = createGatewayMethodRegistry([
        {
          name: "message.action",
          owner: { kind: "core", area: "message" },
          scope: "operator.write",
          handler: messageActionHandler,
        },
      ]);
      let liveJob: CronStoredJob | undefined;
      const cron: Pick<GatewayRequestContext["cron"], "getJob" | "getDefaultAgentId"> = {
        getJob: (id) => (liveJob?.id === id ? liveJob : undefined),
        getDefaultAgentId: () => "main",
      };
      const gatewayContext = {
        getRuntimeConfig: () => config,
        cron,
        validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
        getGatewayMethodRegistry: () => methods,
        trackExecution: <T>(run: () => Promise<T>) => run(),
        dedupe: new Map(),
      } as GatewayRequestContext;
      const runtime = createCronScriptRuntime({
        config,
        loadPluginRegistry: () => registry,
        resolveGatewayContext: () => gatewayContext,
      });
      const jobId = "script-delete-origin";
      const profile = ensureProfileForEmail("cloner@example.test");
      const invoke = async (
        callerOrigin?: CronScheduledToolCallerOrigin,
        copy?: {
          snapshot?: OperatorRunRecoverySnapshot;
          toolsAllow: string[];
          script: string;
          clonerId?: string;
        },
      ) => {
        const marker = markCronJobActive(jobId);
        const job: CronStoredJob = makeCronJob({
          id: jobId,
          agentId: "main",
          payload: { kind: "script", script, toolsAllow: ["message"] },
          owner: { agentId: "main", sessionKey: ownerSessionKey, accountId },
          scheduledToolPolicy: {
            version: 1,
            mode: "account",
            ownerSessionKey,
            ownerAccountId: accountId,
          },
        });
        if (callerOrigin) {
          job.toolsAllowProvenance = {
            version: 1,
            source: "final-executable-surface",
            callerOrigin,
          };
        }
        if (copy) {
          job.requiresOperatorSource = true;
          delete job.owner;
          delete job.scheduledToolPolicy;
          job.payload = { kind: "script", script: copy.script, toolsAllow: copy.toolsAllow };
          job.ownerProfileId = copy.clonerId ?? profile.id;
          job.createdActor = { type: "human", source: "profile", id: job.ownerProfileId };
          if (copy.snapshot) {
            job.operatorSource = {
              source: {
                kind: "gateway",
                version: 1,
                agentId: "main",
                sourceRunId: "save-copy",
                snapshot: copy.snapshot,
              },
              executionRevision: resolveCronOperatorExecutionRevision(job),
            };
          }
          liveJob = job;
        }
        try {
          return await runtime.executePayload({
            occurrence: TEST_SCHEDULED_OCCURRENCE,
            job,
            streamBatch: undefined,
            abortSignal: controller.signal,
            deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent: () => {} },
            executionIdentity: {
              ingress: { kind: "schedule", boundary: "cron.script", state: "present" },
              onPostAdmission: (admitted) => {
                bindCronJobAdmittedRun(marker, admitted, controller.signal);
              },
            },
          });
        } finally {
          clearCronJobActive(jobId, marker);
        }
      };

      const validOrigin = { kind: "external", channel: "telegram" } as const;
      const first = await invoke(validOrigin);
      expect(first, JSON.stringify(first)).toMatchObject({ kind: "completed" });
      expect(handleAction).toHaveBeenCalledOnce();
      expect(handleAction.mock.calls[0]?.[0]).toMatchObject({
        action: "delete",
        channel: "telegram",
        accountId,
        params: { target: `telegram:${target}`, messageId },
      });

      for (const callerOrigin of [
        undefined,
        { kind: "unknown" },
        { kind: "external", channel: "slack" },
      ] as const) {
        const denied = await invoke(callerOrigin);
        expect(denied, JSON.stringify(denied)).toMatchObject({ kind: "error" });
        expect(denied.kind === "error" ? denied.error : "").toMatch(
          /Scheduled account "account-a" is unavailable|requires matching recorded creator origin/,
        );
        expect(handleAction).toHaveBeenCalledOnce();
      }

      const restored = await invoke(validOrigin);
      expect(restored, JSON.stringify(restored)).toMatchObject({ kind: "completed" });
      expect(handleAction).toHaveBeenCalledTimes(2);

      const cloner = await recoveryFixture(state.stateDir, profile.id, {
        context: gatewayContext,
        config,
      });
      const copy = {
        snapshot: cloner.snapshot,
        toolsAllow: ["exec", "message"],
        script: [
          'const check = await exec({ command: "printf ready" });',
          'if (check.aggregated !== "ready") throw new Error("command did not run");',
          script,
        ].join("\n"),
      };
      const enabled = await invoke(undefined, copy);
      expect(enabled, JSON.stringify(enabled)).toMatchObject({ kind: "completed" });
      expect(handleAction).toHaveBeenCalledTimes(3);
      const handoff = handleAction.mock.calls[2]?.[0];
      expect(handoff?.conversationReadOrigin).toBe("direct-operator");
      expect(handoff?.requesterSenderId).toBeUndefined();
      expect(() => handoff?.assertDirectAdapterHandoff?.()).toThrow(/invocation ended/);

      for (const saved of [
        { ...copy, snapshot: undefined },
        { ...copy, clonerId: ensureProfileForEmail("other-cloner@example.test").id },
      ]) {
        await expect(invoke(undefined, saved)).rejects.toThrow(/person who made it/);
      }
      expect(handleAction).toHaveBeenCalledTimes(3);

      const undeclared = await invoke(undefined, {
        ...copy,
        script: script.replace('"delete"', '"pin"'),
      });
      expect(undeclared).toMatchObject({
        kind: "error",
        error: expect.stringContaining("provider-owned target authorization"),
      });
      expect(handleAction).toHaveBeenCalledTimes(3);

      for (const [scopes, cap, refusal] of [
        [["operator.write"], copy.toolsAllow, "scheduled messaging"],
        [["operator.cron"], ["exec"], "role"],
        [["operator.cron"], ["*"], "role"],
      ] as const) {
        cloner.setConfig({
          ...config,
          gateway: {
            roles: {
              default: "member",
              definitions: {
                member: { agents: "*", sessions: { others: "view" }, scopes: [...scopes] },
              },
            },
          },
        });
        const denied = await invoke(undefined, { ...copy, toolsAllow: [...cap] });
        expect(denied, JSON.stringify(denied)).toMatchObject({
          kind: "error",
          error: expect.stringContaining(refusal),
        });
        expect(handleAction).toHaveBeenCalledTimes(3);
      }
    } finally {
      configSnapshot.clearRuntimeConfigSnapshot();
      plugins.restoreActivePluginRegistrySnapshot(registrySnapshot);
    }
  });
});

it("flags reauthorization exactly when script preparation reaches the missing-channel guard", async () => {
  await withCronStore("cron-script-reauthorization", async (state) => {
    const registrySnapshot = plugins.captureActivePluginRegistrySnapshot();
    try {
      const sessionStorePath = state.statePath("agents", "main", "sessions", "sessions.json");
      const config: OpenClawConfig = {
        agents: { defaults: { workspace: state.workspaceDir, skipBootstrap: true } },
        session: { store: sessionStorePath },
        channels: { telegram: { accounts: { work: {} } } },
      };
      configSnapshot.setRuntimeConfigSnapshot(config, config);
      const plugin = createChannelTestPluginBase({
        id: "telegram",
        config: { listAccountIds: (cfg) => Object.keys(cfg.channels?.telegram?.accounts ?? {}) },
      });
      const registry = createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]);
      plugins.setActivePluginRegistry(registry);
      const runtime = createCronScriptRuntime({ config, loadPluginRegistry: () => registry });
      const signal = new AbortController().signal;
      const direct = "agent:main:telegram:work:direct:123";
      const dashboard = {
        version: 1,
        source: "authenticated-requester",
        callerOrigin: { kind: "control-ui" },
      } as const;
      const local = { ...dashboard, callerOrigin: { kind: "local" } } as const;
      const fork = "agent:main:fork:room";
      await replaceSessionEntry(
        { storePath: sessionStorePath, sessionKey: fork },
        {
          sessionId: "fork-session",
          updatedAt: Date.now(),
          forkSource: {
            sessionKey: "agent:main:telegram:group:dev",
            sessionId: "room-session",
            conversationScope: { channel: "telegram", kind: "group", id: "dev" },
          },
        },
      );
      const requesterOnly = {
        version: 1,
        source: "authenticated-requester",
        channelRequester: { version: 1, channel: "telegram", accountId: "work", senderId: "123" },
      } as const;
      const cases = [
        ["payload", [], 'return { notify: "done" };', false],
        ["trigger", [], "return { fire: false };", false],
        ["payload", [], "return { notify: typeof MCP };", true],
        ["trigger", [], 'return { fire: typeof MCP === "object" };', true],
        ["payload", ["read"], 'return { notify: "done" };', true],
        ["payload", ["read"], 'return { notify: "done" };', true, local],
        ["trigger", ["read"], "return { fire: false };", true, local, "agent:main:fork:empty"],
        ["payload", ["read"], 'return { notify: "done" };', false, local, fork],
        ["payload", ["read"], 'return { notify: "done" };', false, undefined, fork],
        ["trigger", ["read"], "return { fire: false };", false, dashboard, fork],
        ["trigger", ["read"], "return { fire: false };", true, undefined, "agent:main:fork:empty"],
        [
          "payload",
          ["sessions_history"],
          "await sessions_history({}); return {};",
          true,
          requesterOnly,
        ],
      ] as const;
      for (const [
        index,
        [entry, toolsAllow, script, blocked, toolsAllowProvenance, ownerSessionKey = direct],
      ] of cases.entries()) {
        const jobId = `reauthorization-${index}`;
        let job: CronStoredJob = makeCronJob({
          id: jobId,
          agentId: "main",
          payload:
            entry === "payload"
              ? { kind: "script", script, toolsAllow: [...toolsAllow] }
              : { kind: "command", argv: ["true"], toolsAllow: [...toolsAllow] },
          ...(entry === "trigger" ? { trigger: { script } } : {}),
          owner: { agentId: "main", sessionKey: ownerSessionKey, accountId: "work" },
          scheduledToolPolicy: {
            version: 1,
            mode: "account",
            ownerSessionKey,
            ownerAccountId: "work",
          },
        });
        if (toolsAllowProvenance) {
          job.toolsAllowProvenance = toolsAllowProvenance;
        }
        if (ownerSessionKey !== direct) {
          await state.save({ version: 1, jobs: [{ ...job, enabled: false }] });
          const cron = new CronService(
            cronTestDeps({ storePath: state.storePath, sessionStorePath, cronEnabled: false }),
          );
          try {
            const enable = cron.update(job.id, { enabled: true });
            if (blocked) {
              await expect(enable).rejects.toThrow("needs its creator channel");
            } else {
              await expect(enable).resolves.toMatchObject({ enabled: true });
              await cron.update(
                job.id,
                {
                  payload: { kind: job.payload.kind, toolsAllow: [...toolsAllow] },
                },
                { toolsAllowProvenance },
              );
            }
            const saved = (await state.read()).store.jobs[0]!;
            expect(saved.enabled).toBe(!blocked);
            expect(saved.toolsAllowProvenance).toEqual(toolsAllowProvenance);
            expect(saved.scheduledToolPolicy).toEqual(job.scheduledToolPolicy);
            if (!blocked) {
              // Agent turns check for a channel before they can inherit a room.
              await expect(
                cron.update(job.id, {
                  payload: { kind: "agentTurn", message: "Check the report." },
                }),
              ).rejects.toThrow("needs its creator channel");
              expect((await state.read()).store.jobs).toEqual([saved]);
            }
            job = saved;
          } finally {
            cron.stop();
          }
        }
        const marker = markCronJobActive(jobId);
        const params = {
          occurrence: TEST_SCHEDULED_OCCURRENCE,
          job,
          script,
          state: null,
          abortSignal: signal,
          deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent: () => {} },
          executionIdentity: {
            ingress: { kind: "schedule", boundary: "cron.script", state: "present" } as const,
            onPostAdmission: (admitted) => bindCronJobAdmittedRun(marker, admitted, signal),
          },
        } satisfies Parameters<typeof runtime.evaluateTrigger>[0];
        try {
          const result = await (entry === "trigger"
            ? runtime.evaluateTrigger(params)
            : runtime.executePayload(params));
          expect(result, JSON.stringify(result)).toMatchObject(
            blocked
              ? { kind: "error", error: expect.stringContaining("no recorded creator channel") }
              : { kind: entry === "trigger" ? "evaluated" : "completed" },
          );
          if (ownerSessionKey === direct) {
            expect(cronJobNeedsCreatorReauthorization({ job }), `${entry} ${script}`).toBe(blocked);
          }
        } finally {
          clearCronJobActive(jobId, marker);
        }
      }
    } finally {
      configSnapshot.clearRuntimeConfigSnapshot();
      plugins.restoreActivePluginRegistrySnapshot(registrySnapshot);
    }
  });
});
