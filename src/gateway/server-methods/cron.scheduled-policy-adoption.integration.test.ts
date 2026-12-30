import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { persistAuthProfileBatch } from "../../agents/auth-profiles/upsert-with-lock.js";
import {
  bindActiveCronCreatorAuthorityResolver,
  bindCronManagementGrant,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapabilityResolver,
} from "../../agents/cron-creator-authority-context.js";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import * as gatewayModule from "../../agents/tools/gateway.js";
import { getCommandOwnerAuthority } from "../../auto-reply/command-owner-authority.js";
import { resolveReplyCronChannelRequester } from "../../auto-reply/reply/get-reply-run.cron-requester.js";
import { buildSessionEventContext } from "../../auto-reply/reply/session-event-context.js";
import { prepareSessionEventTargetForHost } from "../../auto-reply/reply/session-event-target.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../../channels/message-access/host-ingress.test-support.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfig,
  setRuntimeConfigSnapshot,
} from "../../config/config.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { resolveScheduledRequester } from "../../cron/execution-context.js";
import * as deliveryTargets from "../../cron/isolated-agent/delivery-target.js";
import type { CronScheduledToolCallerOrigin } from "../../cron/scheduled-tool-policy.js";
import type { CronService } from "../../cron/service.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import { createCronScriptRuntime } from "../../cron/trigger-script.js";
import type { CronJobCreate, CronJobPatch } from "../../cron/types.js";
import {
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import * as plugins from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createDirectOutboundTestAdapter,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { mintCronCreatorAuthorityGrant } from "../cron-creator-authority-grant.js";
import type { CronAuthenticatedChannelRequester } from "../cron-creator-authority-grant.types.js";
import { captureCronJobTurnTarget } from "../cron-job-turn-target.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { callCron, createHistoryJob, createReadService } from "./cron-read.test-support.js";
import { cronAccountPolicy, requireRecord } from "./cron.validation.test-support.js";
import type { GatewayClient } from "./types.js";

// Keep Vitest's cold tool and executor transforms outside the trigger deadline.
// The real tool construction, policy checks and script still run inside it.
await Promise.all([
  import("../../agents/core-coding-tools.js"),
  import("../../agents/openclaw-tools.js"),
  import("../../agents/code-mode-node.js"),
]);

const sessionKey = "agent:main:discord:group:policy-adoption";
const sessionId = "scheduled-policy-session";
const accountId = "work";
const cfg: OpenClawConfig = {
  agents: { entries: { main: { model: "openai/gpt-4.1" } } },
  commands: { ownerAllowFrom: ["discord:owner-1", "telegram:owner-1", "slack:owner-1"] },
};
const accountPolicy = cronAccountPolicy(sessionKey, accountId);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let stateDir: string | undefined;
let cron: CronService | undefined;

beforeEach(() => {
  stateDir = tempDirs.make("openclaw-scheduled-policy-adoption-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  setRuntimeConfigSnapshot(cfg);
  replaceSessionEntrySync(
    { sessionKey },
    { sessionId, updatedAt: 1, lifecycleRevision: "policy-adoption" },
  );
});

afterEach(async () => {
  cron?.stop();
  cron = undefined;
  if (stateDir) {
    await cleanupSessionStateForTest({ stateDir });
  }
  stateDir = undefined;
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function withAgentManagement<T>(
  run: (
    identity: AgentRuntimeIdentity,
    management: NonNullable<ReturnType<typeof bindCronManagementGrant>>,
    capability: NonNullable<ReturnType<typeof createCronCreatorAuthorityCapability>>,
  ) => Promise<T>,
  options: {
    origin?: CronScheduledToolCallerOrigin;
    channel?: string;
    sessionKey?: string;
    channelRequester?: CronAuthenticatedChannelRequester;
  } = {},
): Promise<T> {
  const callerSessionKey = options.sessionKey ?? sessionKey;
  const channel = options.channel ?? "discord";
  const runId = "scheduled-policy-management";
  const operationalRunInstance = createOperationalRunInstanceRef(runId);
  const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
  registerAgentRunContext(runId, { agentId: "main", sessionKey: callerSessionKey, sessionId });
  const identity: AgentRuntimeIdentity = {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: callerSessionKey,
    turnSourceChannel: channel,
    turnSourceAccountId: accountId,
    operationalRunInstance,
    delegatedAuthority: { kind: "local", ...authority },
  };
  try {
    const capability = expectDefined(
      createCronCreatorAuthorityCapability(
        runId,
        options.origin ?? { kind: "unknown" },
        { source: "channel-owner" },
        undefined,
        options.channelRequester,
      ),
      "current management capability",
    );
    return await runWithCronCreatorAuthorityCapability(capability, () =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: callerSessionKey,
          turnSourceChannel: channel,
          turnSourceAccountId: accountId,
          operationalRunInstance,
          approvalAuthority: authority,
        },
        () =>
          run(
            identity,
            expectDefined(bindCronManagementGrant(runId), "management binding"),
            capability,
          ),
      ),
    );
  } finally {
    releaseAgentRunDelegatedAuthority(authority);
    clearAgentRunContext(runId);
  }
}

function createFixture(channels?: string[]) {
  const storePath = path.join(expectDefined(stateDir, "test state"), "cron", "jobs.json");
  const service = createReadService({
    storePath,
    ...(channels && { listConfiguredChannels: () => channels }),
    cronEnabled: false,
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
  });
  cron = service;
  const context = createDirectChatContext({
    cron: service,
    cronStorePath: storePath,
    getRuntimeConfig: () => cfg,
    validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
  });
  const makeJob = (overrides: Partial<CronJobCreate>): CronJobCreate => ({
    ...createHistoryJob("main", sessionKey, "Scheduled account policy"),
    enabled: true,
    schedule: { kind: "every", everyMs: 3_600_000 },
    payload: { kind: "agentTurn", message: "Check status", toolsAllow: ["message"] },
    ...overrides,
  });
  return { storePath, service, context, makeJob };
}

function localReport(channels: string[]) {
  const previous = plugins.captureActivePluginRegistrySnapshot();
  onTestFinished(() => plugins.restoreActivePluginRegistrySnapshot(previous));
  plugins.setActivePluginRegistry(
    createTestRegistry(
      channels.map((id) => ({
        pluginId: id,
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({
            id,
            config: { listAccountIds: () => [id === "slack" ? "other" : accountId] },
          }),
          messaging: { targetPrefixes: [id] },
          outbound: createDirectOutboundTestAdapter({ channel: id }),
        },
      })),
    ),
  );
  const { service, storePath, context, makeJob } = createFixture(channels);
  const key = "agent:main:dashboard:report";
  const origin = { kind: "local" } as const;
  const input = makeJob({
    sessionKey: key,
    owner: { agentId: "main", sessionKey: key, accountId },
    delivery: { mode: "announce", channel: "telegram", to: "123" },
  });
  const authority = {
    scheduledToolPolicy: cronAccountPolicy(key, accountId),
    toolsAllowProvenance: { version: 1, source: "authenticated-requester", callerOrigin: origin },
  } as const;
  const read = async () => (await loadCronStore(storePath)).jobs;
  return { service, context, key, origin, input, authority, read };
}

function rememberRoute(key: string, channel: "slack" | "telegram") {
  replaceSessionEntrySync(
    { agentId: "main", sessionKey: key },
    {
      sessionId: "local-route",
      updatedAt: 1,
      delivery: normalizeSessionDeliveryState({
        context: { channel, to: "123", accountId: channel === "slack" ? "other" : accountId },
      }),
    },
  );
}

it("preserves a local account job when its new last route has no channel", async () => {
  const { service, context, key, origin, input, authority, read } = localReport([
    "telegram",
    "slack",
  ]);
  const { id } = await service.add(input, authority);
  const saved = await read();
  expect(saved).toMatchObject([
    {
      enabled: true,
      delivery: { channel: "telegram" },
      scheduledToolPolicy: { mode: "account", ownerAccountId: accountId },
      toolsAllowProvenance: { callerOrigin: origin },
    },
  ]);
  await withAgentManagement(
    async (identity, management) => {
      const resolve = vi.spyOn(deliveryTargets, "resolveDeliveryTarget");
      const edit = async () => {
        const client = createSyntheticPluginRuntimeClient();
        client.internal = {
          ...client.internal,
          agentRuntimeIdentity: {
            ...identity,
            cronManagementGrant: management.mint("cron.update"),
          },
        };
        const patch = { delivery: { channel: "last" } };
        return await callCron(context, "cron.update", { id, patch }, { client });
      };
      const reply = await edit();
      expect(reply.mock.calls).toEqual([
        [
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("delivery.channel") }),
        ],
      ]);
      expect(await read()).toEqual(saved);
      expect(resolve).toHaveBeenCalledOnce();
      rememberRoute(key, "slack");
      const mismatch = await edit();
      await expect(resolve.mock.results[1]?.value).resolves.toMatchObject({
        ok: true,
        channel: "slack",
        accountId: "other",
      });
      expect(mismatch.mock.calls).toEqual([
        [
          false,
          undefined,
          expect.objectContaining({ message: expect.stringContaining("account") }),
        ],
      ]);
      expect(await read()).toEqual(saved);
      rememberRoute(key, "telegram");
      const accepted = await edit();
      expect(accepted.mock.calls).toEqual([
        [true, expect.objectContaining({ id, reauthorizationRequired: false }), undefined],
      ]);
      const sourceConversation = { sessionKey: key, sessionId: "local-route" };
      expect(resolve.mock.calls[2]?.[2]).toMatchObject({ sessionKey: key, sourceConversation });
      expect(resolve).toHaveBeenCalledTimes(3);
      expect(await read()).toMatchObject([
        {
          id,
          enabled: true,
          sourceConversation,
          delivery: { channel: "last", to: "123" },
          toolsAllowProvenance: { callerOrigin: origin },
        },
      ]);
    },
    { origin, sessionKey: key },
  );
});

it.each([
  { channel: "slack", to: "123" },
  { channel: "last", to: "slack:123" },
])("refuses a route to $channel / $to without the scheduled account", async (delivery) => {
  const { service, input, authority, read } = localReport(["telegram", "slack"]);
  const { id } = await service.add(input, authority);
  const saved = await read();
  await expect(service.update(id, { delivery }, authority)).rejects.toThrow(
    /account.*delivery.channel/,
  );
  expect(await read()).toEqual(saved);
});

it("checks the run conversation when a failed route still names a channel", async () => {
  const { service, input, authority, read, key } = localReport(["telegram", "slack"]);
  const target = "agent:main:daily";
  const { id } = await service.add(
    { ...input, sessionTarget: `session:${target}` },
    { ...authority, sourceConversation: { sessionKey: key, sessionId: "creator" } },
  );
  const saved = await read();
  const resolve = vi.spyOn(deliveryTargets, "resolveDeliveryTarget");
  const edit = () => service.update(id, { delivery: { to: null } }, authority);
  await expect(edit()).rejects.toThrow("delivery.channel");
  expect(await read()).toEqual(saved);
  rememberRoute(target, "slack");
  await expect(edit()).rejects.toThrow(/account.*delivery.channel/);
  expect(await read()).toEqual(saved);
  rememberRoute(target, "telegram");
  await expect(edit()).resolves.toMatchObject({ id, enabled: true });
  expect(resolve).toHaveBeenCalledTimes(3);
  for (const result of resolve.mock.results) {
    await expect(result.value).resolves.toMatchObject({ ok: false, channel: "telegram" });
  }
});

it("checks the account in a quiet run conversation before activation", async () => {
  const { service, input, authority, read } = localReport(["telegram", "slack"]);
  const target = "agent:main:daily";
  const job = { ...input, sessionTarget: `session:${target}`, delivery: { mode: "none" } } as const;
  rememberRoute(target, "slack");
  await expect(service.add(job, authority)).rejects.toThrow("scheduled account");
  expect(await read()).toEqual([]);
  rememberRoute(target, "telegram");
  await expect(service.add(job, authority)).resolves.toMatchObject({ enabled: true });
});

it("checks a local account route on creation, replacement and enable but still allows pausing", async () => {
  const { service, input, authority, read } = localReport(["telegram", "slack"]);
  const report = { ...input, declarationKey: "agent:main:account-report" };
  const delivery = { mode: "announce", channel: "last", to: "123" } as const;
  const declare = () => service.add({ ...report, delivery }, authority);
  await expect(declare()).rejects.toThrow("delivery.channel");
  expect(await read()).toEqual([]);
  const { id } = await service.add(report, authority);
  const saved = await read();
  await expect(declare()).rejects.toThrow("delivery.channel");
  const captureRuntimeAuthority = vi.fn();
  await expect(
    service.update(
      id,
      { delivery: { ...delivery, mode: "none" } },
      {
        ...authority,
        captureRuntimeAuthority,
      },
    ),
  ).rejects.toThrow("delivery.channel");
  expect(captureRuntimeAuthority).not.toHaveBeenCalled();
  expect(await read()).toEqual(saved);
  await service.update(id, { enabled: false, delivery }, authority);
  await service.update(id, { description: "Edit while paused" });
  await expect(service.update(id, { enabled: true })).rejects.toThrow("delivery.channel");
  expect(await read()).toMatchObject([
    { id, enabled: false, description: "Edit while paused", delivery },
  ]);
  await expect(
    service.update(id, { enabled: true, delivery: { channel: "telegram" } }, authority),
  ).resolves.toMatchObject({ id, enabled: true, delivery: { channel: "telegram" } });
});

it.each([
  { channels: ["telegram", "slack"], to: "telegram:123" },
  { channels: ["telegram"], to: "123" },
  { channels: ["telegram"], to: undefined },
])("accepts a local account channel for $channels with recipient $to", async ({ channels, to }) => {
  const { service, input, authority, read } = localReport(channels);
  const delivery = { mode: "announce", channel: "last", to } as const;
  const resolve = vi.spyOn(deliveryTargets, "resolveDeliveryTarget");
  const { id } = await service.add({ ...input, delivery }, authority);
  expect(resolve).toHaveBeenCalledOnce();
  await expect(resolve.mock.results[0]?.value).resolves.toMatchObject({
    ok: to !== undefined,
    channel: "telegram",
  });
  expect(await read()).toMatchObject([{ id, enabled: true, delivery: { channel: "last" } }]);
});

function routeCronCallsToGateway(
  context: ReturnType<typeof createFixture>["context"],
  identity: AgentRuntimeIdentity,
) {
  return vi
    .spyOn(gatewayModule, "callGatewayTool")
    .mockImplementation(async <T>(method: string, _options: unknown, params: unknown) => {
      const client = createSyntheticPluginRuntimeClient();
      client.internal = {
        ...client.internal,
        agentRuntimeIdentity: { ...identity, ...getGatewayToolCallerIdentity() },
      };
      const respond = await callCron(context, method, requireRecord(params, "Cron request"), {
        client,
      });
      const [ok, result, error] = expectDefined(respond.mock.calls[0], "response");
      if (!ok) {
        throw new GatewayClientRequestError(error ?? { message: "request failed" });
      }
      return result as T;
    });
}

function expectUpdateRevisions(
  calls: ReturnType<typeof routeCronCallsToGateway>,
  attempts: number,
) {
  const revisions = calls.mock.calls
    .filter(([method]) => method === "cron.update")
    .map((call) => requireRecord(call[2], "update").expectedConfigRevision);
  expect(revisions).toEqual(Array.from({ length: attempts }, () => expect.any(String)));
  expect(new Set(revisions).size).toBe(attempts);
}

const otherRoom = "agent:main:discord:group:other";
const unboundSession = "agent:main:other";
it.each(["manager", "creator", "disable"] as const)(
  "handles a concurrent rename during a %s tool edit",
  async (kind) => {
    const { service, storePath, context, makeJob } = createFixture();
    const creator = kind === "creator";
    const owner = { agentId: "main", sessionKey: creator ? sessionKey : otherRoom, accountId };
    const original = { kind: "cron" as const, expr: "0 9 * * *", tz: "Europe/Paris" };
    const job = await service.add(
      makeJob({
        owner,
        schedule: original,
        payload: { kind: "agentTurn", message: "Check status", toolsAllow: ["read", "message"] },
      }),
      { scheduledToolPolicy: cronAccountPolicy(owner.sessionKey, accountId) },
    );
    await withAgentManagement(
      async (identity, _management, capability) => {
        const resolveCreatorToolAuthority = vi.fn(async () => ({
          tools: ["read"],
          provenance: { version: 1 as const, source: "final-executable-surface" as const },
          grant: mintCronCreatorAuthorityGrant(capability),
        }));
        const write = service.updateWithPrecondition.bind(service);
        vi.spyOn(service, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
          await service.update(job.id, { name: "Renamed" });
          return await write(...args);
        });
        const calls = routeCronCallsToGateway(context, identity);
        const tool = createCronTool({
          runId: identity.operationalRunInstance.runId,
          agentSessionKey: sessionKey,
          agentAccountId: accountId,
          creatorToolAllowlist: ["read"],
          resolveCreatorToolAuthority,
        });
        const schedule = { kind: "cron", expr: "0 10 * * *" };
        const update = tool.execute("edit", {
          action: "update",
          jobId: job.id,
          job: {
            schedule,
            payload: { toolsAllow: ["read"] },
            ...(kind === "disable" ? { enabled: false } : {}),
          },
        });
        const retry = kind !== "disable";
        if (retry) {
          await expect(update).resolves.toMatchObject({ details: { id: job.id } });
        } else {
          await expect(update).rejects.toMatchObject({ details: { code: "CRON_JOB_CHANGED" } });
        }
        expectUpdateRevisions(calls, retry ? 2 : 1);
        expect(resolveCreatorToolAuthority).toHaveBeenCalledTimes(creator ? 2 : 0);
        expect((await loadCronStore(storePath)).jobs[0]).toMatchObject({
          enabled: true,
          name: "Renamed",
          owner,
          schedule: retry ? { ...schedule, tz: original.tz } : original,
          payload: { toolsAllow: retry ? ["read"] : ["read", "message"] },
        });
      },
      { origin: { kind: "local" } },
    );
  },
);

it.each([
  ["owner", sessionKey],
  ["known tool", sessionKey],
  ["other session", otherRoom],
  ["other session", unboundSession],
  ["other account", sessionKey],
  ["borrowed capture", otherRoom],
  ["borrowed capture", unboundSession],
  ["no capture", sessionKey],
  ["native owner", sessionKey],
] as const)("owner authority and manager edits: %s (%s)", async (caller, ownerSessionKey) => {
  const { storePath, service, context, makeJob } = createFixture();
  const native = caller === "native owner";
  const toolsAllow = native ? ["read", "dispatch_action"] : ["calendar_search"];
  const owner = {
    agentId: "main",
    sessionKey: ownerSessionKey,
    accountId: caller === "other account" ? "personal" : accountId,
  };
  const runtimeAuthority = {
    version: 1 as const,
    runtimeId: "codex",
    namespace: "codex.apps",
    payload: { apps: [{ id: "calendar" }] },
  };
  const created = await service.add(
    makeJob({
      payload: {
        kind: "agentTurn",
        message: "Check calendar",
        toolsAllow: native ? ["read", "tool_call"] : ["read", "calendar_search"],
      },
      owner,
    }),
    {
      scheduledToolPolicy: {
        ...accountPolicy,
        ownerSessionKey: owner.sessionKey,
        ownerAccountId: owner.accountId,
      },
      ...(native ? {} : { captureRuntimeAuthority: () => runtimeAuthority }),
    },
  );
  const before = (await loadCronStore(storePath)).jobs;
  await withAgentManagement(
    async (identity, _management, capability) => {
      const mint = () => mintCronCreatorAuthorityGrant(capability, undefined, runtimeAuthority);
      vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(
        async <T>(method: string, _options: unknown, params: unknown) => {
          const request = requireRecord(params, "Cron tool request");
          const client = createSyntheticPluginRuntimeClient();
          const agentRuntimeIdentity = { ...identity, ...getGatewayToolCallerIdentity() };
          if (caller === "borrowed capture" && method === "cron.update") {
            agentRuntimeIdentity.cronToolsAllowCapture = "final-executable-surface";
            agentRuntimeIdentity.cronCreatorAuthorityGrant = mint();
          }
          client.internal = { ...client.internal, agentRuntimeIdentity };
          const respond = await callCron(context, method, request, { client });
          const [ok, result, error] = expectDefined(respond.mock.calls[0], "response");
          if (!ok) {
            throw new Error(error?.message);
          }
          return result as T;
        },
      );
      const tool = createCronTool({
        runId: identity.operationalRunInstance.runId,
        agentSessionKey: sessionKey,
        agentAccountId: accountId,
        creatorToolAllowlist: native
          ? toolsAllow
          : caller === "known tool"
            ? ["calendar_search"]
            : ["read"],
        resolveCreatorToolAuthority:
          caller === "no capture" || native
            ? undefined
            : async () => ({
                tools: caller === "owner" || caller === "known tool" ? ["calendar_search"] : [],
                provenance: { version: 1, source: "final-executable-surface" },
                grant: mint(),
                holdsRuntimeAuthority: true,
              }),
      });
      const update = tool.execute("app-update", {
        action: "update",
        jobId: created.id,
        job: { payload: { toolsAllow } },
      });
      if (caller === "no capture") {
        await expect(update).rejects.toThrow(/calendar_search.*[Rr]ecreate/);
      } else if (ownerSessionKey === unboundSession) {
        await expect(update).rejects.toThrow("This automation needs its creator channel");
      } else {
        await expect(update).resolves.toMatchObject({
          details: { id: created.id, reauthorizationRequired: false },
        });
      }
    },
    { origin: { kind: "local" } },
  );
  const stored = (await loadCronStore(storePath)).jobs;
  if (caller === "no capture" || ownerSessionKey === unboundSession) {
    expect(stored).toEqual(before);
  } else if (native) {
    expect(stored[0]).toMatchObject({
      owner,
      payload: { toolsAllow },
      scheduledToolPolicy: accountPolicy,
    });
  } else {
    const owned = caller === "owner" || caller === "known tool";
    expect(stored[0]).toMatchObject({ owner, payload: { toolsAllow: ["calendar_search"] } });
    expect([stored[0]?.runtimeAuthority, stored[0]?.runtimeAuthorityRecoveryRequired]).toEqual(
      owned ? [runtimeAuthority, undefined] : [undefined, true],
    );
  }
});

it.each(["telegram", "discord", "slack"] as const)(
  "records a %s owner's origin when creating a job within the visible tool cap",
  async (channel) => {
    // Use the fixture's channel registry without scanning unrelated bundled
    // providers during tool construction inside the trigger deadline.
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    await persistAuthProfileBatch({
      stateDir: expectDefined(stateDir, "test state"),
      profiles: [
        {
          profileId: "openai:automation-test",
          credential: { type: "api_key", provider: "openai", key: "synthetic-automation-test-key" },
        },
      ],
    });
    const parentSessionKey = "agent:main:main:thread:creator-origin";
    replaceSessionEntrySync(
      { sessionKey: parentSessionKey },
      { sessionId, updatedAt: 1, lifecycleRevision: "creator-origin" },
    );
    const { storePath, context } = createFixture();
    context.getRuntimeConfig = getRuntimeConfig;
    const host = createHostIngressFixture(channel, cfg);
    const message = ingressMessage(channel, parentSessionKey, "owner-1", { accountId });
    const channelIngress = await host.ingress.resolveStable(
      ingressInput(message, { identity: { authentication: "verified" } }),
    );
    const ingressContext = host.buildContext({ ...message, channelIngress });
    const channelRequester = expectDefined(
      resolveReplyCronChannelRequester(ingressContext, {
        channel,
        senderId: "owner-1",
        accountId,
      }),
      "host-bound requester",
    );
    await withAgentManagement(
      async (identity) => {
        routeCronCallsToGateway(context, identity);
        const tool = createCronTool({
          runId: identity.operationalRunInstance.runId,
          agentSessionKey: parentSessionKey,
          agentAccountId: accountId,
          creatorToolAllowlist: ["read"],
        });
        await tool.execute("create", {
          action: "add",
          job: {
            name: "Creator origin",
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionKey: parentSessionKey,
            sessionTarget: `session:${parentSessionKey}`,
            payload: { kind: "agentTurn", message: "Read checkpoint", toolsAllow: ["read"] },
          },
        });
      },
      {
        origin: { kind: "external", channel },
        channel,
        sessionKey: parentSessionKey,
        channelRequester,
      },
    );
    host.retire();
    const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "created job");
    expect(stored).toMatchObject({
      owner: { agentId: "main", sessionKey: parentSessionKey, accountId },
      scheduledToolPolicy: cronAccountPolicy(parentSessionKey, accountId),
      payload: { toolsAllow: ["read"] },
      toolsAllowProvenance: {
        version: 1,
        source: "authenticated-requester",
        callerOrigin: { kind: "external", channel },
        channelRequester: { version: 1, channel, accountId, senderId: "owner-1" },
      },
    });
    const requester = resolveScheduledRequester(stored);
    expect(requester).toEqual({ kind: "channel", requester: channelRequester });
    const captureRepair = async (job = stored) => {
      const target = await captureCronJobTurnTarget({
        job,
        agentId: "main",
        sessionKey: parentSessionKey,
        context,
        purpose: "notice",
      });
      const prepared = await prepareSessionEventTargetForHost(target);
      const event = buildSessionEventContext({
        cfg: getRuntimeConfig(),
        agentId: "main",
        sessionKey: parentSessionKey,
        text: "Repair the scheduled automation.",
        options: { source: "cron_failure_repair" },
        occurrenceId: "channel-owner-repair",
        target,
        assertCurrent: prepared.assertCurrent,
      });
      return { owner: getCommandOwnerAuthority(event), release: prepared.release };
    };
    const repair = await captureRepair();
    try {
      expect(repair.owner?.isCurrent()).toBe(true);
      const revoked = { ...cfg, commands: { ownerAllowFrom: [`${channel}:other-owner`] } };
      setRuntimeConfigSnapshot(revoked);
      expect(repair.owner?.isCurrent()).toBe(true);
      const denied = await captureRepair();
      try {
        expect(denied.owner).toBeUndefined();
      } finally {
        denied.release();
      }
    } finally {
      repair.release();
      setRuntimeConfigSnapshot(cfg);
    }

    const config: OpenClawConfig = {
      ...cfg,
      agents: { ...cfg.agents, defaults: { workspace: stateDir, skipBootstrap: true } },
      channels: { [channel]: { accounts: { [accountId]: { botToken: "synthetic-token" } } } },
    };
    const registry = createTestRegistry([
      {
        pluginId: channel,
        source: "test",
        plugin: createChannelTestPluginBase({
          id: channel,
          config: {
            listAccountIds: (current) => Object.keys(current.channels?.[channel]?.accounts ?? {}),
            resolveAccount: (current, id) =>
              current.channels?.[channel]?.accounts?.[id ?? "default"] ?? {},
          },
        }),
      },
    ]);
    const previousRegistry = plugins.captureActivePluginRegistrySnapshot();
    try {
      plugins.setActivePluginRegistry(registry);
      setRuntimeConfigSnapshot(config);
      const runtime = createCronScriptRuntime({ config, loadPluginRegistry: () => registry });
      const occurrence = await admitScheduledOccurrence({
        cfg: config,
        job: stored,
        agentId: "main",
        trigger: "cron",
      });
      const evaluate = () =>
        runtime.evaluateTrigger({
          occurrence,
          job: stored,
          script: "return { fire: false };",
          state: null,
          abortSignal: new AbortController().signal,
          deliveryAttemptFence: { beforeAttempt: async () => {}, assertCurrent: () => {} },
        });
      try {
        const result = await evaluate();
        expect(result, JSON.stringify(result)).toMatchObject({ kind: "evaluated", fire: false });
        expect(stored.payload.toolsAllow).toEqual(["read"]);
        expect(stored.scheduledToolPolicy).toEqual(cronAccountPolicy(parentSessionKey, accountId));
        setRuntimeConfigSnapshot({ ...config, channels: { [channel]: { accounts: {} } } }, config);
        const missing = await evaluate();
        expect(missing, JSON.stringify(missing)).toMatchObject({
          kind: "error",
          error: expect.stringContaining(`Scheduled account "${accountId}" is unavailable`),
        });
      } finally {
        occurrence.release();
      }
    } finally {
      plugins.restoreActivePluginRegistrySnapshot(previousRegistry);
      setRuntimeConfigSnapshot(cfg);
    }
  },
);

it.each([
  "unchanged",
  "visible alias",
  "revision conflict",
  "empty",
  "no resolver",
  "isolated",
  "default",
] as const)(
  "reauthorizes a Telegram owner's tools without an unrelated MCP sign-in (%s)",
  async (scenario) => {
    const isolated = scenario === "isolated";
    const noResolver = scenario === "no resolver" || scenario === "default";
    const conflict = scenario === "revision conflict" || scenario === "empty";
    const parentSessionKey = "agent:main:main:thread:policy-recovery";
    replaceSessionEntrySync(
      { sessionKey: parentSessionKey },
      { sessionId, updatedAt: 1, lifecycleRevision: "policy-recovery" },
    );
    const { storePath, service, context, makeJob } = createFixture();
    const owner = { agentId: "main", sessionKey: parentSessionKey, accountId };
    const policy = cronAccountPolicy(parentSessionKey, accountId);
    const toolsAllow = ["read", "exec", "message"];
    const visible = [
      "write",
      "read",
      {
        name: "exec",
        aliasName: "gateway_exec",
        execOrigin: "openclaw" as const,
        execTarget: { host: "gateway" as const, ask: "always" as const },
      },
      "message",
    ];
    const created = await service.add(
      makeJob({
        owner,
        sessionKey: parentSessionKey,
        sessionTarget: isolated ? "isolated" : `session:${parentSessionKey}`,
        payload: { kind: "agentTurn", message: "Read the saved checkpoint", toolsAllow },
      }),
      { scheduledToolPolicy: policy },
    );
    expect((await loadCronStore(storePath)).jobs[0]?.toolsAllowProvenance).toBeUndefined();

    if (isolated) {
      setRuntimeConfigSnapshot({ ...cfg, cron: { defaultTools: ["notes__search"] } });
      await expect(
        service.update(created.id, { payload: { kind: "agentTurn", toolsAllow } }),
      ).rejects.toThrow(/creator.s conversation/i);
    }

    await withAgentManagement(
      async (identity, _management, capability) => {
        const update = service.updateWithPrecondition.bind(service);
        const writes = vi.spyOn(service, "updateWithPrecondition");
        if (conflict) {
          writes.mockImplementationOnce(async (...args) => {
            await service.update(created.id, { name: "Renamed during renewal" });
            return await update(...args);
          });
        }
        const calls = routeCronCallsToGateway(context, identity);
        const runId = identity.operationalRunInstance.runId;
        const resolveCreatorToolAuthority = noResolver
          ? undefined
          : runWithCronCreatorAuthorityCapabilityResolver({
              capability,
              runId,
              resolve: async (options) => {
                if (options?.toolScope !== "visible") {
                  throw new Error("Configured MCP requires sign-in");
                }
                return {
                  tools: visible,
                  provenance: { version: 1, source: "final-executable-surface" },
                };
              },
              run: () => bindActiveCronCreatorAuthorityResolver(runId),
            });
        const tool = createCronTool({
          runId,
          agentSessionKey: parentSessionKey,
          agentAccountId: accountId,
          creatorToolAllowlist: visible,
          creatorToolAllowlistCaptureRef: {},
          resolveCreatorToolAuthority,
        });
        if (resolveCreatorToolAuthority) {
          await expect(
            tool.execute("needs-mcp", {
              action: "update",
              jobId: created.id,
              job: { payload: { toolsAllow: ["calendar__search"] } },
            }),
          ).rejects.toThrow("Configured MCP requires sign-in");
          expect((await loadCronStore(storePath)).jobs[0]?.toolsAllowProvenance).toBeUndefined();
        }
        calls.mockClear();
        await expect(
          tool.execute("reauthorize", {
            action: "update",
            jobId: created.id,
            ...(scenario === "default" ? {} : { toolsAllowMode: "exact" }),
            job: {
              payload:
                scenario === "visible alias"
                  ? { kind: "agentTurn", toolsAllow: ["gateway_exec", "message"] }
                  : scenario === "empty"
                    ? { kind: "agentTurn", message: "Read the checkpoint", toolsAllow: [] }
                    : { toolsAllow },
            },
          }),
        ).resolves.toMatchObject({ details: { id: created.id, reauthorizationRequired: false } });
        const attempts = conflict ? 2 : 1;
        expectUpdateRevisions(calls, attempts);
        expect(writes).toHaveBeenCalledTimes(attempts);
        expect(calls.mock.calls.filter(([method]) => method === "cron.get")).toHaveLength(attempts);
      },
      {
        origin: { kind: "external", channel: "telegram" },
        channel: "telegram",
        sessionKey: parentSessionKey,
      },
    );

    const stored = (await loadCronStore(storePath)).jobs[0];
    if (conflict) {
      expect(stored?.name).toBe("Renamed during renewal");
    }
    if (scenario === "empty") {
      expect(stored).toMatchObject({
        owner,
        schedule: created.schedule,
        payload: { kind: "agentTurn", message: "Read the checkpoint", toolsAllow: [] },
      });
      return;
    }
    expect(stored).toMatchObject({
      id: created.id,
      enabled: true,
      owner,
      schedule: created.schedule,
      sessionTarget: created.sessionTarget,
      scheduledToolPolicy: policy,
      payload: {
        message: "Read the saved checkpoint",
        toolsAllow:
          scenario === "visible alias" ? ["exec", "message"] : ["read", "exec", "message"],
      },
      toolsAllowProvenance: {
        version: 1,
        source: noResolver ? "authenticated-requester" : "final-executable-surface",
        callerOrigin: { kind: "external", channel: "telegram" },
      },
    });
    if (!noResolver) {
      expect(stored?.toolsAllowExecTarget).toEqual({ version: 1, host: "gateway", ask: "always" });
    }
  },
);
it.each([
  { caller: "agent management", definition: "known account", expected: accountPolicy },
  { caller: "operator", definition: "known account", expected: accountPolicy },
  { caller: "agent management", definition: "erased policy", expected: undefined },
  { caller: "operator", definition: "erased policy", expected: { version: 1, mode: "trusted" } },
] as const)(
  "applies the authorized policy when $caller restores $definition",
  async ({ caller, definition, expected }) => {
    const { storePath, service, context, makeJob } = createFixture();
    const owner = { agentId: "main", sessionKey, accountId };
    const created = await service.add(makeJob({ sessionKey, owner }), {
      scheduledToolPolicy: accountPolicy,
    });
    const readJob = async () =>
      expectDefined(
        (await loadCronStore(storePath)).jobs.find((job) => job.id === created.id),
        "stored job",
      );
    const update = async (client: GatewayClient, patch: CronJobPatch) => {
      const respond = await callCron(context, "cron.update", { id: created.id, patch }, { client });
      expect(respond.mock.calls).toEqual([
        [true, expect.objectContaining({ id: created.id }), undefined],
      ]);
    };
    const exercise = async (callUpdate: (patch: CronJobPatch) => Promise<void>) => {
      await callUpdate({
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Check status" },
      });
      const store = await loadCronStore(storePath);
      const dormant = expectDefined(
        store.jobs.find((job) => job.id === created.id),
        "dormant job",
      );
      expect(dormant).toMatchObject({
        sessionTarget: "main",
        payload: { kind: "systemEvent", toolsAllow: ["message"] },
        scheduledToolPolicy: accountPolicy,
      });
      if (definition === "erased policy") {
        delete dormant.scheduledToolPolicy;
        await saveCronStore(storePath, store);
        expect((await readJob()).scheduledToolPolicy).toBeUndefined();
      }
      await callUpdate({
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: "Check status" },
      });
      const restored = await readJob();
      expect(restored).toMatchObject({
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", toolsAllow: ["message"] },
        owner,
      });
      expect(restored.scheduledToolPolicy).toEqual(expected);
    };
    if (caller === "agent management") {
      await withAgentManagement((identity, management) =>
        exercise((patch) => {
          const client = createSyntheticPluginRuntimeClient();
          client.internal = {
            ...client.internal,
            agentRuntimeIdentity: {
              ...identity,
              cronManagementGrant: management.mint("cron.update"),
            },
          };
          return update(client, patch);
        }),
      );
    } else {
      await exercise((patch) =>
        update(createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] }), patch),
      );
    }
  },
);
