import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { updateAuthProfileStoreWithLock } from "../agents/auth-profiles/store-runtime.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { FailoverError } from "../agents/failover-error.js";
import { withFullRuntimeReplyConfig } from "../auto-reply/reply/get-reply-fast-path.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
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
  hold = undefined;
  await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
  runEmbeddedAgent.mockImplementation(async ({ provider, model, inputProvenance }) => {
    if (!provider || !model) {
      throw new Error("Missing runner route");
    }
    const isRefresh = inputProvenance?.sourceTool === "progress_card_refresh";
    routes.push(`${provider}/${model}`);
    if (!isRefresh) {
      await hold;
    }
    if (isRefresh ? rejectRefresh : failureReason && provider + "/" + model !== backup) {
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
    result.meta.agentMeta = { ...result.meta.agentMeta, provider, model };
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
async function fallback(reason: typeof failureReason = "model_not_found") {
  failureReason = reason;
  await send();
  await drain();
  expect(routes).toEqual([primary, backup]);
  expect(loadSessionEntry(scope())?.fallbackNotice?.activeModel).toBe(backup);
  routes.length = 0;
}

async function seedAccounts(accounts: string[]) {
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
          store.order = { ...store.order, openai: accounts };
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
  it.each(["healthy", "previous fallback", "new fallback"])(
    "waits for active work: %s",
    async (mode) => {
      const profile = "openai:queue";
      if (mode === "previous fallback") {
        await fallback();
      }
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
    },
  );
  it.each(["model_not_found", "rate_limit"] as const)(
    "keeps Refresh on the backup without changing chat: %s",
    async (reason) => {
      await fallback(reason);
      await refresh();
      const checked = await card();
      expect(checked?.markdown).toBe("Checked");
      rejectRefresh = true;
      await refresh();
      expect(await card()).toEqual(checked);
      rejectRefresh = false;
      await refresh();
      expect(routes).toEqual([backup, backup, backup]);
      routes.length = 0;
      await send();
      await drain();
      expect(routes).toEqual(reason === "rate_limit" ? [backup] : [primary, backup]);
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
      await pick(backup);
      await pick(primary);
    } else {
      await pick(backup);
    }
    await refresh();
    expect(routes).toEqual([model]);
    expect(loadSessionEntry(scope())?.liveModelSwitchPending).toBe(true);
  });
  it.each([true, false])(
    "preserves the automatic override without probing (recorded origin=%s)",
    async (recorded) => {
      await fallback();
      const pin = {
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: "auto" as const,
        ...(recorded
          ? {
              modelOverrideFallbackOriginProvider: "anthropic",
              modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
            }
          : {}),
      };
      await patchSessionEntryCore(scope(), () => pin);
      await refresh();
      await refresh();
      expect(routes).toEqual([backup, backup]);
      expect(loadSessionEntry(scope())).toMatchObject(pin);
    },
  );
  it("refuses a removed fallback", async () => {
    await fallback();
    testState.agentConfig = { model: { primary, fallbacks: [] } };
    await prepareGatewayReplyRuntimeForTest({ force: true });
    const key = randomUUID();
    expect((await click(key))?.[0]).toBe(true);
    await drain();
    expect((await click(key))?.[2]?.details).toMatchObject({
      code: "PROGRESS_CARD_REFRESH_TERMINAL",
    });
    await drain();
    expect(routes).toEqual([]);
    expect((await card())?.markdown).toBe("Waiting");
  });
});
