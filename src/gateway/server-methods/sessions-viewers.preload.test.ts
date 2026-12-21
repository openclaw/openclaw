import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { ProviderLocalServiceLease } from "../../agents/provider-local-service-target.js";
import type { SessionEntry } from "../../config/sessions.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as profileReader from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";

const acquire = vi.hoisted(() => vi.fn());
vi.mock("../../agents/provider-local-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/provider-local-service.js")>()),
  createConfiguredProviderLocalServiceAcquirer: () => acquire,
}));
const preloadLog = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "gateway/local-model-preload"
        ? { ...logger, debug: preloadLog }
        : logger;
    },
  };
});
const warm = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../chat-open-warmup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat-open-warmup.js")>()),
  warmShownNewChat: warm,
}));
vi.mock("../operator-run-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../operator-run-authority.js")>();
  return {
    ...actual,
    prepareGatewayOperatorRunAuthority: vi.fn(actual.prepareGatewayOperatorRunAuthority),
  };
});

import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { callAgentHandler } from "./agents-mutate.test-support.js";
import { setupSessionMutationState } from "./sessions-mutations.state.test-support.js";
import { sessionSubscriptionHandlers } from "./sessions-subscriptions.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

const withState = setupSessionMutationState();
const admit = vi.mocked(prepareGatewayOperatorRunAuthority);
let profileId: string;
let releaseProfileCatalog: (() => void) | undefined;

function modelRow(id: string) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 2_048,
  };
}

const CONFIG = {
  agents: { entries: { main: {} }, defaults: { model: { primary: "local/big" } } },
  models: {
    providers: {
      local: {
        baseUrl: "http://127.0.0.1:18001/v1",
        api: "openai-completions",
        models: [modelRow("big")],
        localService: {
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
          healthUrl: "http://127.0.0.1:18001/health",
        },
      },
      spare: {
        baseUrl: "http://127.0.0.1:18002/v1",
        api: "openai-completions",
        models: [modelRow("small")],
        localService: {
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000)"],
          healthUrl: "http://127.0.0.1:18002/health",
        },
      },
    },
  },
} as OpenClawConfig;

function newChatPage(
  extra: Partial<GatewayRequestContext> = {},
  client: GatewayClient | null = {
    connId: "conn-page",
    connect: gatewayConnect(["operator.write"]),
    authenticatedUserProfile: gatewayProfile(profileId, "Preload Page Person"),
  },
) {
  const context = {
    getRuntimeConfig: () => CONFIG,
    isConnectionActive: () => true,
    requestEntryLifetime: { signal: new AbortController().signal },
    ...extra,
  } as unknown as GatewayRequestContext;
  const handler = expectDefined(sessionSubscriptionHandlers["sessions.newChat.shown"], "handler");
  return (params: Record<string, unknown> = {}) =>
    callAgentHandler(
      handler,
      "sessions.newChat.shown",
      { agentId: "main", ...params },
      { context, client },
    );
}

async function showBehindAStartingServer() {
  const show = newChatPage();
  const started = createDeferredCore<ProviderLocalServiceLease>();
  acquire.mockReturnValueOnce(started.promise);
  await show();
  await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  return { show, started };
}

const preloadLine = (line: string) =>
  vi.waitFor(() => expect(preloadLog).toHaveBeenCalledWith(`Local model preload ${line}`), {
    timeout: 5_000,
  });

beforeAll(async () => {
  profileId = ensureProfileForEmail("preload-page@example.test").id;
  releaseProfileCatalog = (await profileReader.prepareUserProfileCatalog()).release;
});
afterAll(() => {
  releaseProfileCatalog?.();
});
beforeEach(() => {
  acquire.mockReset();
  acquire.mockResolvedValue({ release: vi.fn() });
  preloadLog.mockClear();
  warm.mockClear();
});

describe("a New chat page queued behind another preload", () => {
  it("starts nothing when it left the screen while it waited, and lets its role go", () =>
    withState(async () => {
      const { show, started } = await showBehindAStartingServer();
      const holds = { count: 0 };
      const authority = createTestOperatorAuthority({
        profileId: "preload-page",
        scopes: ["operator.write"],
        retain: () => {
          holds.count++;
          return () => void holds.count--;
        },
      });
      admit.mockResolvedValueOnce({ authority, release: vi.fn() });
      await show({ model: "spare/small" });
      await preloadLine("queued: another preload is running");
      expect(holds.count).toBe(1);

      expect(expectDefined((await show({ shown: false })).mock.calls[0], "answer")[0]).toBe(true);
      started.resolve({ release: vi.fn() });

      await preloadLine("skipped: the New chat page is no longer on screen");
      expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local"]);
      expect(holds.count).toBe(0);
    }));

  it("loads its model when it is shown again before the preload ahead of it ends", () =>
    withState(async () => {
      const { show, started } = await showBehindAStartingServer();
      await show({ model: "spare/small" });
      await preloadLine("queued: another preload is running");
      await show({ shown: false });
      await show({ model: "spare/small" });
      started.resolve({ release: vi.fn() });

      await preloadLine("finished: spare/small");
      expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local", "spare"]);
    }));
});

describe("sessions.newChat.shown prompt warm-up", () => {
  it.each([
    { name: "a page with a client", warms: true },
    { name: "a local embedded Gateway", extra: { localEmbedded: true as const }, warms: false },
    { name: "a call with no client", client: null, warms: false },
  ])("warms once after the preload only for $name", ({ extra, client, warms }) =>
    withState(async () => {
      const authority = createTestOperatorAuthority({ profileId, scopes: ["operator.write"] });
      admit.mockResolvedValueOnce({ authority, release: vi.fn() });
      const show = newChatPage(extra, client);
      const page = {
        permissionMode: "read-only",
        toolOverrides: { webSearch: false },
        incognito: true,
      };

      await show({ model: "spare/small", thinkingLevel: "Ultrathink", ...page });

      await preloadLine("finished: spare/small");
      expect(warm.mock.calls).toEqual(
        warms
          ? [
              [
                {
                  provider: "spare",
                  model: "small",
                  context: expect.anything(),
                  agentId: "main",
                  client: expect.objectContaining({ connId: "conn-page" }),
                  operator: authority,
                  page: { thinkLevel: "high", ...page },
                },
              ],
            ]
          : [],
      );
    }),
  );
});

describe.each(["sessions.viewers.set", "sessions.viewers.focused"] as const)(
  "%s from a caller whose role cannot read another person's chat",
  (method) => {
    it("preloads the caller's own chat and not the other person's", () =>
      withState(async () => {
        const chat = (key: string, owner: string, entry: Partial<SessionEntry> = {}) =>
          upsertSessionEntryCore(
            { agentId: "main", sessionKey: key },
            {
              sessionId: key,
              updatedAt: 1,
              createdActor: { type: "human", id: owner, source: "profile" },
              ...entry,
            },
          );
        const [hidden, own] = ["agent:main:dm:other-person", "agent:main:dm:own"];
        // The other person's chat picked another local model, so its preload would show.
        await chat(hidden, "other-person", {
          providerOverride: "spare",
          modelOverride: "small",
          modelOverrideSource: "user",
        });
        await chat(own, profileId);
        const writer = { agents: "*", scopes: ["operator.write"], sessions: { others: "none" } };
        const cfg = { ...CONFIG, gateway: { roles: { default: "w", definitions: { w: writer } } } };
        const show = (_connId: string, keys: string[], onShown: (keys: string[]) => void) => {
          onShown(keys);
          return keys;
        };
        const context = {
          getRuntimeConfig: () => cfg,
          isConnectionActive: () => true,
          requestEntryLifetime: { signal: new AbortController().signal },
          sessionViewerPresence: { replace: show, isViewedBy: () => true },
        } as unknown as GatewayRequestContext;
        const client: GatewayClient = {
          connId: "conn-viewer",
          connect: gatewayConnect(["operator.write"]),
          authenticatedUserProfile: gatewayProfile(profileId, "Preload Page Person"),
        };
        const handler = expectDefined(sessionSubscriptionHandlers[method], method);

        await callAgentHandler(
          handler,
          method,
          { sessionKeys: [hidden, own] },
          { context, client },
        );

        await preloadLine("finished: local/big");
        expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local"]);
        expect(warm).not.toHaveBeenCalled();
      }));
  },
);
