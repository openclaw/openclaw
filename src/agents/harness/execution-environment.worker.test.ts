import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { captureSessionActorStorageOwner } from "../../config/sessions/session-actor-storage-binding.js";
import { buildSessionCreationStamp } from "../../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../../config/types.js";
import { saveExecApprovals } from "../../infra/exec-approvals-store.test-support.js";
import { expectNoMainThreadSql as withoutMainThreadSql } from "../../test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  assertAgentHarnessExecutionEnvironment,
  resolveAgentHarnessSessionExecutionRestriction,
} from "./execution-environment.js";
import type { AgentHarness } from "./types.js";

const harness: AgentHarness = {
  id: "fixture",
  label: "Fixture",
  executionEnvironment: "host-only",
  supports: () => ({ supported: true }),
  runAttempt: async () => {
    throw new Error("unused");
  },
};
const sandbox = { mode: "all" as const };
const check = (params: Parameters<typeof assertAgentHarnessExecutionEnvironment>[1]) =>
  expect(assertAgentHarnessExecutionEnvironment(harness, params).then((r) => r.consented));

async function createSession(
  sessionId: string,
  config: OpenClawConfig,
  entry: Parameters<typeof upsertSessionEntryCore>[1] = {},
) {
  const scope = { agentId: "main", sessionKey: `agent:main:${sessionId}` };
  const update = (value: Parameters<typeof upsertSessionEntryCore>[1]) =>
    upsertSessionEntryCore(scope, value);
  const stored = await update({
    sessionId,
    updatedAt: 1,
    sandboxMode: "off",
    permissionMode: "full",
    ...entry,
  });
  return {
    entry: stored,
    update,
    params: { ...scope, sessionId, permissionMode: "full" as const, config },
  };
}

it("reads native consent in the worker and observes a committed revocation", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const { params, update } = await createSession(
      "native-consent",
      { agents: { defaults: { sandbox } } },
      {
        agentRuntimeOverride: harness.id,
        nativeRuntimeConsent: harness.id,
      },
    );
    await withoutMainThreadSql(() => check(params).resolves.toBe(true));
    await update({ sandboxMode: undefined, nativeRuntimeConsent: undefined });
    await withoutMainThreadSql(() => check(params).rejects.toThrow("outside the sandbox"));
  });
});

it("evaluates agent-scoped remembered consent each turn without copying it into the session", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = {
      agents: {
        defaults: { sandbox },
        entries: { main: { nativeRuntimeConsent: ["fixture"] } },
      },
    };
    setRuntimeConfigSnapshot(config);
    const session = await createSession("remembered-native", config);
    const params = { ...session.params, senderIsOwner: true };
    const { update } = session;
    await check(params).resolves.toBe(true);
    for (const overrides of [{ toolsAllow: ["read"] }, { disableTools: true }]) {
      await check({ ...params, ...overrides }).resolves.not.toBe(true);
    }
    await check({ ...params, permissionMode: "guarded" }).rejects.toThrow("requires Full access");
    await update({ sandboxMode: undefined });
    await check(params).rejects.toThrow("outside the sandbox");
    await update({ sandboxMode: "off" });
    config.agents.entries.main.nativeRuntimeConsent = [];
    await check(params).resolves.toBe(false);
  });
});

type ExecBoundary = {
  name: string;
  entry?: Parameters<typeof createSession>[2];
  tools?: OpenClawConfig["tools"];
  agentTools?: NonNullable<NonNullable<OpenClawConfig["agents"]>["entries"]>[string]["tools"];
  hostApproval?: boolean;
  expected: boolean | "sandbox" | "remote";
};

it.each<ExecBoundary>([
  { name: "read-only session", entry: { permissionMode: "read-only" }, expected: false },
  { name: "guarded session", entry: { permissionMode: "guarded" }, expected: false },
  { name: "stored sandbox placement", entry: { execHost: "sandbox" }, expected: "sandbox" },
  {
    name: "stored node placement",
    entry: { execHost: "node", execNode: "test-node" },
    expected: "remote",
  },
  { name: "global inline approval", tools: { exec: { strictInlineEval: true } }, expected: false },
  {
    name: "agent inline approval",
    agentTools: { exec: { strictInlineEval: true } },
    expected: false,
  },
  {
    name: "agent inline override",
    tools: { exec: { strictInlineEval: true } },
    agentTools: { exec: { strictInlineEval: false } },
    expected: true,
  },
  {
    name: "model overrides provider in one map",
    tools: {
      byProvider: {
        fixture: { exec: { mode: "deny" } },
        "fixture/selected": { exec: { mode: "full" } },
      },
    },
    expected: true,
  },
  {
    name: "agent provider still caps global model",
    tools: { byProvider: { "fixture/selected": { exec: { mode: "full" } } } },
    agentTools: { byProvider: { fixture: { exec: { mode: "deny" } } } },
    expected: false,
  },
  { name: "node binding without node placement", entry: { execNode: "test-node" }, expected: true },
  {
    name: "model entry without exec replaces provider in one map",
    tools: { byProvider: { fixture: { exec: { mode: "deny" } }, "fixture/selected": {} } },
    expected: true,
  },
  { name: "global exec denial", tools: { exec: { security: "deny" } }, expected: false },
  { name: "host approvals", hostApproval: true, expected: false },
  {
    name: "stored Full is not remembered permission to bypass host approvals",
    entry: { permissionMode: "full" },
    hostApproval: true,
    expected: false,
  },
])(
  "checks remembered exec against $name",
  async ({ entry: stored, tools, agentTools, hostApproval, expected }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config: OpenClawConfig = {
        agents: {
          entries: { main: { nativeRuntimeConsent: [harness.id], tools: agentTools } },
        },
        tools,
      };
      setRuntimeConfigSnapshot(config);
      const { params } = await createSession("exec-boundary", config, {
        permissionMode: undefined,
        sandboxMode: undefined,
        ...stored,
      });
      if (hostApproval) {
        saveExecApprovals({ version: 1, agents: { main: { ask: "always" } } });
      }
      const run = check({
        ...params,
        permissionMode: undefined,
        senderIsOwner: true,
        provider: "fixture",
        modelId: "selected",
      });
      if (typeof expected === "boolean") {
        await run.resolves.toBe(expected);
      } else {
        await run.rejects.toThrow(expected === "remote" ? /remote execution/ : /sandbox/);
      }
    });
  },
);

it("keeps model-selected worker consent within the active owner's native policy", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const model = { provider: "fixture", modelId: "selected" };
    const ref = model.provider + "/" + model.modelId;
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: { primary: ref },
          models: { [ref]: { agentRuntime: { id: harness.id } } },
        },
        entries: { main: { nativeRuntimeConsent: [harness.id] } },
      },
    };
    setRuntimeConfigSnapshot(config);
    const { params, update, entry } = await createSession("remembered-owner", config, {
      permissionMode: undefined,
      sandboxMode: undefined,
    });
    const owner = { ...params, ...model, permissionMode: undefined, senderIsOwner: true };
    expect(entry?.sessionId).toBe(owner.sessionId);
    expect(entry?.agentRuntimeOverride).toBeUndefined();
    expect(
      captureSessionActorStorageOwner(owner, { assertCurrent() {}, authorize() {} }),
    ).toBeUndefined();
    expect(
      resolveAgentHarnessSessionExecutionRestriction({
        ...owner,
        cfg: config,
        harness,
        entry: entry!,
        callerCanConsent: true,
        preparedSessionCapabilityEntry: { sessionKey: owner.sessionKey, entry: entry! },
      }),
    ).toBeUndefined();
    await withoutMainThreadSql(() => check(owner).resolves.toBe(true));
    await check({
      ...owner,
      config: { ...config, tools: { fs: { workspaceOnly: true } } },
    }).rejects.toThrow("workspace-only");
    await check({ ...owner, senderIsOwner: false }).resolves.toBe(false);
    await check({ ...owner, senderIsOwner: undefined }).resolves.toBe(false);
    for (const entryList of [[], ["other"]]) {
      await check({
        ...owner,
        config: {
          agents: { ...config.agents, entries: { main: { nativeRuntimeConsent: entryList } } },
        },
      }).resolves.toBe(false);
    }
    await update({ permissionMode: "workspace" });
    await check(owner).resolves.toBe(false);
    await update({
      permissionMode: "full",
      sandboxMode: "off",
      agentRuntimeOverride: harness.id,
      nativeRuntimeConsent: harness.id,
    });
    await check({ ...owner, senderIsOwner: false }).resolves.toBe(true);
    await update({
      permissionMode: undefined,
      sandboxMode: undefined,
      nativeRuntimeConsent: undefined,
    });
    await check({ ...owner, toolsAllow: ["read"] }).resolves.toBe(false);
    for (const tools of [{ deny: ["exec"] }, { allow: ["read"] }, { profile: "coding" as const }]) {
      await check({ ...owner, config: { ...config, tools } }).resolves.toBe(false);
    }
    await check({
      ...owner,
      config: { agents: { ...config.agents, defaults: { ...config.agents?.defaults, sandbox } } },
    }).rejects.toThrow("outside the sandbox");
    const hidden = { ...owner, sessionKey: "agent:main:subagent:remembered-owner" };
    await upsertSessionEntryCore(hidden, {
      sessionId: hidden.sessionId,
      updatedAt: 1,
      createdVia: "spawn",
      spawnedBy: owner.sessionKey,
      spawnDepth: 1,
    });
    await check(hidden).resolves.toBe(false);
    const scoped = { ...owner, conversationToolPolicy: { deny: ["exec"] } };
    await check(scoped).resolves.toBe(false);
    const required = {
      ...owner,
      sessionKey: "agent:main:subagent:required",
      sessionId: "required",
    };
    const stored = await upsertSessionEntryCore(required, {
      sessionId: required.sessionId,
      updatedAt: 1,
      ...buildSessionCreationStamp({
        via: "spawn",
        actor: { type: "agent", id: "main" },
        sandbox: "required",
      }),
    });
    expect(stored?.sandbox).toBe("required");
    await check(required).rejects.toThrow("requires a sandbox");
    await check({ ...owner, execOverrides: { mode: "allowlist" } }).resolves.toBe(false);
    const capped: OpenClawConfig = {
      ...config,
      tools: { byProvider: { [ref]: { exec: { mode: "allowlist" } } } },
    };
    await check({ ...owner, config: capped }).resolves.toBe(false);
    await check({ ...owner, config: capped, modelId: "uncapped" }).resolves.toBe(true);
    saveExecApprovals({ version: 1, agents: { main: { ask: "always" } } });
    await withoutMainThreadSql(() => check(owner).resolves.toBe(false));
  });
});

it("does not treat a schedule as a live owner grant", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config = { agents: { entries: { main: { nativeRuntimeConsent: ["fixture"] } } } };
    setRuntimeConfigSnapshot(config);
    const { params } = await createSession("scheduled-native", config, {
      sandboxMode: undefined,
      permissionMode: undefined,
    });
    const scheduled = {
      ...params,
      permissionMode: undefined,
      toolsAllow: ["*"],
      scheduledToolPolicy: { version: 1 as const, mode: "trusted" as const },
    };
    await check(scheduled).resolves.toBe(false);
    await check({ ...scheduled, senderIsOwner: true }).resolves.toBe(false);
    await check({
      ...scheduled,
      senderIsOwner: true,
      scheduledToolPolicy: {
        ...scheduled.scheduledToolPolicy,
        execTarget: { host: "gateway", ask: "always" },
      },
    }).resolves.toBe(false);
    for (const overrides of [
      { senderIsOwner: false },
      { toolsAllow: ["exec"] },
      { toolsAllow: [] },
      {
        scheduledToolPolicy: {
          ...scheduled.scheduledToolPolicy,
          execTarget: { host: "gateway" as const, ask: "always" as const },
        },
      },
    ]) {
      await check({ ...scheduled, ...overrides }).resolves.toBe(false);
    }
    await check({ ...params, permissionMode: undefined }).resolves.toBe(false);
  });
});

it("offers native consent only to a live owner turn that consent would admit", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const nativeRuntimeConsent: string[] = [];
    const config = { agents: { entries: { main: { nativeRuntimeConsent } } } };
    setRuntimeConfigSnapshot(config);
    const { params, update } = await createSession("offer-native", config, {
      sandboxMode: undefined,
      permissionMode: undefined,
    });
    const owner = { ...params, provider: "fixture", modelId: "selected", senderIsOwner: true };
    type Overrides = Partial<Parameters<typeof assertAgentHarnessExecutionEnvironment>[1]>;
    const offer = (overrides: Overrides = {}) =>
      assertAgentHarnessExecutionEnvironment(harness, { ...owner, ...overrides });
    await expect(offer()).resolves.toEqual({ consented: false, canOfferConsent: true });
    for (const overrides of [
      { senderIsOwner: false },
      { disableTools: true },
      { toolsAllow: ["read"] },
      { sessionId: "another-session" },
      { config: { tools: { byProvider: { "fixture/selected": { exec: { mode: "deny" } } } } } },
      { config: { tools: { deny: ["web_search"] } } },
      { scheduledToolPolicy: { version: 1, mode: "trusted" } },
    ] satisfies Overrides[]) {
      await expect(offer(overrides)).resolves.toEqual({
        consented: false,
        canOfferConsent: false,
      });
    }
    await update({ permissionMode: "full", sandboxMode: "off" });
    const handoff = (sessionId: string) =>
      assertAgentHarnessExecutionEnvironment(harness, { ...owner, sessionId }, undefined, true);
    await expect(handoff(owner.sessionId)).resolves.toEqual({
      consented: true,
      canOfferConsent: false,
    });
    await expect(handoff("another-session")).resolves.toEqual({
      consented: false,
      canOfferConsent: false,
    });
    nativeRuntimeConsent.push(harness.id);
    await expect(offer()).resolves.toEqual({ consented: true, canOfferConsent: false });
  });
});
