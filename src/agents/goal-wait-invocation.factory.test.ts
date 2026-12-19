// goal_wait binding through the real tool factories: the embedded attempt
// preparation, the native harness (Codex) host tool surface and the CLI loopback
// grant. Every admitted run may wait on the goal-owning session the host binds,
// whatever its origin: user turns, session events, automations, isolated cron
// runs, memory/manual/overflow runs, missing triggers and spawned runs (hidden,
// nested or visible). Unbound invocations still refuse before any state change.
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import {
  disposeGoalWaitTimers,
  peekGoalWaitTimer,
  reconcileGoalWait,
} from "../auto-reply/reply/goal-wait.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayScopedTools } from "../gateway/tool-resolution.js";
import { resetAgentRunRegistryForTest } from "../infra/agent-run-registry.js";
import {
  createOpenClawCodingTools,
  createOpenClawCodingToolsAsync,
} from "../plugin-sdk/agent-harness.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  type AdmittedRunContext,
} from "./admitted-run-context.js";
import { buildCliMcpGrantContext } from "./cli-runner/mcp-grant-context.js";
import type { RunCliAgentParams } from "./cli-runner/types.js";
import { createAttemptSetupFixture } from "./embedded-agent-runner/run/attempt-setup.test-support.js";
import { prepareEmbeddedAttemptToolBase } from "./embedded-agent-runner/run/attempt-tool-prepare.js";
import type { EmbeddedRunAttemptInternalParams } from "./embedded-agent-runner/run/internal-params.js";
import { resolveGoalWaitBinding, type GoalWaitBinding } from "./goal-wait-invocation.js";
import { createAdmittedHostCapabilityTestFixture } from "./harness/host-capability.test-support.js";
import type { EmbeddedRunTrigger } from "./run-trigger.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import type { AnyAgentTool } from "./tools/common.js";

const tempDirs = useSessionStoreTempDirs((cleanup) => afterAll(cleanup), "openclaw-goal-wait-");
afterAll(() => disposeGoalWaitTimers());

type RunFacts = {
  sessionKey?: string;
  trigger?: EmbeddedRunTrigger;
  spawnedBy?: string;
  admissionSource?: AdmittedRunContext["admissionSource"];
};

function makeTemplate() {
  return path.join(tempDirs.make(), "{agentId}", "sessions.json");
}

function makeConfig(template: string, experimental: Record<string, unknown> = {}) {
  return {
    session: { store: template },
    agents: {
      entries: { main: {} },
      defaults: { experimental: { goalWait: true, ...experimental } },
    },
    tools: { profile: "coding" },
  } as OpenClawConfig;
}

async function seedGoalSession(
  sessionKey: string,
  experimental: Record<string, unknown> = {},
  options: { template?: string; entry?: Partial<SessionEntry> } = {},
) {
  const template = options.template ?? makeTemplate();
  const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? "main";
  const storePath = resolveSessionStorePathCore(template, { agentId });
  await upsertSessionEntryCore({ storePath, sessionKey }, {
    sessionId: "sess-main",
    createdAt: 1,
    updatedAt: 1,
    totalTokens: 10,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    goal: {
      schemaVersion: 1,
      id: "goal-1",
      objective: "ship",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      tokenStart: 0,
      tokenStartFresh: true,
      tokensUsed: 0,
      continuationTurns: 0,
    },
    ...options.entry,
  } as SessionEntry);
  const config = makeConfig(template, experimental);
  return {
    config,
    template,
    storePath,
    agentId,
    readGoal: (key = sessionKey) => loadSessionEntry({ storePath, sessionKey: key })?.goal,
    readWait: (key = sessionKey) => loadSessionEntry({ storePath, sessionKey: key })?.goal?.wait,
  };
}

async function callGoalWait(tools: readonly AnyAgentTool[], callId: string) {
  const tool = tools.find((candidate) => candidate.name === "goal_wait");
  if (!tool) {
    throw new Error("goal_wait is not on the tool surface");
  }
  const result = await tool.execute(callId, { seconds: 900, reason: `waiting (${callId})` });
  return result.details as { status: string; code?: string };
}

const cleanups: Array<() => void | Promise<void>> = [];
beforeEach(() => disposeGoalWaitTimers());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  clearRuntimeConfigSnapshot();
  resetAgentRunRegistryForTest();
});

async function admit(facts: RunFacts, config: OpenClawConfig, runId: string) {
  setRuntimeConfigSnapshot(config);
  const admission = prepareAgentRunAdmission({
    cfg: config,
    admissionSource: facts.admissionSource,
    facts: {
      runId,
      agentId: "main",
      ingress: { kind: "system", boundary: "test", state: "present" },
    },
    operationalRunInstance: createOperationalRunInstanceRef(runId),
  });
  cleanups.push(() => admission.close());
  return await admission.admit("embedded");
}

async function embeddedTools(facts: RunFacts, config: OpenClawConfig, runId: string) {
  const attempt = {
    config,
    runId,
    sessionId: "sess-main",
    sessionKey: facts.sessionKey,
    trigger: facts.trigger,
    spawnedBy: facts.spawnedBy,
    provider: "openai",
    modelId: "gpt-5.4",
    model: makeProviderModelFixture({
      id: "gpt-5.4",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    }),
    authProfileStore: { version: 1, profiles: {} },
    admittedRunContext: await admit(facts, config, runId),
  } as EmbeddedRunAttemptInternalParams;
  const prepared = await prepareEmbeddedAttemptToolBase({
    attempt,
    agentDir: "/tmp/openclaw-goal-wait-agent",
    setup: createAttemptSetupFixture({ sandboxSessionKey: facts.sessionKey }),
    markCoreToolStage: () => {},
    onYield: async () => {},
    runAbortController: new AbortController(),
    runTrace: { traceId: "1234567890abcdef1234567890abcdef" },
    skillUsagePaths: [],
    skillsSnapshot: undefined,
    codeModeSkills: [],
    toolSearchCatalogExecutor: async () => ({ content: [], details: {} }),
  });
  cleanups.push(() => prepared.toolSurfaceRuntime.cleanup());
  cleanups.push(() => prepared.releaseTools("test-complete"));
  return prepared.toolsRaw;
}

async function harnessTools(
  facts: RunFacts,
  config: OpenClawConfig,
  runId: string,
  pluginOptions: {
    sessionKey?: string;
    config?: OpenClawConfig;
    goalWaitBinding?: GoalWaitBinding;
  } = {},
) {
  const fixture = await createAdmittedHostCapabilityTestFixture(
    {
      runId,
      agentId: "main",
      config,
      sessionKey: facts.sessionKey,
      trigger: facts.trigger,
      spawnedBy: facts.spawnedBy,
    },
    { admissionSource: facts.admissionSource },
  );
  cleanups.push(() => fixture.closeAdmission());
  cleanups.push(() => fixture.closeHost());
  const tools = await fixture.hostCapabilities.createToolSurfaceAsync?.({
    config,
    sessionKey: facts.sessionKey,
    ...pluginOptions,
  });
  return tools ?? [];
}

const allowed: Array<[string, RunFacts]> = [
  ["a user turn", { sessionKey: "agent:main:main", trigger: "user" }],
  // Goal continuations are queued follow-ups and run with the user trigger.
  ["a goal continuation", { sessionKey: "agent:main:main", trigger: "user" }],
  ["a session event wake", { sessionKey: "agent:main:main", trigger: "event" }],
  [
    "a scheduled-origin successor",
    { sessionKey: "agent:main:main", trigger: "event", admissionSource: "requester-schedule" },
  ],
  [
    "a heartbeat automation",
    { sessionKey: "agent:main:main", trigger: "cron", admissionSource: "operator-schedule" },
  ],
  [
    "an in-session automation",
    { sessionKey: "agent:main:main", trigger: "cron", admissionSource: "requester-schedule" },
  ],
  ["a cron run without its admission", { sessionKey: "agent:main:main", trigger: "cron" }],
  ["a manual internal run", { sessionKey: "agent:main:main", trigger: "manual" }],
  ["a compaction overflow run", { sessionKey: "agent:main:main", trigger: "overflow" }],
  ["a run without a trigger", { sessionKey: "agent:main:main" }],
  ["a spawned run", { sessionKey: "agent:main:main", trigger: "user", spawnedBy: "agent:main:x" }],
  [
    "a scheduled spawn",
    {
      sessionKey: "agent:main:main",
      trigger: "cron",
      admissionSource: "operator-schedule",
      spawnedBy: "agent:main:x",
    },
  ],
  [
    "a hidden subagent child",
    {
      sessionKey: "agent:main:subagent:child-1",
      trigger: "user",
      spawnedBy: "agent:main:main",
    },
  ],
  [
    "a nested grandchild",
    {
      sessionKey: "agent:main:subagent:child-1:subagent:grand-1",
      trigger: "user",
      spawnedBy: "agent:main:subagent:child-1",
    },
  ],
  [
    "a visible spawned session",
    {
      sessionKey: "agent:main:dashboard:spawned-task",
      trigger: "user",
      spawnedBy: "agent:main:main",
    },
  ],
  [
    "an isolated cron run",
    {
      sessionKey: "agent:main:cron:job-1:run:r1",
      trigger: "cron",
      admissionSource: "operator-schedule",
    },
  ],
];

describe.each([
  ["embedded attempt", embeddedTools],
  ["native harness host", harnessTools],
] as const)("goal_wait binding through the %s tool factory", (_label, buildTools) => {
  it.each(allowed)(
    "lets %s wait on the goal-owning session it is bound to",
    async (name, facts) => {
      const sessionKey = facts.sessionKey!;
      const { config, readWait } = await seedGoalSession(sessionKey);
      const tools = await buildTools(facts, config, `run-${name}`);

      expect(await callGoalWait(tools, name)).toMatchObject({ status: "waiting" });
      expect(readWait()?.reason).toBe(`waiting (${name})`);
      expect(peekGoalWaitTimer(sessionKey)).toBe(readWait()?.untilMs);
    },
  );

  it("wakes the bound session (not the spawner) through real reconciliation", async () => {
    const template = makeTemplate();
    const parentKey = "agent:main:main";
    const childKey = "agent:main:subagent:child-wake";
    const parent = await seedGoalSession(parentKey, {}, { template });
    const child = await seedGoalSession(childKey, {}, { template });
    const tools = await buildTools(
      { sessionKey: childKey, trigger: "user", spawnedBy: parentKey },
      child.config,
      "run-wake",
    );

    expect(await callGoalWait(tools, "wake")).toMatchObject({ status: "waiting" });
    const stored = child.readWait();
    expect(stored?.reason).toBe("waiting (wake)");
    expect(peekGoalWaitTimer(childKey)).toBe(stored?.untilMs);
    expect(peekGoalWaitTimer(parentKey)).toBeUndefined();
    expect(parent.readGoal()).toMatchObject({ status: "active" });
    expect(parent.readWait()).toBeUndefined();

    const wakeCalls: string[] = [];
    const wake = async (input: { wait: { reason: string } }) => {
      wakeCalls.push(input.wait.reason);
      return true;
    };
    const outcome = await reconcileGoalWait({
      sessionKey: childKey,
      storePath: child.storePath,
      agentId: "main",
      enabled: true,
      now: (stored?.untilMs ?? 0) + 1,
      wake,
    });

    expect(outcome).toBe("woke");
    expect(wakeCalls).toEqual(["waiting (wake)"]);
    expect(child.readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(childKey)).toBeUndefined();
    expect(parent.readGoal()).toMatchObject({ status: "active" });
    expect(parent.readWait()).toBeUndefined();

    const second = await reconcileGoalWait({
      sessionKey: childKey,
      storePath: child.storePath,
      agentId: "main",
      enabled: true,
      now: (stored?.untilMs ?? 0) + 1,
      wake,
    });
    expect(second).toBe("none");
    expect(wakeCalls).toHaveLength(1);
  });

  it("refuses a run whose host supplied no session key and stores nothing", async () => {
    const sessionKey = "agent:main:main";
    const { config, readWait } = await seedGoalSession(sessionKey);
    const tools = await buildTools({ trigger: "user" }, config, "run-no-session");

    expect(await callGoalWait(tools, "no-session")).toMatchObject({
      status: "error",
      code: "goal-wait-unwakeable-run",
    });
    expect(readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });
});

function forgeBinding(sessionKey: string, config: OpenClawConfig) {
  return resolveGoalWaitBinding({ sessionKey, config });
}

it("lets a harness run with the memory trigger wait on its bound session", async () => {
  const sessionKey = "agent:main:main";
  const { config, readWait } = await seedGoalSession(sessionKey);
  const tools = await harnessTools({ sessionKey, trigger: "memory" }, config, "run-memory");

  expect(await callGoalWait(tools, "memory")).toMatchObject({ status: "waiting" });
  expect(readWait()?.reason).toBe("waiting (memory)");
  expect(peekGoalWaitTimer(sessionKey)).toBe(readWait()?.untilMs);
});

it("ignores a plugin-supplied session binding on the native harness host", async () => {
  const template = makeTemplate();
  const ownerKey = "agent:main:owner";
  const otherKey = "agent:main:other";
  const owner = await seedGoalSession(ownerKey, {}, { template });
  const other = await seedGoalSession(otherKey, {}, { template });
  const tools = await harnessTools(
    { sessionKey: ownerKey, trigger: "user", spawnedBy: "agent:main:x" },
    owner.config,
    "run-plugin-claim",
    { goalWaitBinding: forgeBinding(otherKey, owner.config) },
  );

  expect(await callGoalWait(tools, "plugin-claim")).toMatchObject({ status: "waiting" });
  expect(owner.readWait()?.reason).toBe("waiting (plugin-claim)");
  expect(other.readWait()).toBeUndefined();
  expect(other.readGoal()?.waitCount ?? 0).toBe(0);
  expect(peekGoalWaitTimer(ownerKey)).toBe(owner.readWait()?.untilMs);
  expect(peekGoalWaitTimer(otherKey)).toBeUndefined();
});

it("ignores an untrusted session option and waits on the host-bound owner only", async () => {
  const template = makeTemplate();
  const ownerKey = "agent:main:owner";
  const otherKey = "agent:main:other";
  const owner = await seedGoalSession(ownerKey, {}, { template });
  const other = await seedGoalSession(otherKey, {}, { template });
  const tools = await harnessTools(
    { sessionKey: ownerKey, trigger: "user" },
    owner.config,
    "run-native-cross",
    { sessionKey: otherKey },
  );

  expect(await callGoalWait(tools, "native-cross")).toMatchObject({ status: "waiting" });
  expect(owner.readWait()?.reason).toBe("waiting (native-cross)");
  expect(other.readWait()).toBeUndefined();
  expect(other.readGoal()?.waitCount ?? 0).toBe(0);
  expect(peekGoalWaitTimer(ownerKey)).toBe(owner.readWait()?.untilMs);
  expect(peekGoalWaitTimer(otherKey)).toBeUndefined();
});

it("refuses a native plugin that supplies the session a sessionless run lacks", async () => {
  const sessionKey = "agent:main:main";
  const { config, readWait } = await seedGoalSession(sessionKey);
  const tools = await harnessTools({ trigger: "user" }, config, "run-native-missing", {
    sessionKey,
  });

  expect(await callGoalWait(tools, "native-missing")).toMatchObject({
    status: "error",
    code: "goal-wait-unwakeable-run",
  });
  expect(readWait()).toBeUndefined();
  expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
});

it("keeps the native host's store and wait limits when a plugin swaps the config", async () => {
  const sessionKey = "agent:main:main";
  const host = await seedGoalSession(sessionKey, { goalWaitDefaultMs: 60_000 });
  const plugin = await seedGoalSession(sessionKey, { goalWaitDefaultMs: 3_600_000 });
  const tools = await harnessTools(
    { sessionKey, trigger: "user" },
    host.config,
    "run-native-store",
    {
      config: plugin.config,
    },
  );

  expect(await callGoalWait(tools, "native-store")).toMatchObject({ status: "waiting" });
  const wait = host.readWait();
  expect(wait ? wait.untilMs - wait.setAtMs : undefined).toBeLessThanOrEqual(60_000);
  expect(plugin.readWait()).toBeUndefined();
});

it("keeps the goal_wait binding off the public SDK factory options", () => {
  type AsyncOptions = NonNullable<Parameters<typeof createOpenClawCodingToolsAsync>[0]>;
  type SyncOptions = NonNullable<Parameters<typeof createOpenClawCodingTools>[0]>;
  expectTypeOf<AsyncOptions>().not.toHaveProperty("goalWaitBinding");
  expectTypeOf<AsyncOptions>().not.toHaveProperty("goalWaitSessionKey");
  expectTypeOf<SyncOptions>().not.toHaveProperty("goalWaitBinding");
  expectTypeOf<SyncOptions>().not.toHaveProperty("goalWaitSessionKey");
});

describe.each([
  ["createOpenClawCodingToolsAsync", createOpenClawCodingToolsAsync],
  ["createOpenClawCodingTools", createOpenClawCodingTools],
] as const)("the public %s factory", (_label, createTools) => {
  it("refuses goal_wait when a caller forges the host binding", async () => {
    const sessionKey = "agent:main:main";
    const { config, readWait } = await seedGoalSession(sessionKey);
    setRuntimeConfigSnapshot(config);
    const forged = { goalWaitBinding: forgeBinding(sessionKey, config) };
    const tools = await createTools({ config, sessionKey, trigger: "user", ...forged });

    expect(await callGoalWait(tools, "sdk-forged")).toMatchObject({
      status: "error",
      code: "goal-wait-unwakeable-run",
    });
    expect(readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });
});

describe("goal_wait binding through the CLI loopback grant", () => {
  async function loopbackTools(
    run: Partial<RunCliAgentParams>,
    config: OpenClawConfig,
    runId: string,
  ) {
    const context = buildCliMcpGrantContext({
      run: { ...run, workspaceDir: tempDirs.make() } as RunCliAgentParams,
      config,
      requireExplicitMessageTarget: false,
      agentId: "main",
      modelProvider: "openai",
      modelId: "gpt-5.4",
    });
    const { tools } = await resolveGatewayScopedTools({
      ...context,
      nativeCronCreatorToolAllowlist: context.nativeCronCreatorToolAllowlist ?? undefined,
      cfg: config,
      surface: "loopback",
      admittedRunContext: await admit({ trigger: run.trigger }, config, runId),
    });
    return { sessionKey: context.sessionKey, tools };
  }

  it("lets a user turn wait on its own session", async () => {
    const sessionKey = "agent:main:main";
    const { config, readWait } = await seedGoalSession(sessionKey);
    const { tools } = await loopbackTools({ sessionKey, trigger: "user" }, config, "run-cli-own");

    expect(await callGoalWait(tools, "cli-own")).toMatchObject({ status: "waiting" });
    expect(readWait()?.reason).toBe("waiting (cli-own)");
    expect(peekGoalWaitTimer(sessionKey)).toBe(readWait()?.untilMs);
  });

  it("lets a spawned CLI run and a trigger-less CLI run wait on their session", async () => {
    const sessionKey = "agent:main:main";
    const spawnedSeed = await seedGoalSession(sessionKey);
    const spawned = await loopbackTools(
      { sessionKey, trigger: "user", spawnedBy: "agent:main:parent" },
      spawnedSeed.config,
      "run-cli-spawned",
    );
    expect(await callGoalWait(spawned.tools, "cli-spawned")).toMatchObject({ status: "waiting" });
    expect(spawnedSeed.readWait()?.reason).toBe("waiting (cli-spawned)");
    expect(peekGoalWaitTimer(sessionKey)).toBe(spawnedSeed.readWait()?.untilMs);
    disposeGoalWaitTimers();

    const missingSeed = await seedGoalSession(sessionKey);
    const missingTrigger = await loopbackTools(
      { sessionKey },
      missingSeed.config,
      "run-cli-no-trigger",
    );
    expect(await callGoalWait(missingTrigger.tools, "cli-no-trigger")).toMatchObject({
      status: "waiting",
    });
    expect(missingSeed.readWait()?.reason).toBe("waiting (cli-no-trigger)");
    expect(peekGoalWaitTimer(sessionKey)).toBe(missingSeed.readWait()?.untilMs);
  });

  it("refuses a sessionless run instead of waiting on the main fallback", async () => {
    const sessionKey = "agent:main:main";
    const { config, readWait } = await seedGoalSession(sessionKey);
    const loopback = await loopbackTools({ trigger: "user" }, config, "run-cli-no-key");

    expect(loopback.sessionKey).toBe(sessionKey);
    expect(await callGoalWait(loopback.tools, "cli-no-key")).toMatchObject({
      status: "error",
      code: "goal-wait-unwakeable-run",
    });
    expect(readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });
});
