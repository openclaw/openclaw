import http from "node:http";
import type { AddressInfo } from "node:net";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import type { ProviderLocalServiceLease } from "../../agents/provider-local-service-target.js";
import { stopManagedProviderLocalServices } from "../../agents/provider-local-service.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  registerActiveManagedProxyUrl,
  stopActiveManagedProxyRegistration,
} from "../../infra/net/proxy/active-proxy-state.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { decideTurnGrant } from "../operator-admission.js";

const acquire = vi.hoisted(() => vi.fn());
vi.mock("../../agents/provider-local-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/provider-local-service.js")>()),
  createConfiguredProviderLocalServiceAcquirer: () => acquire,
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
// The real preload, watched for when the handler starts it.
vi.mock("../chat-open-preload.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chat-open-preload.js")>();
  return { ...actual, preloadShownChatModel: vi.fn(actual.preloadShownChatModel) };
});

import { preloadShownChatModel } from "../chat-open-preload.js";
import {
  createSessionMutationCatalog,
  startSessionMutationRequest,
} from "./sessions-mutations.native-consent.test-support.js";
import { createSessionMutationTestContext } from "./sessions-mutations.owner.test-support.js";
import { setupSessionMutationState } from "./sessions-mutations.state.test-support.js";
import type { GatewayRequestContext } from "./types.js";

const withState = setupSessionMutationState();
const sessionKey = "agent:main:main";
const preload = vi.mocked(preloadShownChatModel);
const closing = new AbortController().signal;
const catalog: ModelCatalogEntry[] = [
  { provider: "local", id: "qwen", name: "qwen" },
  { provider: "spare", id: "small", name: "small" },
  { provider: "remote", id: "hosted", name: "hosted" },
  { provider: "anthropic", id: "claude-opus-5-5", name: "claude-opus-5-5" },
  { provider: "llamacpp", id: "qwen", name: "qwen" },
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

/** The agent's default is a cloud model; the chat runs a local one only once you choose it. */
function config(defaultModel = "remote/hosted"): OpenClawConfig {
  return {
    agents: { defaults: { model: { primary: defaultModel } } },
    models: {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:18001/v1",
          api: "openai-completions",
          models: [modelRow("qwen")],
          localService: {
            command: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
            healthUrl: "http://127.0.0.1:18001/health",
          },
        },
        remote: {
          baseUrl: "https://models.example.com/v1",
          api: "openai-completions",
          models: [modelRow("hosted")],
        },
        anthropic: {
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          models: [modelRow("claude-opus-5-5")],
        },
      },
    },
  } as OpenClawConfig;
}

/** A host-issued operator role that may use only `allowed`; counts the holds on it. */
function role(...allowed: string[]) {
  const holds = { count: 0 };
  const authority = createAdmittedRunOperatorAuthority({
    canonicalIdentity: null,
    profileId: "limited-operator",
    scopes: ["operator.write"],
    grant: decideTurnGrant(["operator.write"]),
    modelPolicy: {
      models: [],
      allows: (ref) => allowed.includes(`${ref.provider}/${ref.model}`),
    },
    retain: () => {
      holds.count++;
      return () => void holds.count--;
    },
  });
  const release = vi.fn();
  admit.mockReturnValueOnce(Promise.resolve({ authority, release }));
  return { authority, holds, release };
}

/** A second managed local server, for `spare/small`. */
function withSpareServer(cfg: OpenClawConfig): OpenClawConfig {
  cfg.models!.providers!.spare = {
    baseUrl: "http://127.0.0.1:18002/v1",
    api: "openai-completions",
    models: [modelRow("small")],
    localService: {
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      healthUrl: "http://127.0.0.1:18002/health",
    },
  };
  return cfg;
}

/** The config with the Windows app's Local AI router as one more provider. */
function withLocalAi(baseUrl: string): OpenClawConfig {
  const cfg = config();
  cfg.models!.providers!.llamacpp = localAi(baseUrl);
  return cfg;
}

/** The provider entry the Windows app writes for its Local AI router. */
function localAi(baseUrl: string): ModelProviderConfig {
  return { baseUrl, api: "openai-completions", apiKey: "router-key", models: [modelRow("qwen")] };
}

const servers: http.Server[] = [];
/** The app's router, answering every call. */
async function startRouter() {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.end("{}");
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests };
}

async function patch(
  fields: Record<string, unknown>,
  cfg: OpenClawConfig,
  shown: boolean | (() => boolean),
  { key, viewerKey } = { key: sessionKey, viewerKey: sessionKey },
  answered = true,
  signal?: AbortSignal,
) {
  const params = { key, ...fields };
  const isShown = typeof shown === "function" ? shown : () => shown;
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
    sessionViewerPresence: { isViewed: (viewed: string) => isShown() && viewed === viewerKey },
    requestEntryLifetime: { signal: closing },
  } as unknown as GatewayRequestContext;
  const { respond, responses, running } = startSessionMutationRequest("sessions.patch", params, {
    client: null,
    context,
    ...(signal ? { signal } : {}),
  });
  await running;
  expect(expectDefined(responses[0], "patch response")[0]).toBe(answered);
  return respond;
}

const preloadLine = (line: string) =>
  vi.waitFor(() => expect(preloadLog).toHaveBeenCalledWith(`Local model preload ${line}`), {
    timeout: 5_000,
  });

beforeEach(async () => {
  acquire.mockReset();
  acquire.mockResolvedValue({ release: vi.fn() });
  admit.mockReset();
  preload.mockClear();
  preloadLog.mockClear();
});
afterEach(async () => {
  await stopManagedProviderLocalServices();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

it("loads a local model chosen for a chat on screen, once, after answering", () =>
  withState(async () => {
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });

    const respond = await patch({ model: "local/qwen" }, config(), true);

    await preloadLine("finished: local/qwen");
    expect(acquire.mock.calls).toEqual([
      [{ providerId: "local", baseUrl: "http://127.0.0.1:18001/v1" }, closing],
    ]);
    expect(respond.mock.invocationCallOrder[0]).toBeLessThan(preload.mock.invocationCallOrder[0]!);
  }));

it("loads the Windows app's Local AI model chosen for a chat on screen", () =>
  withState(async () => {
    const router = await startRouter();
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });

    await patch({ model: "llamacpp/qwen" }, withLocalAi(router.baseUrl), true);

    await preloadLine("finished: llamacpp/qwen");
    expect(router.requests).toEqual(["GET /health", "POST /models/load", "GET /props?model=qwen"]);
    expect(acquire).not.toHaveBeenCalled();
  }));

it("loads a local model chosen for the global chat on screen", () =>
  withState(async () => {
    const cfg = { ...config(), session: { scope: "global" } } as OpenClawConfig;
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: "global" },
      { sessionId: "s", updatedAt: 1 },
    );

    // Its store key carries no agent; clients show it under the agent's key.
    await patch({ model: "local/qwen" }, cfg, true, {
      key: "global",
      viewerKey: "agent:main:global",
    });

    await preloadLine("finished: local/qwen");
  }));

it("loads the agent's local default when a chat on screen goes back to it", () =>
  withState(async () => {
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId: "s",
        updatedAt: 1,
        providerOverride: "remote",
        modelOverride: "hosted",
        modelOverrideSource: "user",
      },
    );

    await patch({ model: null }, config("local/qwen"), true);

    await preloadLine("finished: local/qwen");
    expect(acquire).toHaveBeenCalledTimes(1);
  }));

it.each([
  { name: "a chat nobody shows", fields: { model: "local/qwen" }, shown: false },
  { name: "a change that leaves the model alone", fields: { label: "Renamed" }, shown: true },
])("loads nothing for $name", ({ fields, shown }) =>
  withState(async () => {
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });

    await patch(fields, config(), shown);
    expect(preload).not.toHaveBeenCalled();

    // The same chat on screen, choosing the local model.
    await patch({ model: "local/qwen" }, config(), true);
    await preloadLine("finished: local/qwen");
    expect([preload.mock.calls.length, acquire.mock.calls.length]).toEqual([1, 1]);
  }),
);

it.each([
  {
    name: "an OpenAI-compatible cloud model",
    model: "remote/hosted",
    cfg: config(),
    line: "skipped: the model has no managed local server",
  },
  {
    name: "an Anthropic model",
    model: "anthropic/claude-opus-5-5",
    cfg: config(),
    line: "skipped: the model has no managed local server",
  },
  {
    // A health check there would fail: the skip line shows nothing was asked of it.
    name: "a llama.cpp model at a host name",
    model: "llamacpp/qwen",
    cfg: withLocalAi("http://localhost:18003/v1"),
    line: "skipped: the model has no managed local server",
  },
  {
    name: "a llama.cpp model on another computer",
    model: "llamacpp/qwen",
    cfg: withLocalAi("http://192.0.2.1:8080/v1"),
    line: "skipped: the model has no managed local server",
  },
  {
    name: "a local model with the setting off",
    model: "local/qwen",
    cfg: {
      ...config(),
      models: {
        ...config().models,
        localModels: { preloadOnChatOpen: { pluggedIn: false, onBattery: false } },
      },
    } as OpenClawConfig,
    line: "skipped: preloadOnChatOpen is off",
  },
])("starts nothing when a chat on screen gets $name", ({ model, cfg, line }) =>
  withState(async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    onTestFinished(() => fetchSpy.mockRestore());
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });

    await patch({ model }, cfg, true);

    await preloadLine(line);
    expect(acquire).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  }),
);

it.each(["proxy", "block"] as const)(
  "starts no server for a chat on screen when the managed proxy's loopbackMode is %s",
  (loopbackMode) =>
    withState(async () => {
      const registration = registerActiveManagedProxyUrl(new URL("http://127.0.0.1:3128"), {
        loopbackMode,
      });
      onTestFinished(() => stopActiveManagedProxyRegistration(registration));
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        { sessionId: "s", updatedAt: 1 },
      );

      await patch({ model: "local/qwen" }, config(), true);

      await preloadLine(`skipped: the managed proxy's loopbackMode is ${loopbackMode}`);
      expect(acquire).not.toHaveBeenCalled();
    }),
);

it("holds the operator role the patch admitted until the preload of its model ends", () =>
  withState(async () => {
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });
    const { authority, holds, release } = role("local/qwen");
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);

    await patch({ model: "local/qwen" }, config(), true);

    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(preload).toHaveBeenCalledWith(expect.objectContaining({ operator: authority }));
    // The patch let its own hold go; the preload keeps the role until it ends.
    expect(release).toHaveBeenCalledTimes(1);
    expect(holds.count).toBe(1);
    started.resolve({ release: vi.fn() });
    await preloadLine("finished: local/qwen");
    await vi.waitFor(() => expect(holds.count).toBe(0));
  }));

it("stops the server start of a model chosen by a caller whose access ends", () =>
  withState(async () => {
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });
    admit.mockImplementationOnce((input) =>
      Promise.resolve({
        authority: createAdmittedRunOperatorAuthority({
          canonicalIdentity: null,
          profileId: "operator",
          scopes: ["operator.write"],
          grant: decideTurnGrant(["operator.write"]),
          signal: (input as { invocationAuthority?: { signal?: AbortSignal } }).invocationAuthority
            ?.signal,
        }),
        release: vi.fn(),
      }),
    );
    const access = new AbortController();
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);

    await patch({ model: "local/qwen" }, config(), true, undefined, true, access.signal);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    const startSignal = expectDefined(acquire.mock.calls[0]?.[1] as AbortSignal, "start signal");
    expect(startSignal.aborted).toBe(false);

    access.abort(new Error("access ended"));

    expect(startSignal.aborted).toBe(true);
    expect(closing.aborted).toBe(false);
    started.resolve({ release: vi.fn() });
    await preloadLine("finished: local/qwen");
  }));

it("stops the server start of a model chosen by a caller with no personal operator role whose access ends", () =>
  withState(async () => {
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });
    const access = new AbortController();
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);

    await patch({ model: "local/qwen" }, config(), true, undefined, true, access.signal);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    expect(preload).toHaveBeenCalledWith(expect.objectContaining({ operator: undefined }));
    const startSignal = expectDefined(acquire.mock.calls[0]?.[1] as AbortSignal, "start signal");
    expect(startSignal.aborted).toBe(false);

    access.abort(new Error("access ended"));

    expect(startSignal.aborted).toBe(true);
    expect(closing.aborted).toBe(false);
    started.resolve({ release: vi.fn() });
    await preloadLine("finished: local/qwen");
  }));

it("loads nothing for a model chosen for a chat that left every screen while its preload waited", () =>
  withState(async () => {
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });
    const cfg = withSpareServer(config());
    let onScreen = true;
    const started = createDeferredCore<ProviderLocalServiceLease>();
    acquire.mockReturnValueOnce(started.promise);
    await patch({ model: "local/qwen" }, cfg, () => onScreen);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1), { timeout: 5_000 });

    // Another model, chosen while the first one's server starts; then the chat is closed.
    await patch({ model: "spare/small" }, cfg, () => onScreen);
    await preloadLine("queued: another preload is running");
    onScreen = false;
    started.resolve({ release: vi.fn() });

    await preloadLine("skipped: the chat is no longer on screen");
    expect(acquire.mock.calls.map(([target]) => target.providerId)).toEqual(["local"]);
  }));

it("loads nothing when the caller's operator role cannot use the chosen model", () =>
  withState(async () => {
    await upsertSessionEntryCore({ agentId: "main", sessionKey }, { sessionId: "s", updatedAt: 1 });
    role("remote/hosted");

    const respond = await patch({ model: "local/qwen" }, config(), true, undefined, false);

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        message: expect.stringContaining("Your operator role cannot use this model"),
      }),
    );
    expect(preload).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
  }));
