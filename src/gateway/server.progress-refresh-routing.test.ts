import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { updateAuthProfileStoreWithLock } from "../agents/auth-profiles/store-runtime.js";
import { resolveEmbeddedRunModelSetup } from "../agents/embedded-agent-runner/run/model-setup.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { FailoverError } from "../agents/failover-error.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import { getPreparedModelRuntimeSnapshot } from "../agents/prepared-model-runtime.js";
import { suspendSession } from "../agents/session-suspension.js";
import { createMemoryFlushPlan } from "../auto-reply/reply/agent-runner-memory.test-support.js";
import { withFullRuntimeReplyConfig } from "../auto-reply/reply/get-reply-fast-path.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import {
  getGlobalHookRunner,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import type { PluginHookAgentContext } from "../plugins/hook-types.js";
import { getCurrentSessionControllerOwner } from "../sessions/session-controller.context.js";
import { getExistingSessionControllerMailbox } from "../sessions/session-controller.mailbox.js";
import { markOriginalSourceReplyDelivered } from "../sessions/session-controller.original-reply.js";
import { resetSessionControllerStateForTest } from "../sessions/session-lifecycle-admission.test-support.js";
import { progressCardStore } from "./progress-card-store.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./server-methods/types.js";
import { goalAgentResult } from "./server.chat-goal.test-support.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import {
  gatewayReplyMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { releaseGatewaySessionStoreFixture } from "./test/server-sessions-resources.test-helpers.js";

const runEmbeddedAgent = vi.spyOn(embeddedAgent, "runEmbeddedAgent");
installGatewayTestHooks({ scope: "suite" });
const dirs = createTempDirTracker();
const sessionKey = "agent:main:main";
let sessionId: string;
const primary = "anthropic/claude-sonnet-4-6";
const backup = "openai/gpt-4o";
const arcee = "arcee/trinity-large-preview";
const client: GatewayClient = {
  connId: "refresh-ui",
  connect: gatewayConnect(["operator.read", "operator.write", "operator.admin"]),
};
let context: GatewayRequestContext;
let storePath: string;
const scope = () => ({ agentId: "main", sessionKey, sessionId, storePath });
const routes: string[] = [];
let failureReason: "model_not_found" | "rate_limit" | undefined;
let rejectRefresh: boolean;
let requestCheckpoint: boolean;
let hold: Promise<void> | undefined;
const card = () => progressCardStore.get(sessionKey, "main");
beforeEach(async () => {
  sessionId = randomUUID();
  failureReason = undefined;
  storePath = path.join(dirs.make("openclaw-refresh-routing-"), "sessions.json");
  testState.sessionStorePath = storePath;
  testState.agentConfig = { model: { primary, fallbacks: [backup] } };
  await writeSessionStore({
    entries: { main: { sessionId, updatedAt: Date.now(), status: "done" } },
  });
  await prepareGatewayReplyRuntimeForTest({ force: true });
  context = createDirectChatContext({
    loadGatewayModelCatalog: async () => [
      { provider: "anthropic", id: "claude-sonnet-4-6", name: "Primary" },
      { provider: "openai", id: "gpt-4.1-mini", name: "Pinned" },
      { provider: "openai", id: "gpt-4o", name: "Backup" },
    ],
  });
  context.resolveGatewayContext = () => context;
  gatewayReplyMock.mockImplementation((ctx, opts, cfg) =>
    getReplyFromConfig(ctx, opts, withFullRuntimeReplyConfig(cfg ?? getRuntimeConfig())),
  );
  routes.length = 0;
  rejectRefresh = false;
  requestCheckpoint = false;
  hold = undefined;
  await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
  runEmbeddedAgent.mockImplementation(async (run) => {
    const { inputProvenance, authProfileId, resolvedModelSelection } = run;
    const provider = resolvedModelSelection?.provider ?? run.provider;
    const model = resolvedModelSelection?.modelId ?? run.model;
    if (!provider || !model) {
      throw new Error("Missing runner route");
    }
    const isRefresh = inputProvenance?.sourceTool === "progress_card_refresh";
    routes.push(`${provider}/${model}`);
    if (run.trigger === "memory") {
      const resolved = new Error("stop after hook resolution");
      await expect(
        resolveEmbeddedRunModelSetup({
          assertCurrent: () => run.abortSignal?.throwIfAborted(),
          runParams: run,
          provider,
          modelId: model,
          agentDir: run.agentDir ?? run.workspaceDir,
          workspaceDir: run.workspaceDir,
          globalLane: "main",
          hookRunner: getGlobalHookRunner(),
          hookContext: { trigger: run.trigger, runId: run.runId },
          onHooksResolved: () => {
            throw resolved;
          },
        }),
      ).rejects.toBe(resolved);
      routes.push("hooks resolved");
      return goalAgentResult(run.sessionId, "NO_REPLY");
    }
    if (requestCheckpoint) {
      await run.beforeRecoveryCompaction?.({
        sessionId: run.sessionId,
        provider,
        model,
        authProfileId,
        authProfileIdSource: "user",
        contextTokenBudget: 100_000,
      });
    }
    if (!isRefresh) {
      await hold;
    }
    const answered =
      [backup, arcee].includes(provider + "/" + model) && authProfileId !== "openai:primary";
    if ((isRefresh && rejectRefresh) || (failureReason && !answered)) {
      throw new FailoverError("Unavailable", {
        reason: failureReason ?? "model_not_found",
        provider,
        model,
      });
    }
    if (isRefresh) {
      await progressCardStore.put(sessionKey, { markdown: "Checked" }, "main");
      markOriginalSourceReplyDelivered(getCurrentSessionControllerOwner()!);
    }
    const result = goalAgentResult(sessionId, isRefresh ? "NO_REPLY" : "Done");
    result.meta.agentMeta = {
      ...result.meta.agentMeta,
      provider,
      model: provider === "arcee" ? "arcee-ai/trinity-large-preview" : model,
    };
    return result;
  });
});
afterEach(async () => {
  await drain();
  resetSessionControllerStateForTest();
  for (const dir of dirs.dirs) {
    await releaseGatewaySessionStoreFixture(dir);
  }
  dirs.cleanup();
  gatewayReplyMock.mockReset();
  runEmbeddedAgent.mockReset();
}, 31_000);
async function rpc(
  method: "sessions.patch" | "chat.send" | "progressCard.refresh",
  params: Record<string, unknown>,
) {
  const respond = vi.fn<RespondFn>();
  await handleGatewayRequest({
    req: { type: "req", id: "refresh-routing-rpc", method, params },
    context,
    client,
    respond,
    isWebchatConnect: () => true,
  });
  return respond.mock.calls[0];
}
async function drain() {
  expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
}
const send = () =>
  rpc("chat.send", { sessionKey, message: "Continue", idempotencyKey: randomUUID() });
const click = (idempotencyKey = randomUUID()) =>
  rpc("progressCard.refresh", { sessionKey, idempotencyKey });
async function refresh() {
  expect((await click())?.[0]).toBe(true);
  await drain();
}
async function pick(model: string) {
  expect((await rpc("sessions.patch", { key: sessionKey, model }))?.[0]).toBe(true);
}
async function fallback(
  reason: typeof failureReason = "model_not_found",
  listed = backup,
  reported = listed,
) {
  failureReason = reason;
  await send();
  await drain();
  expect(routes).toEqual([primary, listed]);
  expect(loadSessionEntry(scope())?.fallbackNotice?.activeModel).toBe(reported);
  routes.length = 0;
}

async function seedAccounts(accounts: string[], order = accounts) {
  const seed = (enabled: boolean) =>
    updateAuthProfileStoreWithLock({
      agentDir: resolveAgentDir(getRuntimeConfig(), "main"),
      updater(store) {
        for (const id of accounts) {
          if (enabled) {
            store.profiles[id] = { type: "api_key", provider: "openai", key: "synthetic-" + id };
          } else {
            delete store.profiles[id];
          }
        }
        if (enabled) {
          store.order = { ...store.order, openai: order };
        } else if (store.order) {
          delete store.order.openai;
        }
        return true;
      },
    });
  await seed(true);
  onTestFinished(async () => {
    await seed(false);
  });
}

describe("progress card model selection", () => {
  it.each(["healthy", "new fallback"])("waits for active work: %s", async (mode) => {
    const profile = "openai:queue";
    if (mode === "new fallback") {
      failureReason = "model_not_found";
      await seedAccounts([profile]);
      testState.agentConfig = { model: { primary, fallbacks: [backup + "@" + profile] } };
      await prepareGatewayReplyRuntimeForTest({ force: true });
    }
    const release = Promise.withResolvers<void>();
    hold = release.promise;
    try {
      await send();
      await vi.waitFor(() => expect(routes).toEqual([primary]), { timeout: 15000 });
      expect((await click())?.[0]).toBe(true);
      await vi.waitFor(
        () =>
          expect(
            getExistingSessionControllerMailbox(sessionKey)?.entries.some(
              (e) => e.phase === "waiting",
            ),
          ).toBeTruthy(),
        { timeout: 10000 },
      );
      expect(routes).toEqual([primary]);
    } finally {
      release.resolve();
    }
    await drain();
    expect(routes).toEqual(failureReason ? [primary, backup, backup] : [primary, primary]);
    if (mode === "new fallback") {
      expect(runEmbeddedAgent.mock.calls.at(-1)?.[0].authProfileId).toBe(profile);
    }
    expect((await card())?.markdown).toBe("Checked");
  });
  it.each([
    ["model_not_found", backup, backup],
    ["rate_limit", backup, backup],
    ["model_not_found", arcee, "arcee/arcee-ai/trinity-large-preview"],
  ] as const)(
    "keeps Refresh on the backup without changing chat: %s (%s)",
    async (reason, listed, reported) => {
      if (listed === arcee) {
        vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "0");
        vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
      }
      testState.agentConfig = { model: { primary, fallbacks: [listed, "openai/gpt-4.1-mini"] } };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      await fallback(reason, listed, reported);
      await refresh();
      expect(routes).toEqual([listed]);
      const checked = await card();
      expect(checked?.markdown).toBe("Checked");
      rejectRefresh = true;
      await refresh();
      expect(routes).toEqual([listed, listed]);
      expect(await card()).toEqual(checked);
      rejectRefresh = false;
      await refresh();
      expect(routes).toEqual([listed, listed, listed]);
      routes.length = 0;
      await send();
      await drain();
      expect(routes).toEqual(reason === "rate_limit" ? [listed] : [primary, listed]);
    },
  );
  it.each(["", "@openai:personal"])(
    "keeps the same-provider chat account on Refresh (%s)",
    async (suffix) => {
      const origin = "openai/gpt-4.1-mini";
      await seedAccounts(["openai:personal", "openai:work"]);
      testState.agentConfig = {
        model: { primary: origin + "@openai:work", fallbacks: [backup + suffix] },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      failureReason = "model_not_found";
      await send();
      await drain();
      expect(routes).toEqual([origin, backup]);
      const account = runEmbeddedAgent.mock.calls.at(-1)?.[0].authProfileId;
      expect(account).toBe("openai:work");
      await refresh();
      expect(routes).toEqual([origin, backup, backup]);
      expect(runEmbeddedAgent.mock.calls.at(-1)?.[0].authProfileId).toBe(account);
    },
  );
  it.each(["user", "auto"] as const)(
    "preserves a saved %s account through Refresh",
    async (source) => {
      const origin = "openai/gpt-4.1-mini";
      await seedAccounts(["openai:work", "openai:personal"]);
      testState.agentConfig = {
        model: { primary: origin + "@openai:work", fallbacks: [backup + "@openai:work"] },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      await patchSessionEntryCore(scope(), () => ({
        authProfileOverride: "openai:personal",
        authProfileOverrideSource: source,
        ...(source === "auto"
          ? {
              providerOverride: "openai",
              modelOverride: "gpt-4o",
              modelOverrideSource: "auto" as const,
              modelOverrideFallbackOriginProvider: "openai",
              modelOverrideFallbackOriginModel: "gpt-4.1",
            }
          : {}),
      }));
      failureReason = "model_not_found";
      await send();
      await drain();
      expect(routes).toEqual(source === "auto" ? [backup] : [origin, backup]);
      expect(runEmbeddedAgent.mock.calls.at(-1)?.[0].authProfileId).toBe("openai:personal");
      routes.length = 0;
      await refresh();
      expect(routes).toEqual([backup]);
      expect(runEmbeddedAgent.mock.calls.at(-1)?.[0].authProfileId).toBe("openai:personal");
    },
  );
  const chatCases = ["chat", "locked chat"];
  it.each(["model only", "backup answered", "failing with fallbacks", "locked", ...chatCases])(
    "Refresh model hook: %s",
    async (mode) => {
      const account = "openai:work";
      await seedAccounts(["openai:personal", account]);
      const origin = "openai/gpt-4.1";
      const redirected = "openai/gpt-4.1-mini";
      const answered = mode === "backup answered";
      testState.agentConfig = { model: { primary: origin + "@" + account, fallbacks: [backup] } };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      const chat = chatCases.includes(mode);
      const locked = mode === "locked" || mode === "locked chat";
      if (locked) {
        await patchSessionEntryCore(scope(), () => ({ modelSelectionLocked: true }));
      }
      rejectRefresh = mode === "failing with fallbacks";
      const handler = vi.fn((_event: unknown, ctx: PluginHookAgentContext) =>
        ctx.trigger === "memory"
          ? { providerOverride: "anthropic", modelOverride: "claude-sonnet-4-6" }
          : {
              modelOverride: "gpt-4.1-mini",
              ...(rejectRefresh || answered ? { fallbacksOverride: [backup] } : {}),
            },
      );
      const config = getRuntimeConfig();
      const registry = getPreparedModelRuntimeSnapshot({
        config,
        agentId: "main",
        agentDir: resolveAgentDir(config, "main"),
      })?.pluginRegistry;
      assert(registry);
      const index = registry.typedHooks.length;
      registry.typedHooks.push({
        pluginId: "routing",
        hookName: "before_model_resolve",
        source: "test",
        handler,
      });
      initializeGlobalHookRunner(registry);
      onTestFinished(() => {
        registry.typedHooks.splice(index, 1);
        resetGlobalHookRunner();
      });
      const expected = answered ? backup : redirected;
      if (answered || mode === "model only") {
        failureReason = answered ? "model_not_found" : undefined;
        await send();
        await drain();
        expect(routes.splice(0)).toEqual(answered ? [redirected, backup] : [redirected]);
        expect(loadSessionEntry(scope())?.fallbackNotice).toMatchObject({
          selectedModel: origin,
          activeModel: expected,
        });
        handler.mockClear();
      }
      requestCheckpoint = chat || answered || mode === "model only";
      const route = locked ? origin : expected;
      if (requestCheckpoint) {
        const memoryIndex = registry.memoryCapabilities.length;
        registry.memoryCapabilities.push({
          pluginId: "memory-core",
          capability: { flushPlanResolver: createMemoryFlushPlan },
        });
        onTestFinished(() => {
          registry.memoryCapabilities.splice(memoryIndex, 1);
        });
      }
      const call = runEmbeddedAgent.mock.calls.length;
      if (chat) {
        await send();
        await drain();
      } else {
        await refresh();
        expect((await card())?.markdown).toBe(rejectRefresh ? "Waiting" : "Checked");
      }
      expect(runEmbeddedAgent.mock.calls[call]?.[0].authProfileId).toBe(account);
      expect(routes).toEqual(
        requestCheckpoint ? [route, mode === "chat" ? primary : route, "hooks resolved"] : [route],
      );
      expect(handler).toHaveBeenCalledTimes(locked || answered ? 0 : chat ? 2 : 1);
    },
  );
  it("never tries a backup when Refresh fails on the primary", async () => {
    rejectRefresh = true;
    await refresh();
    expect(routes).toEqual([primary]);
  });
  it.each([false, true])(
    "respects the configured default outside the allowlist (fallback=%s)",
    async (failed) => {
      testState.agentConfig = {
        model: { primary, fallbacks: [backup] },
        modelPolicy: { allow: [backup] },
      };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      if (failed) {
        await fallback();
      } else {
        await send();
        await drain();
        expect(routes).toEqual([primary]);
        routes.length = 0;
      }
      await refresh();
      expect(routes).toEqual([failed ? backup : primary]);
    },
  );
  it("keeps the sticky account when the fallback uses the same model", async () => {
    await seedAccounts(["openai:primary", "openai:backup"], ["openai:primary"]);
    testState.agentConfig = { model: { primary: backup, fallbacks: [backup + "@openai:backup"] } };
    await prepareGatewayReplyRuntimeForTest({ force: true });
    failureReason = "rate_limit";
    await send();
    await drain();
    const accounts = () => runEmbeddedAgent.mock.calls.map(([run]) => run.authProfileId);
    expect(accounts()).toEqual(["openai:primary", "openai:backup"]);
    const winner = accounts().at(-1);
    await refresh();
    expect(accounts()).toEqual(["openai:primary", winner, winner]);
  });
  it("does not suspend the chat when Refresh is refused in cooldown", async () => {
    await seedAccounts(["openai:only"]);
    testState.agentConfig = { model: { primary: backup, fallbacks: [primary] } };
    await prepareGatewayReplyRuntimeForTest({ force: true });
    await updateAuthProfileStoreWithLock({
      agentDir: resolveAgentDir(getRuntimeConfig(), "main"),
      updater(store) {
        store.usageStats = {
          ...store.usageStats,
          "openai:only": {
            cooldownUntil: Date.now() + 600_000,
            cooldownReason: "rate_limit",
            errorCount: 1,
          },
        };
        return true;
      },
    });
    rejectRefresh = true;
    await refresh();
    await refresh();
    await suspendSession({
      cfg: undefined,
      sessionId: "queue-barrier",
      reason: "manual",
      failedProvider: "openai",
      failedModel: "gpt-4o",
    });
    expect(routes).toEqual([backup]);
    expect(loadSessionEntry(scope())?.quotaSuspension).toBeUndefined();
  });
  const limited = ["role default", "forbidden pick", "role fallback", "locked chat"];
  it.each([
    "notice",
    "pending",
    "answered primary",
    "denied origin",
    "denied fallback",
    ...limited,
  ])("respects operator model limits: %s", async (state) => {
    const other = "openai/gpt-4.1-mini";
    const roleFallback = state === "role fallback";
    if (roleFallback) {
      testState.agentConfig = { model: { primary, fallbacks: [other, backup] } };
      await prepareGatewayReplyRuntimeForTest({ force: true });
    } else if (state === "answered primary") {
      await send();
      await drain();
      expect(routes).toEqual([primary]);
      routes.length = 0;
    } else if (state === "notice" || state === "denied fallback") {
      await fallback();
    } else if (!limited.includes(state)) {
      await pick(backup);
      if (state === "pending") {
        await pick(primary);
      }
    }
    const allowPrimary = state === "denied origin" || state === "denied fallback";
    if (!allowPrimary) {
      expect(loadSessionEntry(scope())?.modelOverride).toBeUndefined();
    }
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "limited-operator",
      scopes: ["operator.read", "operator.write"],
      modelPolicy: prepareOperatorModelPolicy({
        cfg: getRuntimeConfig(),
        policy: { allow: roleFallback ? [other, backup] : [allowPrimary ? primary : backup] },
      }),
    });
    gatewayReplyMock.mockImplementation((ctx, opts, cfg) =>
      getReplyFromConfig(
        ctx,
        { ...opts, operatorAuthority },
        withFullRuntimeReplyConfig(cfg ?? getRuntimeConfig()),
      ),
    );
    if (limited.includes(state)) {
      if (state === "forbidden pick") {
        await pick(other);
      }
      if (roleFallback) {
        failureReason = "model_not_found";
      }
      await send();
      await drain();
      expect(routes.splice(0)).toEqual(roleFallback ? [other, backup] : [backup]);
      if (state === "locked chat") {
        await patchSessionEntryCore(scope(), () => ({ modelSelectionLocked: true }));
      }
    }
    await refresh();
    const allowed = state === "notice" || (limited.includes(state) && state !== "locked chat");
    expect(routes).toEqual(allowed ? [backup] : []);
  });
  it("uses the primary after chat recovers", async () => {
    await fallback();
    failureReason = undefined;
    await send();
    await drain();
    await refresh();
    expect(routes).toEqual([primary, primary]);
  });
  it.each([backup, primary])("keeps a new pick pending: %s", async (model) => {
    if (model === primary) {
      await fallback("rate_limit");
      failureReason = undefined;
    }
    await pick(model);
    await refresh();
    expect(loadSessionEntry(scope())?.liveModelSwitchPending).toBe(true);
    const refreshed = routes.splice(0);
    await send();
    await drain();
    expect(routes).toEqual([backup]);
    expect(refreshed).toEqual(routes);
  });
  it.each([true, false])(
    "preserves the automatic override without probing (recorded origin=%s)",
    async (recorded) => {
      const origin = "openai/gpt-4.1-mini";
      await seedAccounts(["openai:personal", "openai:work"]);
      testState.agentConfig = { model: { primary: origin, fallbacks: [] } };
      await prepareGatewayReplyRuntimeForTest({ force: true });
      const pin = {
        authProfileOverride: "openai:work",
        authProfileOverrideSource: "user" as const,
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: "auto" as const,
        ...(recorded
          ? {
              modelOverrideFallbackOriginProvider: "openai",
              modelOverrideFallbackOriginModel: "gpt-4.1-mini",
            }
          : {}),
      };
      await patchSessionEntryCore(scope(), () => pin);
      await refresh();
      await refresh();
      expect(loadSessionEntry(scope())).toMatchObject(pin);
      if (recorded) {
        expect(routes).toEqual([backup, backup]);
        return;
      }
      const refreshed = routes.splice(0);
      const accounts = runEmbeddedAgent.mock.calls.map(([run]) => run.authProfileId);
      await send();
      await drain();
      expect(routes).toEqual([origin]);
      const account = runEmbeddedAgent.mock.calls.at(-1)?.[0].authProfileId;
      expect(account).toBe(pin.authProfileOverride);
      expect(accounts).toEqual([account, account]);
      expect(refreshed).toEqual([routes[0], routes[0]]);
    },
  );
  it("starts on the primary after a fallback is removed", async () => {
    await fallback();
    failureReason = undefined;
    testState.agentConfig = { model: { primary, fallbacks: [] } };
    await prepareGatewayReplyRuntimeForTest({ force: true });
    await refresh();
    expect(routes).toEqual([primary]);
    expect((await card())?.markdown).toBe("Checked");
  });
});
