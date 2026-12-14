import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

const preload = vi.hoisted(() => vi.fn(async (_chat: unknown) => {}));
vi.mock("../chat-open-preload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../chat-open-preload.js")>()),
  preloadShownChatModel: preload,
}));
// The patch's operator admission: the real one unless a test admits a role of its own.
const admit = vi.hoisted(() => vi.fn((..._args: unknown[]): unknown => undefined));
vi.mock("../operator-run-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../operator-run-authority.js")>();
  return {
    ...actual,
    prepareGatewayOperatorRunAuthority: (
      ...args: Parameters<typeof actual.prepareGatewayOperatorRunAuthority>
    ) =>
      (admit(...args) as
        | ReturnType<typeof actual.prepareGatewayOperatorRunAuthority>
        | undefined) ?? actual.prepareGatewayOperatorRunAuthority(...args),
  };
});

import {
  createSessionMutationCatalog,
  startSessionMutationRequest,
} from "./sessions-mutations.native-consent.test-support.js";
import { createSessionMutationTestContext } from "./sessions-mutations.owner.test-support.js";
import { setupSessionMutationState } from "./sessions-mutations.state.test-support.js";
import type { GatewayRequestContext } from "./types.js";

const withState = setupSessionMutationState();
const sessionKey = "agent:main:main";
const closing = new AbortController().signal;
const catalog: ModelCatalogEntry[] = [
  { provider: "local", id: "qwen", name: "qwen" },
  { provider: "remote", id: "hosted", name: "hosted" },
];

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

function config(defaultModel = "remote/hosted"): OpenClawConfig {
  return {
    agents: { defaults: { model: { primary: defaultModel } } },
    models: {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:18001/v1",
          api: "openai-completions",
          models: [modelRow("qwen")],
        },
        remote: {
          baseUrl: "https://models.example.com/v1",
          api: "openai-completions",
          models: [modelRow("hosted")],
        },
      },
    },
  } as OpenClawConfig;
}

async function patch(
  fields: Record<string, unknown>,
  cfg: OpenClawConfig,
  shown: boolean,
  { key, viewerKey } = { key: sessionKey, viewerKey: sessionKey },
  signal?: AbortSignal,
) {
  const context = {
    ...createSessionMutationTestContext(cfg),
    loadGatewayModelCatalogSnapshot: async () =>
      createSessionMutationCatalog(
        cfg,
        { agentDir: () => "/fixture/agent", workspaceDir: "/fixture/workspace" },
        catalog,
      ),
    getSessionEventSubscriberConnIds: () => new Set(),
    dedupe: new Map(),
    sessionViewerPresence: { isViewed: (viewed: string) => shown && viewed === viewerKey },
    requestEntryLifetime: { signal: closing },
  } as unknown as GatewayRequestContext;
  const { respond, responses, running } = startSessionMutationRequest(
    "sessions.patch",
    { key, ...fields },
    { client: null, context, ...(signal ? { signal } : {}) },
  );
  await running;
  expect(expectDefined(responses[0], "patch response")[0]).toBe(true);
  return respond;
}

async function storeChat(key = sessionKey) {
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey: key },
    {
      sessionId: "s",
      updatedAt: 1,
      providerOverride: "remote",
      modelOverride: "hosted",
      modelOverrideSource: "user",
    },
  );
}

beforeEach(() => {
  admit.mockReset();
  preload.mockClear();
});

it.each([
  { name: "a model chosen for a chat", fields: { model: "local/qwen" }, cfg: config() },
  { name: "a chat going back to the agent's default", fields: { model: null }, cfg: config() },
  {
    name: "a model chosen for the global chat, shown under the agent's key",
    fields: { model: "local/qwen" },
    cfg: { ...config(), session: { scope: "global" } } as OpenClawConfig,
    keys: { key: "global", viewerKey: "agent:main:global" },
  },
])("preloads $name on screen, once, after answering", ({ fields, cfg, keys }) =>
  withState(async () => {
    await storeChat(keys?.key);

    const respond = await patch(fields, cfg, true, keys);

    expect(preload).toHaveBeenCalledTimes(1);
    expect(preload).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "main", sessionKey: keys?.key ?? sessionKey }),
    );
    expect(respond.mock.invocationCallOrder[0]).toBeLessThan(preload.mock.invocationCallOrder[0]!);
  }),
);

it.each([
  { name: "a chat nobody shows", fields: { model: "local/qwen" }, shown: false },
  { name: "a change that leaves the model alone", fields: { label: "Renamed" }, shown: true },
])("preloads nothing for $name", ({ fields, shown }) =>
  withState(async () => {
    await storeChat();

    await patch(fields, config(), shown);

    expect(preload).not.toHaveBeenCalled();
  }),
);

it("hands the preload the operator role the patch admitted and the patch's own signal", () =>
  withState(async () => {
    await storeChat();
    const authority = createTestOperatorAuthority({
      profileId: "patcher",
      scopes: ["operator.write"],
    });
    admit.mockReturnValueOnce(Promise.resolve({ authority, release: vi.fn() }));
    const access = new AbortController();

    await patch({ model: "local/qwen" }, config(), true, undefined, access.signal);

    expect(preload).toHaveBeenCalledWith(
      expect.objectContaining({
        operator: authority,
        signal: closing,
        callerSignal: access.signal,
      }),
    );
  }));
