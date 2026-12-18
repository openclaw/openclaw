import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { FailoverError } from "../../agents/failover-error.js";
import {
  LiveSessionModelSwitchError,
  shouldSwitchToLiveModel,
  clearLiveModelSwitchPending,
} from "../../agents/live-model-switch.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { dispatchGatewayRequestInProcessRaw } from "../../gateway/server-in-process-dispatch.js";
import { sessionMutationHandlers } from "../../gateway/server-methods/sessions-mutations.js";
import {
  createSessionMutationTestClient,
  createSessionMutationTestContext,
} from "../../gateway/server-methods/sessions-mutations.owner.test-support.js";
import {
  initializeSessionReadContext,
  disposeSessionReadContexts,
} from "../../gateway/server-methods/sessions-read-cache.test-support.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as accounting from "./agent-runner-result-accounting.js";
import * as queue from "./queue/enqueue.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import {
  configureEventState,
  runEventFixture,
  startEmbeddedTurn,
} from "./session-event.test-support.js";

// mock-isolation: Replace inference only; event dispatch, admission, fallback, and accounting stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const model = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const provider = "fixture";
const scope = { agentId: "main", sessionKey: "agent:main:subagent:lifecycle-child" };
const models = ["primary", "child", "backup", "last", "strict"];

function config(workspace: string): Partial<OpenClawConfig> {
  return {
    agents: {
      entries: { main: { workspace } },
      defaults: {
        workspace,
        skipBootstrap: true,
        model: { primary: `${provider}/primary`, fallbacks: [`${provider}/backup`] },
        subagents: { model: { fallbacks: [`${provider}/backup`, `${provider}/last`] } },
        models: Object.fromEntries(
          models.map((id) => [`${provider}/${id}`, { agentRuntime: { id: "openclaw" } }]),
        ),
      },
    },
    models: {
      providers: {
        [provider]: {
          api: "openai-completions",
          baseUrl: "https://example.test/v1",
          apiKey: "synthetic-key",
          models: models.map((id) => ({
            id,
            name: id,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 64000,
            maxTokens: 1000,
          })),
        },
      },
    },
  };
}

async function patchModel(
  cfg: OpenClawConfig,
  state: OpenClawTestState,
  selectedModel: string,
  signal: AbortSignal,
  sessionKey = scope.sessionKey,
) {
  const context = Object.assign(
    createContext(
      [
        [
          "sessions.patch",
          "dynamic",
          "sessions",
          expectDefined(sessionMutationHandlers["sessions.patch"], "patch handler"),
        ],
      ],
      () => cfg,
    ),
    createSessionMutationTestContext(cfg),
  );
  context.loadGatewayModelCatalogSnapshot = async ({ agentId = "main" } = {}) => ({
    agentId,
    agentDir: state.agentDir(agentId),
    workspaceDir: state.workspaceDir,
    config: cfg,
    catalogComplete: true,
    entries: models.map((id) => ({ provider, id, name: id, input: ["text" as const] })),
    routeVariants: [],
  });
  await initializeSessionReadContext(context);
  return await dispatchGatewayRequestInProcessRaw(
    "sessions.patch",
    { key: sessionKey, model: `${provider}/${selectedModel}` },
    { context, client: createSessionMutationTestClient(), signal },
  );
}

it.for([false, true])(
  "uses current child provenance after accounting refreshes a waiting host continuation (explicit same-model assignment=%s)",
  (assigned, { onTestFinished, signal }) =>
    runEventFixture("child-fallback-accounting", onTestFinished, async (state) => {
      const childScope = { ...scope, sessionKey: `${scope.sessionKey}-${assigned}` };
      const cfg = await configureEventState(state, config(state.workspaceDir));
      await replaceSessionEntry(childScope, {
        sessionId: "lifecycle-child",
        updatedAt: 1,
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
        providerOverride: provider,
        modelOverride: "child",
        modelOverrideSource: "user",
        modelOverrideFallbackOriginProvider: provider,
        modelOverrideFallbackOriginModel: "child",
      });
      const entered = createDeferred();
      const release = createDeferred();
      const bootEntered = createDeferred();
      const bootRelease = createDeferred();
      const firstQueued = createDeferred();
      const secondQueued = createDeferred();
      const enqueue = queue.enqueueFollowupRun;
      using _ = vi.spyOn(queue, "enqueueFollowupRun").mockImplementation((...args) => {
        const accepted = enqueue(...args);
        if (accepted && args[0] === childScope.sessionKey) {
          if (args[1].prompt.includes("first completion")) {
            firstQueued.resolve();
          }
          if (args[1].prompt.includes("second completion")) {
            secondQueued.resolve();
          }
        }
        return accepted;
      });
      const calls: Array<{
        prompt: string;
        model: string | undefined;
        trigger: string | undefined;
      }> = [];
      using account = vi.spyOn(accounting, "accountFollowupTurn");
      model.mockReset().mockImplementation(async (params: RunEmbeddedAgentParams) => {
        calls.push({ prompt: params.prompt, model: params.model, trigger: params.trigger });
        if (params.prompt.includes("bootstrap completion")) {
          await startEmbeddedTurn(params, "bootstrap event inference");
          bootEntered.resolve();
          await bootRelease.promise;
          return {
            payloads: [{ text: "completed" }],
            meta: {
              durationMs: 1,
              agentMeta: { sessionId: params.sessionId, provider, model: "child" },
            },
          };
        }
        const second = params.prompt.includes("second completion");
        if (params.model === "child" || (second && params.model === "backup")) {
          throw new FailoverError("Synthetic model unavailable", {
            reason: "model_not_found",
            provider,
            model: params.model,
          });
        }
        await startEmbeddedTurn(params, "child event inference");
        if (!second && params.model === "backup") {
          entered.resolve();
          await release.promise;
        }
        return {
          payloads: [{ text: "completed" }],
          meta: {
            durationMs: 1,
            agentMeta: { sessionId: params.sessionId, provider, model: params.model ?? "last" },
          },
        };
      });
      const target = await captureSessionEventTargetForHost(
        childScope.agentId,
        childScope.sessionKey,
      );
      const boot = enqueueSessionEventForHost("bootstrap completion", {
        ...childScope,
        source: "exec",
        contextKey: "exec:bootstrap",
        expectedTarget: target,
        abortSignal: signal,
        deliver: false,
      });
      let first: ReturnType<typeof enqueueSessionEventForHost> | undefined;
      let second: ReturnType<typeof enqueueSessionEventForHost> | undefined;
      try {
        await withinTest(bootEntered.promise, signal);
        first = enqueueSessionEventForHost("first completion", {
          ...childScope,
          source: "exec",
          contextKey: "exec:first",
          expectedTarget: target,
          abortSignal: signal,
          deliver: false,
        });
        await expect(first.accepted).resolves.toEqual({ ok: true });
        await withinTest(firstQueued.promise, signal);
        bootRelease.resolve();
        await expect(boot.settled).resolves.toMatchObject({ status: "completed" });
        await withinTest(entered.promise, signal);
        second = enqueueSessionEventForHost("second completion", {
          ...childScope,
          source: "exec",
          contextKey: "exec:second",
          expectedTarget: target,
          abortSignal: signal,
          deliver: false,
        });
        await expect(second.accepted).resolves.toEqual({ ok: true });
        await withinTest(secondQueued.promise, signal);
        if (assigned) {
          const patch = await patchModel(cfg, state, "child", signal, childScope.sessionKey);
          expect(patch, JSON.stringify(patch)).toMatchObject({ ok: true });
          expect(
            (await readSessionEntryInWorker(childScope))?.modelOverrideFallbackOriginModel,
          ).toBeUndefined();
        }
        release.resolve();
        await expect(first.settled).resolves.toMatchObject({ status: "completed" });
        const firstAccounting = await expectDefined(
          account.mock.results[0],
          "first accounting result",
        ).value;
        expect(firstAccounting).toMatchObject({
          fallbackTransition: { stateChanged: true },
          fallbackExhausted: false,
          preserveUserFacingSessionState: false,
        });
        const outcome = await withinTest(second.settled, signal);
        expect(calls.every((call) => call.trigger === "event")).toBe(true);
        expect(
          calls
            .filter((call) => call.prompt.includes("second completion"))
            .map((call) => call.model),
        ).toEqual(assigned ? ["backup"] : ["backup", "last"]);
        expect(outcome).toMatchObject({ status: assigned ? "failed" : "completed" });
        const saved = expectDefined(await readSessionEntryInWorker(childScope), "accounted child");
        expect(saved).toMatchObject({ modelOverride: "child", modelOverrideSource: "user" });
        expect(saved.modelOverrideFallbackOriginModel).toBe(assigned ? undefined : "child");
      } finally {
        bootRelease.resolve();
        release.resolve();
        await Promise.allSettled([boot.settled, first?.settled, second?.settled]);
        await disposeSessionReadContexts();
      }
    }),
);

it.for(["strict", "backup", "backup@fixture:named"])(
  "uses the current strict assignment when a host child turn retries a live switch (target=%s)",
  (selectedModel, { onTestFinished, signal }) =>
    runEventFixture("child-fallback-live-switch", onTestFinished, async (state) => {
      const childScope = { ...scope, sessionKey: `${scope.sessionKey}-${selectedModel}` };
      const targetModel = selectedModel.split("@")[0];
      const selectedProfile = selectedModel.includes("@") ? "fixture:named" : "fixture:ordinary";
      const input = config(state.workspaceDir);
      input.auth = { order: { [provider]: ["fixture:ordinary", "fixture:named"] } };
      input.agents!.defaults!.subagents = {
        model: { fallbacks: ["fixture/backup@fixture:named", "fixture/last"] },
      };
      const cfg = await configureEventState(state, input);
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "fixture:ordinary": { type: "api_key", provider, key: "synthetic-ordinary" },
          "fixture:named": { type: "api_key", provider, key: "synthetic-named-backup" },
        },
      });
      await replaceSessionEntry(childScope, {
        sessionId: "lifecycle-child",
        updatedAt: 1,
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
        providerOverride: provider,
        modelOverride: "child",
        modelOverrideSource: "user",
        modelOverrideFallbackOriginProvider: provider,
        modelOverrideFallbackOriginModel: "child",
      });
      const entered = createDeferred();
      const release = createDeferred();
      const calls: string[] = [];
      const profiles: Array<string | undefined> = [];
      const admissions: Array<RunEmbeddedAgentParams["preparedRunAdmission"]> = [];
      model.mockReset().mockImplementation(async (params: RunEmbeddedAgentParams) => {
        calls.push(params.model ?? "missing");
        profiles.push(params.authProfileId);
        admissions.push(params.preparedRunAdmission);
        expect(params.trigger).toBe("event");
        await startEmbeddedTurn(params, "child live switch inference");
        if (params.model === "child") {
          entered.resolve();
          await release.promise;
          const selected = expectDefined(
            await shouldSwitchToLiveModel({
              cfg,
              sessionKey: childScope.sessionKey,
              agentId: childScope.agentId,
              defaultProvider: provider,
              defaultModel: "primary",
              currentProvider: provider,
              currentModel: "child",
              currentAgentRuntime: "openclaw",
            }),
            "persisted live assignment",
          );
          await clearLiveModelSwitchPending({
            cfg,
            ...childScope,
            defaultProvider: provider,
            defaultModel: "primary",
            expectedSelection: selected,
          });
          throw new LiveSessionModelSwitchError(selected);
        }
        if (params.model === targetModel) {
          throw new FailoverError("Synthetic strict model unavailable", {
            reason: "model_not_found",
            provider,
            model: params.model,
          });
        }
        return {
          payloads: [{ text: "completed" }],
          meta: {
            durationMs: 1,
            agentMeta: { sessionId: params.sessionId, provider, model: params.model ?? "backup" },
          },
        };
      });
      const target = await captureSessionEventTargetForHost(
        childScope.agentId,
        childScope.sessionKey,
      );
      const first = enqueueSessionEventForHost("active host completion", {
        ...childScope,
        source: "exec",
        contextKey: "exec:active",
        expectedTarget: target,
        abortSignal: signal,
        deliver: false,
      });
      let fresh: ReturnType<typeof enqueueSessionEventForHost> | undefined;
      try {
        await withinTest(entered.promise, signal);
        const patch = await patchModel(cfg, state, selectedModel, signal, childScope.sessionKey);
        expect(patch, JSON.stringify(patch)).toMatchObject({ ok: true });
        const entry = expectDefined(await readSessionEntryInWorker(childScope), "patched child");
        expect(entry).toMatchObject({
          modelOverride: targetModel,
          modelOverrideSource: "user",
          liveModelSwitchPending: true,
        });
        expect(entry.modelOverrideFallbackOriginModel).toBeUndefined();
        release.resolve();
        const active = await withinTest(first.settled, signal);
        expect.soft(calls).toEqual(["child", targetModel]);
        expect.soft(profiles).toEqual(["fixture:ordinary", selectedProfile]);
        if (selectedModel === "backup") {
          expect(admissions[1]).toBe(admissions[0]);
        }
        expect.soft(active).toMatchObject({ status: "failed" });
        const count = calls.length;
        fresh = enqueueSessionEventForHost("fresh host completion", {
          ...childScope,
          source: "exec",
          contextKey: "exec:fresh",
          expectedTarget: await captureSessionEventTargetForHost(
            childScope.agentId,
            childScope.sessionKey,
          ),
          abortSignal: signal,
          deliver: false,
        });
        expect(await withinTest(fresh.settled, signal)).toMatchObject({ status: "failed" });
        expect(calls.slice(count)).toEqual([targetModel]);
        expect(profiles.slice(count)).toEqual([selectedProfile]);
      } finally {
        release.resolve();
        await Promise.allSettled([first.settled, fresh?.settled]);
        await disposeSessionReadContexts();
      }
    }),
);
