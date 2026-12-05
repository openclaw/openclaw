import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, test, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { removeAuthProfilesAcrossOwnerStores } from "../../agents/auth-profiles/profiles.js";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import { registerAgentHarness } from "../../agents/harness/registry.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.entry.js";
import { createTestCronOperatorSource } from "../../cron/execution-context.test-support.js";
import type { CronRuntimeAuthority } from "../../cron/runtime-authority.js";
import { CronService } from "../../cron/service.js";
import { saveCronJobsStore } from "../../cron/store.js";
import { recordCronRun } from "../../cron/store/run-history.js";
import { withEnvAsync } from "../../test-utils/env.js";
import {
  createCronCreatorAuthorityRunScope,
  mintCronCreatorAuthorityGrant,
  revokeCronCreatorAuthorityRunScope,
} from "../cron-creator-authority-grant.js";
import { normalizeGatewayOperatorRecoverySnapshot } from "../operator-run-recovery-source.codec.js";
import { historyRecord } from "./cron-read.test-support.js";
import {
  createParams,
  platformId,
  sessionKey,
  subscriptionId,
  withFixture,
} from "./cron.inference-binding.test-support.js";
import { createCronCallerClient } from "./cron.validation.test-support.js";

type Fixture = Parameters<Parameters<typeof withFixture>[0]>[0];
const it = test.extend<{ fixture: Fixture }>({
  fixture: async ({ task: _task }, use) => {
    await withFixture(use);
  },
});
type Caller = Parameters<Fixture["invoke"]>[2];
const creatorClient = () => createCronCallerClient("main", undefined, sessionKey);
const addForCreator = (fixture: Fixture) =>
  fixture.invoke("cron.add", createParams(), creatorClient());
const updateModel = (fixture: Fixture, id: string, model: string, client?: Caller) =>
  fixture.invoke("cron.update", { id, patch: { payload: { kind: "agentTurn", model } } }, client);
function modelParams(model?: string, sessionTarget?: string) {
  const params = createParams();
  return {
    ...params,
    ...(sessionTarget ? { sessionTarget } : {}),
    payload: { ...params.payload, ...(model ? { model } : {}) },
  };
}
const binding = (profileId: string, source: "user" | "auto", authRequirement: string) => ({
  provider: "openai",
  profileId,
  authRequirement,
  source,
});
const nativeAuthority: CronRuntimeAuthority = {
  version: 1,
  runtimeId: "synthetic-native",
  namespace: "synthetic.inference",
  payload: { account: "synthetic-native-account" },
};
function captureAuthority(
  client: ReturnType<typeof creatorClient>,
  authority?: CronRuntimeAuthority,
) {
  const identity = client.internal!.agentRuntimeIdentity!;
  const scope = createCronCreatorAuthorityRunScope(identity.operationalRunInstance.runId);
  identity.cronToolsAllowCapture = "final-executable-surface";
  identity.cronCreatorAuthorityGrant = mintCronCreatorAuthorityGrant(scope, undefined, authority);
  return { [Symbol.dispose]: () => revokeCronCreatorAuthorityRunScope(scope) };
}

describe("cron handler inference binding persistence", () => {
  it("records the main conversation’s account without borrowing its owner's permission", async ({
    fixture,
  }) => {
    const personal = await fixture.personalAccount();
    await upsertSessionEntryCore(
      { sessionKey: "agent:main:main", agentId: "main" },
      {
        sessionId: "main-account-selection",
        updatedAt: 1,
        providerOverride: "openai",
        modelOverride: "gpt-4.1",
        authProfileOverride: personal.profileId,
        authProfileOverrideSource: "user",
      },
    );
    const params = modelParams(undefined, "main");
    await fixture.invoke("cron.add", params, personal.other, { expectedSuccess: false });
    await fixture.invoke("cron.add", params, personal.owner);
    expect((await fixture.reload()).inferenceBinding?.profileId).toBe(personal.profileId);
  });

  it("records the execution agent's account when the owner converts a moved reminder", async ({
    fixture,
  }) => {
    fixture.addAgent("secondary");
    fixture.setSystemAgent("main");
    fixture.setScheduledProfile(subscriptionId, "agent", true);
    await fixture.setCreator(subscriptionId);
    const owner = creatorClient();
    await fixture.invoke(
      "cron.add",
      {
        ...createParams(),
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "Reminder" },
      },
      owner,
    );
    const reminder = await fixture.reload();
    expect(reminder.inferenceBinding).toBeUndefined();
    await fixture.invoke("cron.update", { id: reminder.id, patch: { agentId: "secondary" } });
    await fixture.invoke(
      "cron.update",
      {
        id: reminder.id,
        patch: {
          sessionTarget: "isolated",
          payload: { kind: "agentTurn", message: "Prompt", toolsAllow: [] },
        },
      },
      owner,
    );
    expect(await fixture.reload()).toMatchObject({
      id: reminder.id,
      agentId: "secondary",
      owner: { agentId: "main", sessionKey },
      inferenceBinding: { profileId: platformId },
      payload: { kind: "agentTurn", message: "Prompt" },
    });
  });

  it("records the requested account without converting a main-session system event", async ({
    fixture,
  }) => {
    await fixture.invoke("cron.add", {
      ...createParams(),
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "Reminder" },
    });
    const before = await fixture.reload();
    expect(before.inferenceBinding).toBeUndefined();
    await updateModel(fixture, before.id, `openai/gpt-4.1@${subscriptionId}`);
    const after = await fixture.reload();
    expect(after).toMatchObject({
      id: before.id,
      sessionTarget: "main",
      schedule: before.schedule,
      payload: before.payload,
      inferenceBinding: { profileId: subscriptionId, source: "user" },
    });
    expect(after.payload).toEqual(before.payload);
    await fixture.invoke(
      "cron.update",
      {
        id: before.id,
        patch: { payload: { kind: "agentTurn", model: `openai/different-model@${platformId}` } },
      },
      null,
      { expectedSuccess: false },
    );
    expect(await fixture.reload()).toEqual(after);
  });

  it("moves a Codex-recorded job to its route's current runtime only when the edit asks to rebind", async ({
    fixture,
  }) => {
    const routeRuntime = (id: string) => {
      const agents = fixture.getConfig().agents!;
      fixture.publish({
        agents: {
          ...agents,
          defaults: { ...agents.defaults, models: { "openai/gpt-4.1": { agentRuntime: { id } } } },
        },
      });
    };
    const model = `openai/gpt-4.1@${subscriptionId}`;
    const accountEdit = { payload: { kind: "agentTurn" as const, model } };
    routeRuntime("codex");
    await fixture.invoke("cron.add", modelParams(model));
    const created = await fixture.reload();
    expect(created.inferenceBinding).toMatchObject({ profileId: subscriptionId, runtime: "codex" });

    routeRuntime("openclaw");
    await fixture.invoke("cron.update", { id: created.id, patch: accountEdit });
    expect((await fixture.reload()).inferenceBinding).toMatchObject({ runtime: "codex" });
    // A runtime-only rebind keeps the job's model, account and account source.
    await fixture.invoke("cron.update", { id: created.id, patch: {}, rebindRuntime: true });
    const rebound = await fixture.reload();
    expect(rebound).toMatchObject({
      id: created.id,
      schedule: created.schedule,
      payload: created.payload,
    });
    expect(rebound.inferenceBinding).toEqual({ ...created.inferenceBinding, runtime: "openclaw" });

    await fixture.invoke(
      "cron.update",
      {
        id: created.id,
        patch: { payload: { kind: "agentTurn", model: "openai/gpt-4.1" } },
        rebindRuntime: true,
      },
      null,
      { expectedSuccess: false },
    );
    expect(await fixture.reload()).toEqual(rebound);

    // Account replacement stays a separate edit.
    routeRuntime("codex");
    await fixture.invoke(
      "cron.update",
      { id: created.id, patch: accountEdit, rebindRuntime: true },
      null,
      { expectedSuccess: false },
    );
    expect(await fixture.reload()).toEqual(rebound);
  });

  it("refuses a runtime rebind when an account edit lands while it is pending", async ({
    fixture,
  }) => {
    const agents = fixture.getConfig().agents!;
    const routeRuntime = (id: string) =>
      fixture.publish({
        agents: {
          ...agents,
          defaults: { ...agents.defaults, models: { "openai/gpt-4.1": { agentRuntime: { id } } } },
        },
      });
    routeRuntime("codex");
    await fixture.invoke("cron.add", modelParams(`openai/gpt-4.1@${subscriptionId}`));
    const created = await fixture.reload();
    routeRuntime("openclaw");

    // Another operator selects a different account after the rebind loaded the job.
    // Only the first call is intercepted; the rebind's own call then reaches the service.
    vi.spyOn(CronService.prototype, "updateWithPrecondition").mockImplementationOnce(
      async function (this: CronService, ...args) {
        await updateModel(fixture, created.id, `openai/gpt-4.1@${platformId}`);
        return await this.updateWithPrecondition(...args);
      },
    );
    await fixture.invoke("cron.update", { id: created.id, patch: {}, rebindRuntime: true }, null, {
      expectedSuccess: false,
    });

    // The account edit stands, with the runtime it kept; the rebind wrote nothing back.
    const after = await fixture.reload();
    expect(after.inferenceBinding).toMatchObject({ profileId: platformId, runtime: "codex" });
  });

  it("refuses a runtime rebind for a job in a locked main session, as creation does", async ({
    fixture,
  }) => {
    registerAgentHarness({
      id: "codex",
      label: "Synthetic Codex",
      supports: () => ({ supported: true }),
      runAttempt: async () => {
        throw new Error("not used");
      },
    });
    const agents = fixture.getConfig().agents!;
    const routeRuntime = (id: string) =>
      fixture.publish({
        agents: {
          ...agents,
          defaults: { ...agents.defaults, models: { "openai/gpt-4.1": { agentRuntime: { id } } } },
        },
      });
    routeRuntime("codex");
    await fixture.invoke("cron.add", modelParams(`openai/gpt-4.1@${subscriptionId}`, "main"));
    const created = await fixture.reload();
    expect(created.inferenceBinding).toMatchObject({ runtime: "codex" });

    routeRuntime("openclaw");
    await upsertSessionEntryCore(
      { sessionKey: "agent:main:main", agentId: "main" },
      { sessionId: "synthetic-main-session", updatedAt: 1, modelSelectionLocked: true },
    );
    await fixture.invoke("cron.update", { id: created.id, patch: {}, rebindRuntime: true }, null, {
      expectedSuccess: false,
    });
    expect(await fixture.reload()).toEqual(created);
  });

  it.for([
    { target: `session:${sessionKey}`, conversation: sessionKey },
    { target: "main", conversation: "agent:main:main" },
  ])(
    "rebinds a $target job without its own model to its conversation's model route",
    async ({ target, conversation }, { fixture }) => {
      const routes = (runtimes: Record<string, string>) => {
        const agents = fixture.getConfig().agents!;
        fixture.publish({
          agents: {
            ...agents,
            defaults: {
              ...agents.defaults,
              models: Object.fromEntries(
                Object.entries(runtimes).map(([ref, id]) => [ref, { agentRuntime: { id } }]),
              ),
            },
          },
        });
      };
      // Session-target creation checks the target's harness, so stand in for the Codex plugin.
      registerAgentHarness({
        id: "codex",
        label: "Synthetic Codex",
        supports: () => ({ supported: true }),
        runAttempt: async () => {
          throw new Error("not used");
        },
      });
      // The agent default stays on Codex; the target session runs another model.
      routes({ "openai/gpt-4.1": "codex", "openai/gpt-4o": "codex" });
      await upsertSessionEntryCore(
        { sessionKey: conversation, agentId: "main" },
        {
          sessionId: "synthetic-target-session",
          updatedAt: 1,
          providerOverride: "openai",
          modelOverride: "gpt-4o",
          modelOverrideSource: "user",
        },
      );
      await fixture.invoke("cron.add", modelParams(undefined, target));
      const created = await fixture.reload();
      expect(created.payload).not.toHaveProperty("model");
      expect(created.inferenceBinding).toMatchObject({ runtime: "codex" });

      // Only the target session's model moves to OpenClaw.
      routes({ "openai/gpt-4.1": "codex", "openai/gpt-4o": "openclaw" });
      await fixture.invoke("cron.update", { id: created.id, patch: {}, rebindRuntime: true });

      expect((await fixture.reload()).inferenceBinding).toEqual({
        ...created.inferenceBinding,
        runtime: "openclaw",
      });
    },
  );

  it("keeps an automation without an operator identity without one after a rebind", async ({
    fixture,
  }) => {
    const agents = fixture.getConfig().agents!;
    const routeRuntime = (id: string) =>
      fixture.publish({
        agents: {
          ...agents,
          defaults: { ...agents.defaults, models: { "openai/gpt-4.1": { agentRuntime: { id } } } },
        },
      });
    registerAgentHarness({
      id: "codex",
      label: "Synthetic Codex",
      supports: () => ({ supported: true }),
      runAttempt: async () => {
        throw new Error("not used");
      },
    });
    routeRuntime("codex");
    await fixture.setCreator(subscriptionId);
    // The job runs in its creator's conversation, which can carry an operator identity.
    await fixture.invoke(
      "cron.add",
      modelParams(`openai/gpt-4.1@${subscriptionId}`, `session:${sessionKey}`),
      creatorClient(),
    );
    const added = await fixture.reload();
    // A job saved before identities were recorded, or by a caller without one.
    delete added.operatorSource;
    await fixture.stop();
    await saveCronJobsStore(fixture.storePath, { version: 1, jobs: [added] });
    const before = await fixture.reload();
    expect(before.operatorSource).toBeUndefined();

    routeRuntime("openclaw");
    // The editing session carries an operator identity it could seal onto the job.
    const editor = creatorClient();
    editor.internal = {
      ...editor.internal,
      operatorRunAuthority: createTestOperatorAuthority({
        profileId: "synthetic-operator",
        scopes: ["operator.cron"],
        recoverySnapshot: expectDefined(
          normalizeGatewayOperatorRecoverySnapshot({
            ...createTestCronOperatorSource(sessionKey).source.snapshot,
            scopes: ["operator.cron"],
          }),
          "operator snapshot",
        ),
      }),
    };
    await fixture.invoke("cron.update", { id: before.id, patch: {}, rebindRuntime: true }, editor);

    const { updatedAtMs: _updatedAtMs, state: _state, ...after } = await fixture.reload();
    const { updatedAtMs: _before, state: _beforeState, ...expected } = before;
    expect(after).toEqual({
      ...expected,
      inferenceBinding: { ...before.inferenceBinding, runtime: "openclaw" },
    });
  });

  it("refuses a runtime rebind for a job whose target session is locked, as creation does", async ({
    fixture,
  }) => {
    registerAgentHarness({
      id: "codex",
      label: "Synthetic Codex",
      supports: () => ({ supported: true }),
      runAttempt: async () => {
        throw new Error("not used");
      },
    });
    const agents = fixture.getConfig().agents!;
    const routeRuntime = (id: string) =>
      fixture.publish({
        agents: {
          ...agents,
          defaults: { ...agents.defaults, models: { "openai/gpt-4.1": { agentRuntime: { id } } } },
        },
      });
    routeRuntime("codex");
    await fixture.invoke(
      "cron.add",
      modelParams(`openai/gpt-4.1@${subscriptionId}`, `session:${sessionKey}`),
    );
    const created = await fixture.reload();
    expect(created.inferenceBinding).toMatchObject({ runtime: "codex" });

    routeRuntime("openclaw");
    await upsertSessionEntryCore(
      { sessionKey, agentId: "main" },
      { sessionId: "synthetic-target-session", updatedAt: 1, modelSelectionLocked: true },
    );
    await fixture.invoke("cron.update", { id: created.id, patch: {}, rebindRuntime: true }, null, {
      expectedSuccess: false,
    });
    expect(await fixture.reload()).toEqual(created);
  });

  it("refuses a runtime rebind onto a CLI runtime that would not run the recorded account", async ({
    fixture,
  }) => {
    // A CLI backend that signs in through its own login and never forwards a stored account.
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [
        {
          id: "synthetic-cli",
          modelProvider: "openai",
          pluginId: "synthetic",
          config: { command: "synthetic" },
        },
      ],
      resolvePluginSetupCliBackend: () => undefined,
    });
    await fixture.invoke(
      "cron.add",
      modelParams(`openai/gpt-4.1@${subscriptionId}`, `session:${sessionKey}`),
    );
    const created = await fixture.reload();
    expect(created.inferenceBinding).toMatchObject({ profileId: subscriptionId });

    // The job's conversation now runs on that CLI, while the model's route stays embedded.
    await upsertSessionEntryCore(
      { sessionKey, agentId: "main" },
      {
        sessionId: "synthetic-target-session",
        updatedAt: 1,
        agentRuntimeOverride: "synthetic-cli",
      },
    );
    const failure = await fixture.invoke(
      "cron.update",
      { id: created.id, patch: {}, rebindRuntime: true },
      null,
      { expectedSuccess: false },
    );
    expect(failure).toMatchObject({ message: expect.stringContaining("runtime synthetic-cli") });
    expect(await fixture.reload()).toEqual(created);
  });

  it("rebinds a main job with its own account onto its main conversation's runtime", async ({
    fixture,
  }) => {
    registerAgentHarness({
      id: "codex",
      label: "Synthetic Codex",
      supports: () => ({ supported: true }),
      runAttempt: async () => {
        throw new Error("not used");
      },
    });
    const agents = fixture.getConfig().agents!;
    fixture.publish({
      agents: {
        ...agents,
        defaults: {
          ...agents.defaults,
          models: { "openai/gpt-4.1": { agentRuntime: { id: "codex" } } },
        },
      },
    });
    const model = `openai/gpt-4.1@${subscriptionId}`;
    await fixture.invoke("cron.add", modelParams(model, "main"));
    const created = await fixture.reload();
    expect(created.inferenceBinding).toMatchObject({ profileId: subscriptionId, runtime: "codex" });

    // The model's configured route stays on Codex; the main conversation now runs on OpenClaw.
    await upsertSessionEntryCore(
      { sessionKey: "agent:main:main", agentId: "main" },
      { sessionId: "synthetic-main-session", updatedAt: 1, agentRuntimeOverride: "openclaw" },
    );
    await fixture.invoke("cron.update", { id: created.id, patch: {}, rebindRuntime: true });

    expect((await fixture.reload()).inferenceBinding).toEqual({
      ...created.inferenceBinding,
      runtime: "openclaw",
    });
  });

  it("refuses a runtime rebind for an automation without a recorded account", async ({
    fixture,
  }) => {
    await fixture.invoke("cron.add", {
      ...createParams(),
      sessionTarget: "main",
      payload: { kind: "systemEvent", text: "Reminder" },
    });
    const created = await fixture.reload();
    expect(created.inferenceBinding).toBeUndefined();
    await fixture.invoke("cron.update", { id: created.id, patch: {}, rebindRuntime: true }, null, {
      expectedSuccess: false,
    });
    expect(await fixture.reload()).toEqual(created);
  });

  it("recovers a bound system event onto an environment key after account removal", async ({
    fixture,
  }) => {
    const payload = { kind: "systemEvent", text: "Reminder" } as const;
    await fixture.invoke("cron.add", { ...createParams(), sessionTarget: "main", payload });
    const created = await fixture.reload();
    await updateModel(fixture, created.id, `openai/gpt-4.1@${platformId}`);
    const before = await fixture.reload();
    expect(before.inferenceBinding?.profileId).toBe(platformId);

    await fixture.useUnstoredCredential("openai");
    await withEnvAsync({ OPENAI_API_KEY: "synthetic-recovery-key" }, async () => {
      await fixture.invoke(
        "cron.update",
        {
          id: before.id,
          patch: { payload: { kind: "agentTurn", model: "openai/different-model" } },
        },
        null,
        { expectedSuccess: false },
      );
      await updateModel(fixture, before.id, "openai/gpt-4.1");
    });
    const after = await fixture.reload();
    expect(after.inferenceBinding).toBeUndefined();
    expect(after.payload).toEqual(payload);
    expect(after).toMatchObject({
      id: before.id,
      schedule: before.schedule,
      sessionTarget: "main",
    });
  });

  it("replaces a stored account with an explicit native CLI login without replacing the job", async ({
    fixture,
  }) => {
    await fixture.setCreator(platformId);
    const client = createCronCallerClient("main", "work", sessionKey);
    const params = createParams();
    await fixture.invoke(
      "cron.add",
      { ...params, payload: { ...params.payload, toolsAllow: ["read"] } },
      client,
    );
    const original = await fixture.reload();
    expect(original.scheduledToolPolicy).toMatchObject({ mode: "account" });
    const originalBinding = original.inferenceBinding!;
    // Existing jobs can record an account without a runtime. Seed only that persisted shape.
    delete originalBinding.runtime;
    await fixture.stop();
    await saveCronJobsStore(fixture.storePath, { version: 1, jobs: [original] });
    await recordCronRun(
      historyRecord(
        {
          ts: Date.now(),
          jobId: original.id,
          action: "finished",
          status: "ok",
          summary: "Previous result",
        },
        fixture.storePath,
        "main",
        "previous-run",
      ),
    );
    const before = await fixture.reload();
    const history = await fixture.invoke("cron.runs", { id: original.id });
    await fixture.setClaudeRuntime();
    await updateModel(fixture, original.id, "anthropic/claude-opus-4-6");
    expect((await fixture.reload()).inferenceBinding).toEqual(originalBinding);

    await updateModel(fixture, original.id, "anthropic/claude-opus-4-6@anthropic:claude-cli");
    const adopted = await fixture.reload();
    expect(adopted.inferenceBinding).toBeUndefined();
    expect(adopted.runtimeAuthority).toBeUndefined();
    expect(adopted).toMatchObject({
      id: before.id,
      createdAtMs: before.createdAtMs,
      owner: before.owner,
      schedule: before.schedule,
      delivery: before.delivery,
      sourceConversation: before.sourceConversation,
      scheduledToolPolicy: before.scheduledToolPolicy,
      payload: { toolsAllow: ["read"], model: "anthropic/claude-opus-4-6@anthropic:claude-cli" },
    });
    expect(await fixture.invoke("cron.runs", { id: original.id })).toEqual(history);
    expect(await fixture.resolveAuth(originalBinding)).toMatchObject({ profileId: platformId });
    await fixture.invoke("cron.update", {
      id: original.id,
      patch: { payload: { kind: "agentTurn", model: null } },
    });
    const inherited = await fixture.reload();
    expect(inherited.inferenceBinding).toBeUndefined();
    expect(inherited.payload).not.toHaveProperty("model");
    expect(inherited.scheduledToolPolicy).toEqual(before.scheduledToolPolicy);
    expect(await fixture.invoke("cron.runs", { id: original.id })).toEqual(history);
  });

  it.for([
    ["anthropic:missing", false],
    ["google-gemini-cli:default", false],
    ["anthropic:claude-cli", true],
  ] as const)(
    "preserves the job on rejected account %s (recorded runtime: %s)",
    async ([profile, retainRuntime], { fixture }) => {
      await fixture.invoke("cron.add", createParams());
      const original = await fixture.reload();
      if (!retainRuntime) {
        delete original.inferenceBinding!.runtime;
        await fixture.stop();
        await saveCronJobsStore(fixture.storePath, { version: 1, jobs: [original] });
      }
      const before = await fixture.reload();
      await fixture.setClaudeRuntime();
      await fixture.invoke(
        "cron.update",
        {
          id: original.id,
          patch: { payload: { kind: "agentTurn", model: `anthropic/claude-opus-4-6@${profile}` } },
        },
        null,
        { expectedSuccess: false },
      );
      expect(await fixture.reload()).toEqual(before);
    },
  );

  it.for(["current", `session:${sessionKey}`])(
    "rejects native adoption when %s would resume on another runtime after clearing the binding",
    async (sessionTarget, { fixture }) => {
      await fixture.setCreator(platformId);
      await fixture.setClaudeRuntime("anthropic:work");
      await fixture.invoke("cron.add", {
        ...modelParams("anthropic/claude-opus-4-6@anthropic:work", sessionTarget),
        sessionKey,
      });
      const before = await fixture.reload();
      expect(before.inferenceBinding).toMatchObject({
        runtime: "claude-cli",
        provider: "anthropic",
      });
      await upsertSessionEntryCore(
        { sessionKey, agentId: "main" },
        {
          agentRuntimeOverride: "openclaw",
          modelOverride: "claude-opus-4-6",
          providerOverride: "anthropic",
          modelOverrideSource: "user",
        },
      );
      const failure = await fixture.invoke(
        "cron.update",
        {
          id: before.id,
          patch: {
            payload: { kind: "agentTurn", model: "anthropic/claude-opus-4-6@anthropic:claude-cli" },
          },
        },
        null,
        { expectedSuccess: false },
      );
      expect(failure).toMatchObject({ message: expect.stringContaining("runtime openclaw") });
      expect(await fixture.reload()).toEqual(before);
    },
  );

  it.for([
    ["native", "absent"],
    ["worker", "absent"],
    ["worker", "ambient"],
    ["direct", "environment"],
    ["direct", "configuration"],
    ["local", "configured"],
  ] as const)(
    "keeps %s inference unbound with %s credentials",
    async ([runtime, source], { fixture }) => {
      const key = "synthetic-direct-key";
      if (source !== "ambient") {
        await fixture.useUnstoredCredential(
          runtime === "local" ? "ollama" : "openai",
          source === "configuration" ? key : undefined,
        );
      }
      if (runtime === "native") {
        fixture.setCodexRuntime();
      }
      if (runtime === "worker") {
        fixture.setWorkerInference(true, "worker");
      }
      await withEnvAsync(
        { OPENAI_API_KEY: source === "environment" ? key : undefined },
        async () => {
          await fixture.invoke("cron.add", createParams());
          const job = await fixture.reload();
          expect(job.enabled).toBe(false);
          expect(job.inferenceBinding).toBeUndefined();
        },
      );
    },
  );

  it.for(["environment", "configuration"] as const)(
    "recovers a deleted account onto a %s key only after an explicit plain-model edit",
    async (source, { fixture }) => {
      await fixture.invoke("cron.add", createParams());
      const original = await fixture.reload();
      const key = "synthetic-recovery-key";
      await withEnvAsync({ OPENAI_API_KEY: key }, async () => {
        await updateModel(fixture, original.id, "openai/gpt-4.1");
        expect((await fixture.reload()).inferenceBinding).toEqual(original.inferenceBinding);
      });
      await fixture.useUnstoredCredential("openai", source === "configuration" ? key : undefined);
      await withEnvAsync(
        { OPENAI_API_KEY: source === "environment" ? key : undefined },
        async () => {
          await expect(fixture.resolveAuth(original.inferenceBinding!)).rejects.toThrow(
            "The recorded account was removed, signed out or signed in again.",
          );
          await fixture.invoke("cron.update", { id: original.id, patch: { name: "Recover me" } });
          await fixture.invoke("cron.update", {
            id: original.id,
            patch: { payload: { kind: "agentTurn", model: null } },
          });
          const before = await fixture.reload();
          expect(before.inferenceBinding).toEqual(original.inferenceBinding);

          await updateModel(fixture, original.id, "openai/gpt-4.1");
          const recovered = await fixture.reload();
          expect(recovered.inferenceBinding).toBeUndefined();
          expect(recovered).toMatchObject({
            id: before.id,
            createdAtMs: before.createdAtMs,
            name: before.name,
            schedule: before.schedule,
            delivery: before.delivery,
            payload: { ...before.payload, model: "openai/gpt-4.1" },
          });
        },
      );
    },
  );

  it.for(["another stored account", "no credentials"] as const)(
    "does not release a deleted binding onto %s",
    async (remaining, { fixture }) => {
      await fixture.invoke("cron.add", createParams());
      const original = await fixture.reload();
      await removeAuthProfilesAcrossOwnerStores({
        profileIds: remaining === "no credentials" ? [platformId, subscriptionId] : [platformId],
      });
      await fixture.invoke(
        "cron.update",
        { id: original.id, patch: { payload: { kind: "agentTurn", model: "openai/gpt-4.1" } } },
        null,
        { expectedSuccess: false },
      );
      expect(await fixture.reload()).toEqual(original);
    },
  );

  it.for([
    [{ runtime: "openclaw" }, undefined, "stored inference account"],
    [{ registered: false }, undefined, "codex"],
    [{ supported: false }, undefined, "does not support"],
    [{}, "codex/openai-compatible/gpt-5.4@missing-account", "missing-account"],
  ] as const)(
    "rejects unavailable inference (%s, %s): %s",
    async ([runtime, model, error], { fixture }) => {
      await fixture.useUnstoredCredential("openai");
      fixture.setCodexRuntime(runtime);
      const failure = await fixture.invoke("cron.add", modelParams(model), null, {
        expectedSuccess: false,
      });
      expect(failure).toMatchObject({ message: expect.stringContaining(error) });
      expect(await fixture.status()).toMatchObject({ jobs: 0 });
    },
  );

  it.for([
    { name: "optional worker", required: false, inference: "worker" },
    { name: "required Gateway inference", required: true, inference: "gateway" },
  ] as const)(
    "retains host credential validation for $name",
    async ({ required, inference }, { fixture }) => {
      await fixture.useUnstoredCredential("openai");
      fixture.setWorkerInference(required, inference);
      const error = await fixture.invoke("cron.add", createParams(), null, {
        expectedSuccess: false,
      });
      expect(error).toMatchObject({
        message: expect.stringContaining("No route-compatible authentication source"),
      });
      expect(await fixture.status()).toMatchObject({ jobs: 0 });
    },
  );

  it.for(["model", "creator", "default"] as const)(
    "validates a selected %s account even with required worker inference",
    async (selection, { fixture }) => {
      await fixture.useUnstoredCredential("openai");
      fixture.setWorkerInference(true, "worker");
      if (selection === "creator") {
        await fixture.setCreator(platformId);
      } else if (selection === "default") {
        fixture.setDefaultProfile(platformId);
      }
      const model = selection === "model" ? "openai/gpt-4.1@" + platformId : "openai/gpt-4.1";
      const error = await fixture.invoke(
        "cron.add",
        modelParams(selection === "creator" ? undefined : model),
        selection === "creator" ? createCronCallerClient("main", undefined, sessionKey) : null,
        { expectedSuccess: false },
      );
      expect(error).toMatchObject({ message: expect.stringContaining(platformId) });
      expect(await fixture.status()).toMatchObject({ jobs: 0 });
    },
  );

  it.for(["add", "update"] as const)(
    "rejects credential replacement after capture before %s commit",
    async (method, { fixture }) => {
      if (method === "update") {
        await fixture.invoke("cron.add", createParams());
      }
      const original = method === "update" ? await fixture.reload() : undefined;
      const mutation = fixture.replaceAccountBeforeMutation(method);
      try {
        await expect(
          method === "add"
            ? fixture.invoke("cron.add", createParams())
            : fixture.invoke("cron.update", {
                id: original?.id,
                patch: { payload: { kind: "agentTurn", model: "openai/gpt-4.1@" + platformId } },
              }),
        ).rejects.toThrow(/MCP authorization/);
        if (original) {
          expect((await fixture.reload()).inferenceBinding).toEqual(original.inferenceBinding);
        } else {
          expect(await fixture.status()).toMatchObject({ jobs: 0 });
        }
      } finally {
        mutation.mockRestore();
      }
    },
  );

  it("requires the personal owner for explicit creation and account adoption", async ({
    fixture,
  }) => {
    const personal = await fixture.personalAccount();
    const params = modelParams("openai/gpt-4.1@" + personal.profileId);
    const agent = createCronCallerClient("main", undefined, sessionKey);
    for (const caller of [null, agent, personal.other]) {
      await fixture.invoke("cron.add", params, caller, { expectedSuccess: false });
    }
    expect(await fixture.status()).toMatchObject({ jobs: 0 });
    await fixture.invoke("cron.add", createParams(), personal.owner);
    const created = await fixture.reload();
    const originalBinding = created.inferenceBinding;
    const patch = { id: created.id, patch: { payload: params.payload } };
    for (const caller of [agent, personal.other]) {
      await fixture.invoke("cron.update", patch, caller, { expectedSuccess: false });
    }
    expect((await fixture.reload()).inferenceBinding).toEqual(originalBinding);
    await expect(
      fixture.invoke("cron.update", patch, personal.owner, {
        beforeCommit: () => {
          personal.owner.invalidated = true;
        },
      }),
    ).rejects.toThrow("current authorized connection");
    expect((await fixture.reload()).inferenceBinding).toEqual(originalBinding);
    personal.owner.invalidated = false;
    await fixture.invoke("cron.update", patch, personal.owner);
    const adopted = await fixture.reload();
    expect(adopted.inferenceBinding).toMatchObject({
      profileId: personal.profileId,
      source: "user",
      authRequirement: "api-key",
    });
    await withEnvAsync({ OPENAI_API_KEY: "synthetic-direct-key" }, async () => {
      await updateModel(fixture, created.id, "openai/gpt-4.1", personal.owner);
      expect((await fixture.reload()).inferenceBinding).toEqual(adopted.inferenceBinding);
    });
  });

  it("inherits a trusted creator's personal selection without turning it into a new user pin", async ({
    fixture,
  }) => {
    const personal = await fixture.personalAccount();
    await fixture.setCreator(personal.profileId);
    await addForCreator(fixture);
    expect((await fixture.reload()).inferenceBinding).toMatchObject({
      profileId: personal.profileId,
      source: "auto",
      authRequirement: "api-key",
    });
  });

  it("rejects an agent move that changes credential ownership unless an account is adopted", async ({
    fixture,
  }) => {
    await fixture.invoke("cron.add", createParams());
    const created = await fixture.reload();
    fixture.addAgent("secondary");
    fixture.setSystemAgent("main");
    await fixture.invoke("cron.update", { id: created.id, patch: { agentId: "main" } });
    expect((await fixture.reload()).inferenceBinding).toEqual(created.inferenceBinding);
    await fixture.invoke("cron.update", { id: created.id, patch: { agentId: "secondary" } }, null, {
      expectedSuccess: false,
    });
    const unchanged = await fixture.reload();
    expect(unchanged.agentId).toBe("main");
    expect(unchanged.inferenceBinding).toEqual(created.inferenceBinding);
    await fixture.invoke("cron.update", {
      id: created.id,
      patch: {
        agentId: "secondary",
        payload: { kind: "agentTurn", model: "openai/gpt-4.1@" + platformId },
      },
    });
    const moved = await fixture.reload();
    expect(moved.agentId).toBe("secondary");
    expect(moved.inferenceBinding).toMatchObject({ profileId: platformId, source: "user" });
    expect(moved.inferenceBinding?.authorizationId).not.toBe(
      created.inferenceBinding?.authorizationId,
    );
  });

  it("edits an agent-less job on a multi-agent gateway through the configured system agent", async ({
    fixture,
  }) => {
    await fixture.invoke("cron.add", createParams());
    const created = await fixture.reload();
    expect(created.agentId).toBeUndefined();
    fixture.addAgent("secondary");
    fixture.setSystemAgent("main");
    await fixture.invoke("cron.update", { id: created.id, patch: { name: "Renamed" } });
    expect(await fixture.reload()).toMatchObject({
      name: "Renamed",
      inferenceBinding: created.inferenceBinding,
    });
    await updateModel(fixture, created.id, "openai/gpt-4o@" + subscriptionId);
    const updated = await fixture.reload();
    expect(updated.agentId).toBeUndefined();
    expect(updated.inferenceBinding).toMatchObject({ profileId: subscriptionId, source: "user" });
  });

  it("adopts an explicit account on an aliased model but not on a plain alias", async ({
    fixture,
  }) => {
    fixture.setAlias();
    await fixture.invoke("cron.add", createParams());
    const created = await fixture.reload();
    await updateModel(fixture, created.id, "synthetic-alias@" + subscriptionId);
    const adopted = await fixture.reload();
    expect(adopted.inferenceBinding).toMatchObject({ profileId: subscriptionId, source: "user" });
    await updateModel(fixture, created.id, "synthetic-alias");
    expect((await fixture.reload()).inferenceBinding).toEqual(adopted.inferenceBinding);
  });
  it.for([
    { profileId: platformId, other: subscriptionId, requirement: "api-key" },
    { profileId: subscriptionId, other: platformId, requirement: "subscription" },
  ])(
    "keeps the creator's $requirement binding until an explicit model@profile update",
    async ({ profileId, other, requirement }, { fixture }) => {
      await fixture.setCreator(profileId);
      const client = creatorClient();
      await fixture.invoke("cron.add", createParams(), client);
      const created = await fixture.reload();
      expect(created.inferenceBinding).toEqual({
        version: 1,
        ...binding(profileId, "auto", requirement),
        authorizationId: expect.stringMatching(/^[a-f0-9]{64}$/),
        runtime: "openclaw",
      });
      const originalBinding = created.inferenceBinding;
      await fixture.changeDefaults(other);
      await fixture.setCreator(other);
      await updateModel(fixture, created.id, "openai/gpt-4o", client);
      const preserved = await fixture.reload();
      expect(preserved.payload).toMatchObject({ model: "openai/gpt-4o" });
      expect(preserved.inferenceBinding).toEqual(originalBinding);
      await fixture.invoke("cron.get", { id: created.id });
      await fixture.invoke("cron.list", {
        includeDisabled: true,
        includeDeliveryPreviews: false,
      });

      await updateModel(fixture, created.id, "openai/gpt-4o@" + other, client);
      const adopted = await fixture.reload();
      expect(adopted.inferenceBinding).toEqual({
        version: 1,
        ...binding(other, "user", requirement === "api-key" ? "subscription" : "api-key"),
        authorizationId: expect.stringMatching(/^[a-f0-9]{64}$/),
        runtime: "openclaw",
      });
      expect(adopted.inferenceBinding?.authorizationId).not.toBe(originalBinding?.authorizationId);
    },
  );

  it.for([
    ["explicit default", subscriptionId, platformId, "api-key", "user"],
    ["explicit default", platformId, subscriptionId, "subscription", "user"],
    ["agent schedule", platformId, subscriptionId, "subscription", "user"],
    ["default schedule", platformId, subscriptionId, "subscription", "user"],
    ["denied schedule", platformId, platformId, "api-key", "auto"],
    ["Gmail session", platformId, subscriptionId, "subscription", "user"],
    ["Gmail delivery", platformId, platformId, "api-key", "auto"],
    ["foreign provider", "anthropic:temporary", platformId, "api-key", "auto"],
  ] as const)(
    "captures %s inference (%s -> %s)",
    async ([selection, creator, profileId, requirement, source], { fixture }) => {
      await fixture.setCreator(creator, selection === "foreign provider" ? "anthropic" : "openai");
      const params = createParams();
      let target: Record<string, string> = {};
      if (selection === "explicit default") {
        fixture.setDefaultProfile(profileId);
      } else if (selection.endsWith("schedule")) {
        fixture.setScheduledProfile(
          subscriptionId,
          selection === "default schedule" ? "default" : "agent",
          selection !== "denied schedule",
        );
      } else if (selection.startsWith("Gmail")) {
        fixture.setGmailProfile(subscriptionId);
        target =
          selection === "Gmail session"
            ? { sessionTarget: "session:agent:main:hook:gmail:synthetic" }
            : { sessionKey: "agent:main:hook:gmail:synthetic" };
      }
      await fixture.invoke("cron.add", { ...params, ...target }, creatorClient());
      const created = await fixture.reload();
      expect(created.payload).not.toHaveProperty("model");
      expect(created.inferenceBinding).toMatchObject(binding(profileId, source, requirement));
    },
  );

  it.for([
    { target: "isolated", explicitModel: false, profileId: subscriptionId },
    { target: "current", explicitModel: false, profileId: subscriptionId },
    { target: "session:agent:main:scheduled-target", explicitModel: false, profileId: platformId },
    {
      target: "session:agent:main:scheduled-target",
      explicitModel: true,
      profileId: subscriptionId,
    },
  ])(
    "uses execution overrides only for $target (explicit model: $explicitModel)",
    async ({ target, explicitModel, profileId }, { fixture }) => {
      await fixture.setCreator(platformId, "openai", "gpt-4.1");
      fixture.setScheduledProfile(subscriptionId, "default", true);
      await upsertSessionEntryCore(
        { sessionKey: "agent:main:scheduled-target", agentId: "main" },
        {
          sessionId: "synthetic-scheduled-target",
          updatedAt: 1,
          providerOverride: "openai",
          modelOverride: "gpt-4.1",
        },
      );
      await fixture.invoke(
        "cron.add",
        modelParams(explicitModel ? "openai/gpt-4o@" + subscriptionId : undefined, target),
        createCronCallerClient("main", undefined, sessionKey),
      );
      expect((await fixture.reload()).inferenceBinding).toMatchObject({
        provider: "openai",
        profileId,
        authRequirement: profileId === platformId ? "api-key" : "subscription",
      });
    },
  );

  it("replaces a host binding when a native creator adopts the job", async ({ fixture }) => {
    await fixture.setCreator(platformId);
    const client = creatorClient();
    await fixture.invoke("cron.add", createParams(), client);
    const created = await fixture.reload();
    expect(created.inferenceBinding).toMatchObject({ profileId: platformId });
    const authority = nativeAuthority;
    using _ = captureAuthority(client, authority);
    await fixture.invoke(
      "cron.update",
      {
        id: created.id,
        patch: {
          payload: {
            kind: "agentTurn",
            message: "Adopt with native inference",
            model: "openai/gpt-4o@openai:missing-native-only",
            toolsAllow: [],
          },
        },
      },
      client,
    );
    const adopted = await fixture.reload();
    expect(adopted.runtimeAuthority).toEqual(authority);
    expect(adopted.inferenceBinding).toBeUndefined();
  });

  it.for([true, false])(
    "uses captured runtime authority or binds the creator when capture is empty (payload: %s)",
    async (hasPayload, { fixture }) => {
      await fixture.setCreator(platformId);
      const authority = hasPayload ? nativeAuthority : undefined;
      const client = creatorClient();
      using _ = captureAuthority(client, authority);
      await fixture.invoke("cron.add", createParams(), client);
      const created = await fixture.reload();
      expect(created.runtimeAuthority).toEqual(authority);
      if (hasPayload) {
        expect(created.inferenceBinding).toBeUndefined();
        // Existing native ownership must also win over later explicit host-account edits.
        await updateModel(fixture, created.id, "openai/gpt-4o@" + subscriptionId);
        const updated = await fixture.reload();
        expect(updated.runtimeAuthority).toEqual(authority);
        expect(updated.inferenceBinding).toBeUndefined();
      } else {
        expect(created.inferenceBinding).toMatchObject({
          profileId: platformId,
          authRequirement: "api-key",
          source: "auto",
        });
        await fixture.changeDefaults(subscriptionId);
        expect(await fixture.resolveAuth(created.inferenceBinding!)).toMatchObject({
          profileId: platformId,
          mode: "api-key",
          apiKey: "synthetic-platform-key",
        });
      }
    },
  );
});
