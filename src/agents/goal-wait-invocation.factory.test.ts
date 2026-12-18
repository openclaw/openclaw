// goal_wait eligibility through the real tool factories: the embedded attempt
// preparation and the native harness (Codex) host tool surface. Every top-level
// turn on the session that owns the goal can wait, whatever started it; spawned
// runs, isolated cron runs and runs without trustworthy facts cannot.
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { disposeGoalWaitTimers, peekGoalWaitTimer } from "../auto-reply/reply/goal-wait.js";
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

async function seedGoalSession(sessionKey: string, experimental: Record<string, unknown> = {}) {
  const template = path.join(tempDirs.make(), "{agentId}", "sessions.json");
  const storePath = resolveSessionStorePathCore(template, { agentId: "main" });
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
  } as SessionEntry);
  const config = {
    session: { store: template },
    agents: {
      entries: { main: {} },
      defaults: { experimental: { goalWait: true, ...experimental } },
    },
    tools: { profile: "coding" },
  } as OpenClawConfig;
  return { config, readWait: () => loadSessionEntry({ storePath, sessionKey })?.goal?.wait };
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

const allowed: Array<[string, Omit<RunFacts, "sessionKey">]> = [
  ["a user turn", { trigger: "user" }],
  // Goal continuations are queued follow-ups and run with the user trigger.
  ["a goal continuation", { trigger: "user" }],
  ["a session event wake", { trigger: "event" }],
  ["a scheduled-origin successor", { trigger: "event", admissionSource: "requester-schedule" }],
  ["a heartbeat automation", { trigger: "cron", admissionSource: "operator-schedule" }],
  ["an in-session automation", { trigger: "cron", admissionSource: "requester-schedule" }],
];

const refused: Array<[string, RunFacts & { sessionKey: string }]> = [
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
    "an isolated cron run",
    {
      sessionKey: "agent:main:cron:job-1:run:r1",
      trigger: "cron",
      admissionSource: "operator-schedule",
    },
  ],
  ["a scheduler run without its admission", { sessionKey: "agent:main:main", trigger: "cron" }],
  ["a compaction overflow run", { sessionKey: "agent:main:main", trigger: "overflow" }],
  ["a manual internal run", { sessionKey: "agent:main:main", trigger: "manual" }],
  ["a run without a trigger", { sessionKey: "agent:main:main" }],
];

describe.each([
  ["embedded attempt", embeddedTools],
  ["native harness host", harnessTools],
] as const)("goal_wait eligibility through the %s tool factory", (_label, buildTools) => {
  it.each(allowed)("lets %s on the goal-owning session wait", async (name, facts) => {
    const sessionKey = "agent:main:main";
    const { config, readWait } = await seedGoalSession(sessionKey);
    const tools = await buildTools({ sessionKey, ...facts }, config, `run-${name}`);

    expect(await callGoalWait(tools, name)).toMatchObject({ status: "waiting" });
    expect(readWait()?.reason).toBe(`waiting (${name})`);
    expect(peekGoalWaitTimer(sessionKey)).toBe(readWait()?.untilMs);
  });

  it.each(refused)("refuses %s and stores nothing", async (name, facts) => {
    const { config, readWait } = await seedGoalSession(facts.sessionKey);
    const tools = await buildTools(facts, config, `run-${name}`);

    expect(await callGoalWait(tools, name)).toMatchObject({
      status: "error",
      code: "goal-wait-unwakeable-run",
    });
    expect(readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(facts.sessionKey)).toBeUndefined();
  });
});

function forgeBinding(sessionKey: string, config: OpenClawConfig) {
  return resolveGoalWaitBinding({ trigger: "user", sessionKey, config });
}

it("ignores a plugin-supplied session binding on the native harness host", async () => {
  const sessionKey = "agent:main:main";
  const { config, readWait } = await seedGoalSession(sessionKey);
  const tools = await harnessTools(
    { sessionKey, trigger: "user", spawnedBy: "agent:main:x" },
    config,
    "run-plugin-claim",
    { goalWaitBinding: forgeBinding(sessionKey, config) },
  );

  expect(await callGoalWait(tools, "plugin-claim")).toMatchObject({
    code: "goal-wait-unwakeable-run",
  });
  expect(readWait()).toBeUndefined();
});

it("refuses a native plugin that targets another session than the admitted one", async () => {
  const sessionKey = "agent:main:main";
  const { config, readWait } = await seedGoalSession(sessionKey);
  const tools = await harnessTools(
    { sessionKey: "agent:main:other", trigger: "user" },
    config,
    "run-native-cross",
    { sessionKey },
  );

  expect(await callGoalWait(tools, "native-cross")).toMatchObject({
    code: "goal-wait-unwakeable-run",
  });
  expect(readWait()).toBeUndefined();
  expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
});

it("refuses a native plugin that supplies the session a sessionless run lacks", async () => {
  const sessionKey = "agent:main:main";
  const { config, readWait } = await seedGoalSession(sessionKey);
  const tools = await harnessTools({ trigger: "user" }, config, "run-native-missing", {
    sessionKey,
  });

  expect(await callGoalWait(tools, "native-missing")).toMatchObject({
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
      code: "goal-wait-unwakeable-run",
    });
    expect(readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });
});

describe("goal_wait eligibility through the CLI loopback grant", () => {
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
  });

  it("refuses a sessionless run instead of waiting on the main fallback", async () => {
    const sessionKey = "agent:main:main";
    const { config, readWait } = await seedGoalSession(sessionKey);
    const loopback = await loopbackTools({ trigger: "user" }, config, "run-cli-no-key");

    expect(loopback.sessionKey).toBe(sessionKey);
    expect(await callGoalWait(loopback.tools, "cli-no-key")).toMatchObject({
      code: "goal-wait-unwakeable-run",
    });
    expect(readWait()).toBeUndefined();
    expect(peekGoalWaitTimer(sessionKey)).toBeUndefined();
  });
});
