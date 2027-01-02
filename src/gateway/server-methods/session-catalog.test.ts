import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import {
  GATEWAY_STARTUP_RETRY_AFTER_MS,
  gatewayStartupUnavailableDetails,
} from "../../../packages/gateway-protocol/src/startup-unavailable.js";
import { GatewayShellError } from "../../agents/workspace-write-scope.js";
import { getShellPathFromLoginShell } from "../../infra/shell-env.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { expectNoCalls } from "../../test-utils/mock-call-assertions.js";
import { withMockedPlatform } from "../../test-utils/vitest-spies.js";
import { STARTUP_UNAVAILABLE_GATEWAY_METHODS } from "../methods/core-method-policy.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { expectRpcError } from "./rpc-response.test-support.js";
import {
  catalogHost,
  catalogProvider as provider,
  catalogSession,
  expectCatalog,
  expectCatalogHost,
  expectCatalogs,
} from "./session-catalog.fixtures.test-support.js";
import {
  bindPluginRegistryRuntime,
  call,
  conversationBindingMocks,
  hoisted,
  resetSessionCatalogTestState,
  resolveRegisteredCatalogCreateTarget,
  sessionCatalogHandlers,
  setSessionCatalogEntries,
  startCall,
  type PluginRegistry,
} from "./session-catalog.test-helpers.js";

const { default: sessionSharePlugin } = await loadBundledPluginFacade<{
  default: { register: (api: OpenClawPluginApi) => void };
}>({ pluginId: "session-share", artifactBasename: "index.js" });

function useCatalogs(...catalogs: ReturnType<typeof provider>[]) {
  hoisted.activeRegistry.sessionCatalogs = catalogs.map((catalog) => ({ provider: catalog }));
}
const listCatalogs = (params: unknown = {}, config: Record<string, unknown> = {}) =>
  call("sessions.catalog.list", params, config);
function expectCreateCapability(respond: unknown) {
  expectCatalog(respond, {
    capabilities: expect.objectContaining({ createSession: { model: createTarget.model } }),
  });
}
function expectInvalidRequest(respond: unknown, message: string) {
  expect(respond).toHaveBeenCalledWith(false, undefined, {
    code: ErrorCodes.INVALID_REQUEST,
    message,
  });
}
function hostEvent(sessions: unknown[]) {
  return expect.objectContaining({
    catalog: expect.objectContaining({ hosts: [expect.objectContaining({ sessions })] }),
  });
}
const noActions = { continueSession: false, archive: false };
const createTarget = { model: "anthropic/claude-opus-4-8", agentRuntime: "claude-cli" };
function useCreationTarget(
  resolveCreateSession: ReturnType<typeof provider>["resolveCreateSession"],
) {
  hoisted.activeRegistry.sessionCatalogs = [
    { pluginId: "anthropic", provider: provider("claude", { resolveCreateSession }) },
  ];
}

describe("session catalog Gateway methods", () => {
  beforeEach(resetSessionCatalogTestState);

  it("prepares the login-shell PATH before synchronous catalog availability checks", () =>
    withMockedPlatform("linux", async () => {
      const started = createDeferredCore();
      let finishProbe: (() => void) | undefined;
      type ShellProcess = childProcess.ChildProcessByStdio<null, PassThrough, PassThrough>;
      type ShellSpawnOptions = childProcess.SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe">;
      const asyncExec = vi.fn<
        (command: string, args: readonly string[], options: ShellSpawnOptions) => ShellProcess
      >(() => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const stdio: ShellProcess["stdio"] = [null, stdout, stderr, null, null];
        const kill: ShellProcess["kill"] = vi.fn(() => true);
        const child = Object.assign(new EventEmitter(), {
          stdin: null,
          stdout,
          stderr,
          stdio,
          killed: false,
          connected: false,
          exitCode: null as ShellProcess["exitCode"],
          signalCode: null as ShellProcess["signalCode"],
          kill,
        }) as ShellProcess;
        finishProbe = () => {
          child.stdout?.emit("data", Buffer.from("\0PATH=/catalog/bin\0"));
          child.emit("close", 0, null);
        };
        started.resolve();
        return child;
      });
      const syncExec = vi.fn<typeof childProcess.execFileSync>(() => {
        throw new Error("catalog request blocked on synchronous shell probe");
      });
      vi.doMock("node:child_process", () => ({
        ...childProcess,
        spawn: asyncExec,
        execFileSync: syncExec,
      }));
      vi.resetModules();
      const shell = await vi.importActual<typeof import("../../infra/shell-env.js")>(
        "../../infra/shell-env.js",
      );
      const options = { env: process.env };
      hoisted.prepareShellPathFromLoginShell.mockImplementation(
        (params?: Parameters<typeof shell.prepareShellPathFromLoginShell>[0]) => {
          if (!params?.prepareShell) {
            throw new Error("Missing Gateway login shell check");
          }
          return shell.prepareShellPathFromLoginShell(params);
        },
      );
      const list = vi.fn(async () => {
        expect(shell.getShellPathFromLoginShell(options)).toBe("/catalog/bin");
        return [];
      });
      useCatalogs(provider("local", { list }));
      const pending = listCatalogs();
      try {
        expect(asyncExec).not.toHaveBeenCalled();
        await Promise.race([started.promise, pending]);
        expect(list).not.toHaveBeenCalled();
        expect(asyncExec).toHaveBeenCalledOnce();
        finishProbe?.();
        const respond = await pending;
        expectCatalog(respond, { id: "local", hosts: [] });
        expect(list).toHaveBeenCalledOnce();
        expect(syncExec).not.toHaveBeenCalled();
      } finally {
        finishProbe?.();
        await pending;
        vi.doUnmock("node:child_process");
      }
    }));

  it.skipIf(process.platform === "win32")(
    "keeps a failed login probe local to one catalog list and retries on the next list",
    async () => {
      hoisted.prepareShellPathFromLoginShell
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("/recovered/bin");
      const assertShell = vi.fn(() => {
        throw new Error("unexpected synchronous login probe");
      });
      const paths: (string | null)[] = [];
      useCatalogs(
        provider("local", {
          list: async () => {
            await Promise.resolve();
            paths.push(getShellPathFromLoginShell({ env: process.env, assertShell }));
            return [];
          },
        }),
      );
      await listCatalogs();
      await listCatalogs();
      expect(assertShell).not.toHaveBeenCalled();
      expect(paths).toEqual([null, "/recovered/bin"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "isolates a denied login probe to providers needing it",
    async () => {
      hoisted.prepareShellPathFromLoginShell.mockRejectedValueOnce(
        new GatewayShellError("shell unavailable"),
      );
      const independent = vi.fn(async () => []);
      useCatalogs(
        provider("direct", { list: independent }),
        provider("lookup", {
          list: async () => {
            getShellPathFromLoginShell({ env: process.env });
            return [];
          },
        }),
      );
      const result = await listCatalogs();
      expect(independent).toHaveBeenCalledOnce();
      expectCatalogs(result, [
        { id: "direct", label: "DIRECT", capabilities: noActions, hosts: [] },
        {
          id: "lookup",
          label: "LOOKUP",
          capabilities: noActions,
          hosts: [],
          error: { code: "catalog_error", message: "shell unavailable" },
        },
      ]);
    },
  );

  it.each(["history unavailable", undefined])(
    "isolates provider error %s and returns metadata without listing or projection",
    async (failure) => {
      const list = vi.fn(async () => []);
      const createListOperation = vi.fn(() => {
        throw new Error(failure);
      });
      useCatalogs(
        provider("zeta", {
          list,
          openTerminal: async () => ({ kind: "local", argv: ["codex", "resume", "thread"] }),
          resolveCreateSession: () => ({ model: "openai/gpt-5.6-sol", agentRuntime: "codex" }),
          startTerminalSession: async ({ cwd }) => ({ kind: "local", argv: ["codex"], cwd }),
        }),
        provider(
          "alpha",
          failure === undefined
            ? { list: async () => createListOperation() }
            : { createListOperation },
        ),
      );
      const config = {};
      const expected = {
        catalogs: [
          { id: "alpha", label: "ALPHA", capabilities: noActions, hosts: [] },
          {
            id: "zeta",
            label: "ZETA",
            capabilities: {
              ...noActions,
              openTerminal: true,
              startTerminal: true,
              createSession: { model: "openai/gpt-5.6-sol", startTerminal: true },
            },
            hosts: [],
          },
        ],
      };

      const readProjection = vi.fn(() => {
        throw new Error("metadata must not acquire the session projection");
      });
      const broadcastToConnIds = vi.fn();
      const context = bindSessionRowProjection(
        { getRuntimeConfig: () => config, broadcastToConnIds },
        readProjection,
      );
      const metadata = vi.fn();
      const readMetadata = () =>
        sessionCatalogHandlers["sessions.catalog.list"]!({
          params: { metadataOnly: true, progressId: "metadata-progress" },
          context,
          respond: metadata,
          client: { connId: "metadata-client", connect: gatewayConnect([]) },
        } as never);
      await readMetadata();
      expectNoCalls(list, createListOperation, readProjection, broadcastToConnIds);
      expect(metadata).toHaveBeenCalledWith(true, expected);

      const full = await listCatalogs({}, config);
      expect(list).toHaveBeenCalledOnce();
      expect(createListOperation).toHaveBeenCalledOnce();
      expectCatalogs(full, [
        {
          ...expected.catalogs[0],
          error: { code: "catalog_error", message: failure ?? "session catalog provider failed" },
        },
        expected.catalogs[1],
      ]);

      metadata.mockClear();
      await readMetadata();
      expect(metadata).toHaveBeenCalledWith(true, expected);
      expectNoCalls(readProjection, broadcastToConnIds);
      expect(list).toHaveBeenCalledOnce();
      expect(createListOperation).toHaveBeenCalledOnce();
    },
  );

  it("keeps metadata selection bound to the current catalog registry and agent", async () => {
    const first = provider("alpha");
    useCatalogs(first, provider("beta"));
    const config = { agents: { ownership: "explicit", entries: { main: {} } } };
    const params = { agentId: "main", catalogId: "alpha", metadataOnly: true };
    const selected = await listCatalogs(params, config);
    expectCatalog(selected, { id: "alpha", label: "ALPHA", hosts: [] });

    useCatalogs(provider("alpha", { label: "New label" }));
    const refreshed = await listCatalogs(params, config);
    expectCatalog(refreshed, { id: "alpha", label: "New label", hosts: [] });

    expectInvalidRequest(
      await listCatalogs({ ...params, agentId: "missing" }, config),
      'unknown agent id "missing"',
    );
    useCatalogs();
    expectInvalidRequest(await listCatalogs(params, config), "unknown session catalog: alpha");
    expect(first.list).not.toHaveBeenCalled();
  });

  it("retries a catalog missing during startup, then resolves it once the provider publishes", async () => {
    const config = { agents: { ownership: "explicit", entries: { main: {} } } };
    const params = {
      catalogId: "pi",
      hostId: "gateway:local",
      threadId: "thread-1",
      agentId: "main",
    };
    const startupContext = {
      unavailableGatewayMethods: new Set(STARTUP_UNAVAILABLE_GATEWAY_METHODS),
    };

    const expectStartupRefusal = (respond: unknown, method: string) =>
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: ErrorCodes.UNAVAILABLE,
          message: expect.stringContaining("not published yet: pi"),
          retryable: true,
          retryAfterMs: GATEWAY_STARTUP_RETRY_AFTER_MS,
          details: { ...gatewayStartupUnavailableDetails(), method },
        }),
      );

    useCatalogs();
    expectStartupRefusal(
      await call("sessions.catalog.resolve", params, config, undefined, startupContext),
      "sessions.catalog.resolve",
    );
    expectStartupRefusal(
      await call("sessions.catalog.list", { catalogId: "pi" }, config, undefined, startupContext),
      "sessions.catalog.list",
    );

    useCatalogs(provider("pi"));
    const published = await call(
      "sessions.catalog.resolve",
      params,
      config,
      undefined,
      startupContext,
    );
    expect(published).toHaveBeenCalledWith(true, null);

    useCatalogs();
    expectInvalidRequest(
      await call("sessions.catalog.resolve", params, config),
      "unknown session catalog: pi",
    );
  });

  it("forwards one explicit multi-agent owner through list, read, continue, and archive", async () => {
    const host = catalogHost({
      label: "Local Codex",
      sessions: [catalogSession("thread-beta", { canArchive: true })],
    });
    const list = vi.fn(async (_request: { agentId?: string }) => [host]);
    const read = vi.fn(async ({ hostId, threadId }) => ({ hostId, threadId, items: [] }));
    const continueSession = vi.fn(async () => ({ sessionKey: "agent:beta:continued" }));
    const archive = vi.fn(async () => ({ ok: true as const }));
    useCatalogs(provider("codex", { list, read, continueSession, archive }));
    const config = { agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } } };
    const locator = {
      catalogId: "codex",
      hostId: "gateway:local",
      threadId: "thread-beta",
      agentId: "beta",
    };

    await listCatalogs({ catalogId: "codex", agentId: "beta" }, config);
    await call("sessions.catalog.read", locator, config);
    await call("sessions.catalog.continue", locator, config);
    await call("sessions.catalog.archive", { ...locator, confirmNoOtherRunner: true }, config);

    for (const [request] of list.mock.calls) {
      expect(request).toEqual(expect.objectContaining({ agentId: "beta" }));
    }
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ agentId: "beta" }));
    expect(continueSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "beta", clientScopes: [] }),
    );
    expect(archive).toHaveBeenCalledWith(expect.objectContaining({ agentId: "beta" }));
  });

  it.skipIf(process.platform === "win32")(
    "shares one login result across visibility pages and retries on a new read",
    async () => {
      const paths: (string | null)[] = [];
      const assertShell = vi.fn(() => {
        throw new Error("unexpected synchronous probe");
      });
      const catalog = provider("claude", {
        audience: "gateway-operators",
        list: async ({ cursors, hostIds }) => {
          paths.push(getShellPathFromLoginShell({ env: process.env, assertShell }));
          return [
            catalogHost({
              hostId: hostIds?.[0],
              kind: hostIds?.[0]?.startsWith("node:") ? "node" : "gateway",
              ...(cursors ? { sessions: [catalogSession("visible")] } : { nextCursor: "next" }),
            }),
          ];
        },
      });
      useCatalogs(catalog);
      const config = {
        gateway: {
          roles: {
            default: "guest",
            definitions: {
              guest: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
            },
          },
        },
      };
      const read = (threadId: string, hostId = "gateway:local", scope = "operator.read") =>
        call("sessions.catalog.read", { catalogId: "claude", hostId, threadId }, config, {
          connect: gatewayConnect([scope]),
        });
      await read("visible", "gateway:local", "operator.admin");
      await read("visible", "node:paired");
      expectRpcError(await read("hidden", "node:paired"), { code: ErrorCodes.FORBIDDEN });
      expect(paths).toEqual([null, null, null, null]);
      paths.length = 0;
      expect(hoisted.prepareShellPathFromLoginShell).not.toHaveBeenCalled();
      hoisted.prepareShellPathFromLoginShell
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("/login");
      await read("visible");
      await read("visible");
      expect(assertShell).not.toHaveBeenCalled();
      expect(paths).toEqual([null, null, "/login", "/login"]);
      expectRpcError(await read("hidden"), { code: ErrorCodes.FORBIDDEN });
      expect(catalog.read).toHaveBeenCalledTimes(4);
    },
  );

  it("skips login discovery only for node-only catalog lists", async () => {
    useCatalogs(provider("opencode"));
    await listCatalogs({ hostIds: ["node:a", "node:b"] });
    expect(hoisted.prepareShellPathFromLoginShell).not.toHaveBeenCalled();
    await listCatalogs({ hostIds: ["node:a", "gateway"] });
    expect(hoisted.prepareShellPathFromLoginShell).toHaveBeenCalledOnce();
  });

  it("keeps differently ordered host filters distinct when sharing lists", async () => {
    const observedHostIds: Array<string[] | undefined> = [];
    const list = vi.fn(async ({ hostIds }: { hostIds?: string[] }) => {
      observedHostIds.push(hostIds ? [...hostIds] : undefined);
      return [];
    });
    useCatalogs(provider("codex", { list }));
    const config = {};

    await Promise.all([
      listCatalogs({ hostIds: ["host-a", "host-b"] }, config),
      listCatalogs({ hostIds: ["host-b", "host-a"] }, config),
    ]);

    expect(list).toHaveBeenCalledTimes(2);
    expect(observedHostIds).toEqual([
      ["host-a", "host-b"],
      ["host-b", "host-a"],
    ]);
  });

  it("projects authoritative creator ownership onto streamed and final catalog rows", async () => {
    const broadcastToConnIds = vi.fn();
    const host = catalogHost({
      label: "Local Claude",
      sessions: ["owned", "missing", "external"].map((id) =>
        catalogSession(`${id}-thread`, {
          ...(id !== "external" ? { sessionKey: `agent:main:${id}` } : {}),
          ...(id === "owned" ? { originalUrl: "https://source.example/chat/main/owned" } : {}),
          createdActor: { type: "human", id: "provider-spoof" },
        }),
      ),
    });
    setSessionCatalogEntries([
      {
        sessionKey: "agent:main:owned",
        entry: { createdActor: { type: "agent", id: "worker-1" }, updatedAt: 1 },
      },
    ]);
    useCatalogs(
      provider("claude", {
        list: vi.fn(async ({ onHost }) => {
          onHost?.(host);
          return [host];
        }),
      }),
    );

    const respond = await call(
      "sessions.catalog.list",
      { progressId: "progress-creator" },
      {},
      { connId: "requester", connect: gatewayConnect([]) },
      { broadcastToConnIds },
    );
    const projectedSessions = [
      expect.objectContaining({
        threadId: "owned-thread",
        originalUrl: "https://source.example/chat/main/owned",
        createdActor: {
          type: "agent",
          id: "worker-1",
          identity: { type: "agent", id: "worker-1" },
        },
      }),
      expect.not.objectContaining({ createdActor: expect.anything() }),
      expect.not.objectContaining({ createdActor: expect.anything() }),
    ];

    expect(broadcastToConnIds).toHaveBeenCalledWith(
      "sessions.catalog.host",
      hostEvent(projectedSessions),
      new Set(["requester"]),
      { dropIfSlow: true },
    );
    expectCatalogHost(respond, { sessions: projectedSessions });
  });

  it("rejects host cursors without a catalog selector", async () => {
    const respond = await listCatalogs({
      cursors: { "gateway:local": "next" },
    });

    expectRpcError(respond, {
      code: ErrorCodes.INVALID_REQUEST,
      message: "catalogId is required when cursors are provided",
    });
  });

  it("memoizes create targets until config changes", async () => {
    let createSession: typeof createTarget | undefined = createTarget;
    const resolveCreateSession = vi.fn(() => createSession);
    useCreationTarget(resolveCreateSession);
    const config = {};

    const respond = await listCatalogs({}, config);

    expectCatalog(respond, {
      id: "claude",
      capabilities: {
        ...noActions,
        createSession: { model: createTarget.model },
      },
    });

    createSession = undefined;
    expectCreateCapability(await listCatalogs({}, config));
    expect(resolveCreateSession).toHaveBeenCalledOnce();

    const refreshed = await listCatalogs();
    expectCatalog(refreshed, {
      id: "claude",
      capabilities: noActions,
    });
    expect(resolveCreateSession).toHaveBeenCalledTimes(2);
  });

  it("retries an exception-derived create target failure without a config reload", async () => {
    let now = 1_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const resolveCreateSession = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("provider warming");
      })
      .mockReturnValue(createTarget);
    useCatalogs(provider("claude", { resolveCreateSession }));
    const config = {};

    try {
      expectCatalog(await listCatalogs({}, config), { capabilities: noActions });
      now += 3_001;
      expectCreateCapability(await listCatalogs({}, config));
      expect(resolveCreateSession).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("resolves creation capability for the requested agent", async () => {
    const resolveCreateSession = vi.fn(({ agentId }: { agentId?: string }) =>
      agentId === "research" ? createTarget : undefined,
    );
    useCreationTarget(resolveCreateSession);

    const available = await listCatalogs(
      { agentId: "research", catalogId: "claude", metadataOnly: true },
      { agents: { entries: { main: {}, research: {} } } },
    );
    expect(resolveCreateSession).toHaveBeenCalledWith({ agentId: "research" });
    expectCatalog(available, {
      capabilities: {
        ...noActions,
        createSession: { model: createTarget.model },
      },
    });
  });

  it("resolves the private runtime target separately from the public capability", () => {
    useCreationTarget(() => createTarget);

    expect(resolveRegisteredCatalogCreateTarget("claude", "research", {})).toEqual({
      ok: true,
      target: { ...createTarget, pluginOwnerId: "anthropic" },
    });
    expect(resolveRegisteredCatalogCreateTarget("missing", "research", {})).toEqual({
      ok: false,
      message: "unknown session catalog: missing",
      unknownCatalog: true,
    });
  });

  it("installs a provider-requested binding on the adopted Control UI session", async () => {
    const afterConversationBound = vi.fn(async () => undefined);
    const continueSession = vi.fn(async () => ({
      sessionKey: "agent:main:adopted",
      conversationBinding: {
        summary: "Continue remotely",
        data: { kind: "remote-runtime", version: 1 },
      },
      afterConversationBound,
    }));
    hoisted.activeRegistry.sessionCatalogs = [
      {
        pluginId: "remote",
        pluginName: "Remote Runtime",
        rootDir: "/plugins/remote",
        source: "/plugins/remote/index.ts",
        provider: provider("remote", { continueSession }),
      },
    ];

    const respond = await call(
      "sessions.catalog.continue",
      { catalogId: "remote", hostId: "node:devbox", threadId: "thread-1" },
      {},
      { connect: gatewayConnect(["operator.write", "operator.admin"]) },
    );

    expect(continueSession).toHaveBeenCalledWith({
      agentId: "main",
      allowProcessHomeFallback: false,
      hostId: "node:devbox",
      threadId: "thread-1",
      clientScopes: ["operator.write", "operator.admin"],
    });
    expect(conversationBindingMocks.bindPluginSessionConversation).toHaveBeenCalledWith({
      pluginId: "remote",
      pluginName: "Remote Runtime",
      pluginRoot: "/plugins/remote",
      sessionKey: "agent:main:adopted",
      binding: {
        summary: "Continue remotely",
        data: { kind: "remote-runtime", version: 1 },
      },
      afterBind: afterConversationBound,
    });
    expect(afterConversationBound).toHaveBeenCalledOnce();
    expect(
      conversationBindingMocks.bindPluginSessionConversation.mock.invocationCallOrder[0],
    ).toBeLessThan(afterConversationBound.mock.invocationCallOrder[0] ?? 0);
    expect(respond).toHaveBeenCalledWith(true, { sessionKey: "agent:main:adopted" });
  });
});

it("keeps a delayed source off the catalog RPC path", async () => {
  const sourceDelayMs = 5_000;
  resetSessionCatalogTestState();
  vi.useFakeTimers();
  const row = {
    threadId: "agent:main:shared",
    name: "Shared session",
    status: "idle",
    archived: false,
    canContinue: false,
    canArchive: false,
  };
  const source = createDeferredCore();
  const refresh = createDeferredCore();
  const invokeNode = vi.fn(async () => {
    await source.promise;
    return { sessions: [row] };
  });
  const config = {};
  const baselineStarted = Date.now();
  const baseline = startCall("sessions.catalog.list", {}, config);
  await baseline.completion;
  const baselineMs = Date.now() - baselineStarted;
  let connected = true;
  const runtime = createPluginRuntimeMock({
    config: { current: () => config },
    nodes: {
      list: async () => ({
        nodes: [
          {
            nodeId: "source",
            connected,
            commands: ["openclaw.sessions.list.v1", "openclaw.sessions.read.v1"],
          },
        ],
      }),
      invoke: async () => {
        throw new Error("must use service authority");
      },
    },
  });
  const services: Array<
    Extract<Parameters<OpenClawPluginApi["registerService"]>[0], { apiVersion: 2 }>
  > = [];
  const api = createTestPluginApi({
    runtime,
    registerService: (registered) => {
      if (registered.apiVersion !== 2) {
        throw new Error("Expected catalog service API version 2");
      }
      services.push(registered);
    },
    registerSessionCatalog: (registeredCatalog) => {
      useCatalogs(registeredCatalog);
    },
  });
  sessionSharePlugin.register(api);
  if (services.length === 0) {
    throw new Error("Expected catalog service API version 2");
  }
  const scheduler = createTestPluginServiceScheduler();
  const context = { config, logger: api.logger, stateDir: "/unused", invokeNode, scheduler };
  for (const service of services) {
    await service.start(context);
  }
  bindPluginRegistryRuntime(hoisted.activeRegistry as PluginRegistry, runtime);
  hoisted.hasMultipleSessionSharingIdentities.mockReturnValue(true);
  const clients = Array.from({ length: 6 }, (_, index) => ({
    connId: `viewer-${index}`,
    connect: gatewayConnect(["operator.admin"]),
  }));
  const broadcasts = clients.map(() => vi.fn());
  const request = (
    params: Record<string, unknown> = {},
    client = clients[0],
    broadcast?: ReturnType<typeof vi.fn>,
  ) =>
    startCall(
      "sessions.catalog.list",
      { catalogId: "openclaw", ...params },
      config,
      client,
      broadcast ? { broadcastToConnIds: broadcast } : {},
    );
  const progressiveQuery = { progressId: "progress-0", allowPartialResults: true };
  const elapsed: number[] = [];
  const started = Date.now();
  try {
    const calls = clients.map((client, index) =>
      request(
        { progressId: `progress-${index}`, allowPartialResults: true },
        client,
        broadcasts[index],
      ),
    );
    const done = Promise.all(
      calls.map(async (pendingCall) => {
        await pendingCall.completion;
        elapsed.push(Date.now() - started);
      }),
    );
    const metadata = request({ hostIds: ["node:source"] });
    await vi.advanceTimersByTimeAsync(49);
    expect(elapsed).toHaveLength(6);
    expect(Math.max(...elapsed)).toBe(baselineMs);
    expect(Math.max(...elapsed)).toBeLessThan(50);
    expect(invokeNode).toHaveBeenCalledTimes(1);
    for (const pendingCall of calls) {
      expectCatalogHost(pendingCall.respond, {
        hostId: "node:source",
        sessions: [],
        pending: true,
      });
      const catalog = pendingCall.respond.mock.calls[0]?.[1]?.catalogs[0];
      expect(catalog).not.toHaveProperty("error");
      expect(catalog?.hosts[0]).not.toHaveProperty("error");
    }
    expect(metadata.respond).not.toHaveBeenCalled();
    clients[5]!.connect.scopes = ["operator.read"];
    await vi.advanceTimersByTimeAsync(sourceDelayMs - 49);
    source.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await done;
    await metadata.completion;
    expectCatalog(metadata.respond, { pending: true, hosts: [] });
    const metadataCatalog = metadata.respond.mock.calls[0]?.[1]?.catalogs[0];
    expect(metadataCatalog).not.toHaveProperty("error");
    for (const [index, broadcast] of broadcasts.entries()) {
      expect(broadcast).toHaveBeenLastCalledWith(
        "sessions.catalog.host",
        hostEvent(index === 5 ? [] : [expect.objectContaining(row)]),
        new Set([clients[index]!.connId]),
        { dropIfSlow: true },
      );
    }
    const current = request();
    await vi.advanceTimersByTimeAsync(0);
    await current.completion;
    expect(current.respond.mock.calls[0]?.[1]?.catalogs[0]?.hosts[0]?.sessions).toEqual([
      { ...row, exportPolicy: { origin: "federated", automatic: false } },
    ]);
    expect(invokeNode).toHaveBeenCalledTimes(2);
    invokeNode
      .mockRejectedValueOnce(new Error("Paired node did not respond"))
      .mockImplementation(async () => {
        await refresh.promise;
        throw new Error("Paired node did not respond");
      });
    await vi.advanceTimersByTimeAsync(60_005);
    expect(invokeNode).toHaveBeenCalledTimes(4);
    const refreshing = request(progressiveQuery, clients[0], broadcasts[0]);
    await refreshing.completion;
    expect(refreshing.respond.mock.calls[0]?.[1]?.catalogs[0]?.hosts[0]).toMatchObject({
      sessions: [],
      error: { code: "NODE_INVOKE_FAILED" },
    });
    expect(refreshing.respond.mock.calls[0]?.[1]?.catalogs[0]?.hosts[0]).not.toHaveProperty(
      "pending",
    );
    refresh.resolve();
    await vi.advanceTimersByTimeAsync(0);
    for (const errorCode of ["NODE_INVOKE_FAILED", "NODE_OFFLINE"]) {
      connected = errorCode !== "NODE_OFFLINE";
      const expired = request();
      if (connected) {
        await vi.advanceTimersByTimeAsync(0);
      }
      await expired.completion;
      expectCatalogHost(expired.respond, {
        sessions: [],
        error: expect.objectContaining({ code: errorCode }),
      });
    }
  } finally {
    scheduler.beginClose();
    source.resolve();
    refresh.resolve();
    try {
      for (const service of services.toReversed()) {
        await service.stop?.(context);
      }
    } finally {
      await scheduler.stop();
    }
    vi.useRealTimers();
  }
});
