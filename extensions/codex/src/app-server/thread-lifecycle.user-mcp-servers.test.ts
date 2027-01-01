import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import * as mcpProjection from "openclaw/plugin-sdk/codex-mcp-projection";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { retainCodexAppServerLiveThread } from "./client-runtime.js";
import * as mcpRoutes from "./mcp-oauth-projection.js";
import { isJsonObject } from "./protocol.js";
import {
  hashCodexAppServerBindingFingerprint,
  readCodexAppServerBinding,
  registerCodexTestSessionIdentity,
  seedCodexTestBinding,
  writeCodexAppServerBinding,
} from "./session-binding.test-helpers.js";
import {
  areUserMcpServersFingerprintsCompatible,
  fingerprintUserMcpServersConfigPatch,
} from "./thread-fingerprints.js";
import {
  createAppServerOptions,
  createLifecycleRequest,
  createLeasedCodexLifecycleHarness,
  createParams,
  startOrResumeThreadWithoutSkills as startOrResumeThread,
  threadResumeResult,
  threadStartResult,
} from "./thread-lifecycle.test-fixtures.js";
import {
  setupUserMcpServerTestHooks,
  startPolicyHttpServer,
  tempDir,
  writePolicyProbeServer,
} from "./thread-lifecycle.user-mcp-servers.test-support.js";

function createRequest(startThreadId: string) {
  let startCount = 0;
  return createLifecycleRequest(async (method, params) => {
    if (method === "thread/start") {
      startCount += 1;
      return threadStartResult(startCount === 1 ? startThreadId : `${startThreadId}-${startCount}`);
    }
    if (method === "thread/resume") {
      assert(
        params !== null &&
          typeof params === "object" &&
          "threadId" in params &&
          typeof params.threadId === "string",
      );
      return threadResumeResult(params.threadId);
    }
    throw new Error(`unexpected method: ${method}`);
  });
}

type Config = NonNullable<EmbeddedRunAttemptParams["config"]>;
function mcpConfig(
  servers: NonNullable<Config["mcp"]>["servers"],
  tools?: Config["tools"],
): Config {
  return { mcp: { servers }, tools };
}

function bearerConfig(url: string, authorization: string) {
  return mcpConfig({
    ducktape: {
      transport: "streamable-http",
      url,
      headers: { Authorization: authorization, "x-tenant": "keep" },
    },
  });
}

function projectedServers(request: ReturnType<typeof createRequest>, method = "thread/start") {
  const params = request.mock.calls.find(([candidate]) => candidate === method)?.[1] as
    | {
        config?: {
          mcp_servers?: Record<string, { http_headers?: Record<string, string> }>;
        };
      }
    | undefined;
  return params?.config?.mcp_servers;
}

describe("startOrResumeThread — user mcp.servers projection (regression: #80814)", () => {
  setupUserMcpServerTestHooks();
  let sessionFile: string;
  let workspaceDir: string;
  beforeEach(() => {
    sessionFile = path.join(tempDir, "session.jsonl");
    workspaceDir = path.join(tempDir, "workspace");
  });

  function expectMethods(request: ReturnType<typeof createRequest>, ...methods: string[]) {
    expect(request.mock.calls.map(([method]) => method)).toEqual(methods);
  }

  function run(
    request: ReturnType<typeof createRequest>,
    config?: EmbeddedRunAttemptParams["config"],
    overrides: Partial<Parameters<typeof startOrResumeThread>[0]> = {},
  ) {
    return startOrResumeThread({
      client: { request } as never,
      params: overrides.params ?? {
        ...createParams(sessionFile, workspaceDir, config),
        disableTools: false,
      },
      cwd: workspaceDir,
      dynamicTools: [],
      appServer: createAppServerOptions(),
      ...overrides,
    });
  }

  async function session(startThreadId: string, config: EmbeddedRunAttemptParams["config"]) {
    const request = createRequest(startThreadId);
    const connect = (persistedThreads?: string[]) =>
      createLeasedCodexLifecycleHarness({
        agentDir: path.join(tempDir, "agent"),
        respond: request,
        persistedThreads,
      });
    let wire = await connect();
    return {
      request,
      get wire() {
        return wire;
      },
      run: () => run(request, config, { client: wire.client }),
      reconnect: async (threadId: string) => {
        await wire.client.closeAndWait();
        wire = await connect([threadId]);
      },
    };
  }

  it("projects wildcard filters as exact names before thread/start and thread/resume", async () => {
    sessionFile = path.join(tempDir, "policy-session.jsonl");
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
    const serverPath = await writePolicyProbeServer(tempDir);
    const config = mcpConfig(
      {
        docs: {
          transport: "stdio",
          command: process.execPath,
          args: [serverPath],
          toolFilter: { exclude: ["delete_*"] },
        },
      },
      { allow: ["docs__*"] },
    );
    const fixture = await session("thread-policy", config);
    await fixture.run();
    await fixture.reconnect("thread-policy");
    await fixture.run();
    expectMethods(
      fixture.wire.request,
      "config/read",
      "configRequirements/read",
      "thread/read",
      "thread/resume",
    );

    for (const method of ["thread/start", "thread/resume"]) {
      const docs = projectedServers(fixture.request, method)?.docs;
      expect(docs).toMatchObject({
        command: process.execPath,
        args: [serverPath],
        enabled_tools: ["read_docs"],
        disabled_tools: ["app_docs", "delete_docs", "task_docs"],
      });
      expect(JSON.stringify(docs)).not.toContain("delete_*");
    }
  });

  it("keeps session MCP denials additive in thread/start before the turn", async () => {
    sessionFile = path.join(tempDir, "policy-session-override.jsonl");
    registerCodexTestSessionIdentity(
      sessionFile,
      "session-override",
      "agent:main:session-override",
    );
    workspaceDir = path.join(tempDir, "workspace-override");
    const serverPath = await writePolicyProbeServer(tempDir);
    const config = mcpConfig(
      { docs: { transport: "stdio", command: process.execPath, args: [serverPath] } },
      { allow: ["docs__*"] },
    );
    const request = createRequest("thread-session-override");
    const params: EmbeddedRunAttemptParams = {
      ...createParams(sessionFile, workspaceDir, config),
      toolOverrides: { mcpToolsDeny: { docs: ["delete_docs"] } },
    };

    await run(request, config, { params });

    expect(projectedServers(request)?.docs).toMatchObject({
      enabled_tools: ["read_docs"],
      disabled_tools: ["app_docs", "delete_docs", "task_docs"],
    });
  });

  it("projects only the current agent's MCP servers without starting excluded servers", async () => {
    sessionFile = path.join(tempDir, "agent-scope-session.jsonl");
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:atlas:session-1");
    workspaceDir = path.join(tempDir, "workspace-scope");
    const serverPath = await writePolicyProbeServer(tempDir);
    const startedPath = path.join(tempDir, "excluded-server-started");
    const url = await startPolicyHttpServer();
    const config = mcpConfig(
      {
        atlas: {
          transport: "streamable-http",
          url,
          codex: { agents: ["atlas"], defaultToolsApprovalMode: "approve" },
        },
        docs: {
          transport: "stdio",
          command: process.execPath,
          args: [serverPath],
          env: { OPENCLAW_POLICY_PROBE_STARTED: startedPath },
          codex: { agents: ["worker"] },
        },
      },
      { deny: ["docs__delete_docs"] },
    );
    const request = createRequest("thread-agent-scope");

    await run(request, config, {
      params: {
        ...createParams(sessionFile, workspaceDir, config),
        sessionKey: "agent:atlas:session-1",
      },
      agentId: "atlas",
    });

    await expect(fs.access(startedPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(projectedServers(request)).toStrictEqual({
      atlas: { url, default_tools_approval_mode: "approve", enabled_tools: ["read_docs"] },
    });
  });

  it("restarts a beta5 MCP binding stored as a raw fingerprint before converging", async () => {
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
    const authorization = "Bearer beta5-access-token";
    const url = await startPolicyHttpServer();
    const config = bearerConfig(url, authorization);
    const fixture = await session("thread-beta5", config);
    const { request, run: runSession } = fixture;
    await runSession();
    const currentBinding = await readCodexAppServerBinding(sessionFile);
    expect(currentBinding).toMatchObject({ threadId: "thread-beta5" });

    const legacyFingerprint = JSON.stringify({
      mcp_servers: {
        ducktape: {
          http_headers: {
            Authorization: authorization,
            "x-tenant": "keep",
          },
          url,
        },
      },
    });
    seedCodexTestBinding(sessionFile, {
      ...currentBinding!,
      userMcpServersFingerprint: legacyFingerprint,
    });

    request.mockClear();
    await runSession();
    expectMethods(request, "config/read", "configRequirements/read", "thread/start");
    const convergedBinding = await readCodexAppServerBinding(sessionFile);
    expect(convergedBinding?.threadId).toBe("thread-beta5-2");
    expect(convergedBinding?.threadId).not.toBe(currentBinding?.threadId);
    expect(convergedBinding?.userMcpServersFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(convergedBinding?.userMcpServersFingerprint).not.toContain("beta5-access-token");
    expect(convergedBinding?.userMcpServersFingerprint).not.toBe(legacyFingerprint);
    expect(convergedBinding?.userMcpServersFingerprint).not.toBe(
      hashCodexAppServerBindingFingerprint(legacyFingerprint),
    );

    await fixture.reconnect("thread-beta5-2");
    request.mockClear();
    await runSession();
    expectMethods(request, "config/read", "configRequirements/read", "thread/resume");
    expectMethods(
      fixture.wire.request,
      "config/read",
      "configRequirements/read",
      "thread/read",
      "thread/resume",
    );
    expect(request).toHaveBeenCalledWith(
      "thread/resume",
      expect.objectContaining({ threadId: convergedBinding?.threadId }),
    );
    expect((await readCodexAppServerBinding(sessionFile))?.threadId).toBe(
      convergedBinding?.threadId,
    );
  });

  async function writeTrackerBundle(args: string[]): Promise<string> {
    const root = path.join(tempDir, "tracker-bundle");
    await fs.mkdir(path.join(root, ".claude-plugin"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "tracker-bundle" }),
    );
    await fs.writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { tracker: { command: process.execPath, args } } }),
    );
    return root;
  }

  function bundleConfig(root: string, extra: Config = {}): Config {
    return {
      ...extra,
      plugins: { load: { paths: [root] }, entries: { "tracker-bundle": { enabled: true } } },
    };
  }

  const unifiedProjection = {
    mcpServersFingerprint: undefined,
    mcpServersFingerprintEvaluated: true,
  } as const;

  function bundleSession(startThreadId: string) {
    const request = createRequest(startThreadId);
    const turn = async (config: Config) => {
      const bound = (await readCodexAppServerBinding(sessionFile))?.threadId;
      const wire = await createLeasedCodexLifecycleHarness({
        agentDir: path.join(tempDir, "agent"),
        respond: request,
        persistedThreads: bound ? [bound] : undefined,
      });
      try {
        request.mockClear();
        await run(request, config, { ...unifiedProjection, client: wire.client });
      } finally {
        await wire.client.closeAndWait();
      }
      return (await readCodexAppServerBinding(sessionFile))?.threadId;
    };
    return { request, turn };
  }

  it("starts a new thread when a configured server or the profile changes the bundle projection", async () => {
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
    const serverPath = await writePolicyProbeServer(tempDir);
    const root = await writeTrackerBundle([serverPath]);
    const { request, turn } = bundleSession("thread-bundle");
    expect(await turn(bundleConfig(root))).toBe("thread-bundle");
    expect(projectedServers(request)?.tracker).toMatchObject({ args: [serverPath] });
    expect(await turn(bundleConfig(root))).toBe("thread-bundle");

    const restricted = bundleConfig(root, { tools: { deny: ["tracker__delete_docs"] } });
    expect(await turn(restricted)).toBe("thread-bundle-2");
    expect(projectedServers(request)?.tracker).toMatchObject({ enabled_tools: ["read_docs"] });

    const url = await startPolicyHttpServer();
    const configured = bundleConfig(root, {
      tools: { deny: ["tracker__delete_docs"] },
      mcp: { servers: { docs: { transport: "streamable-http", url } } },
    });
    expect(await turn(configured)).toBe("thread-bundle-3");
    expect(Object.keys(projectedServers(request) ?? {}).toSorted()).toEqual(["docs", "tracker"]);
    expect(await turn(configured)).toBe("thread-bundle-3");
  });

  it("rotates a binding that still holds a bundle MCP fingerprint once, then resumes", async () => {
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
    const serverPath = await writePolicyProbeServer(tempDir);
    const config = bundleConfig(await writeTrackerBundle([serverPath]));
    const { turn } = bundleSession("thread-legacy-bundle");
    expect(await turn(config)).toBe("thread-legacy-bundle");
    const current = await readCodexAppServerBinding(sessionFile);
    seedCodexTestBinding(sessionFile, { ...current!, mcpServersFingerprint: "bundle-v1" });

    expect(await turn(config)).toBe("thread-legacy-bundle-2");
    expect((await readCodexAppServerBinding(sessionFile))?.mcpServersFingerprint).toBeUndefined();
    expect(await turn(config)).toBe("thread-legacy-bundle-2");
  });

  it("preserves MCP-mismatched bindings for transient unknown-search-support turns", async () => {
    await writeCodexAppServerBinding(sessionFile, {
      threadId: "thread-native",
      cwd: workspaceDir,
      model: "gpt-5.4-codex",
      modelProvider: "openai",
      dynamicToolsFingerprint: "[]",
      mcpServersFingerprint: "mcp-v1",
      webSearchThreadConfigFingerprint: "web-search-v1",
    });
    const request = createRequest("thread-transient");
    await run(request, undefined, {
      mcpServersFingerprint: undefined,
      mcpServersFingerprintEvaluated: true,
      userMcpServersEnabled: false,
      nativeProviderWebSearchSupport: "unknown",
    });
    expectMethods(request, "config/read", "configRequirements/read", "thread/start");
    expect(await readCodexAppServerBinding(sessionFile)).toMatchObject({
      threadId: "thread-native",
      mcpServersFingerprint: "mcp-v1",
    });
  });

  function stagedOAuth(): NonNullable<
    Parameters<typeof startOrResumeThread>[0]["mcpOAuthProjection"]
  > {
    return {
      connection: { signal: new AbortController().signal, bindingKey: "migration" },
      hasRoutes: true,
      register: async () => {},
      select: () => {},
      identity: (config) => config,
      preserveForResume: () => {},
      commit: () => {},
      threadClosed: () => {},
      dispose: () => {},
    };
  }

  it.each(["stdio", "websocket"] as const)(
    "resumes a saved local %s thread after normal native idle unload",
    async (transport) => {
      registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
      const config = bearerConfig(await startPolicyHttpServer(), "Bearer synthetic");
      const fixture = await session("thread-user-home", config);
      const started = await fixture.run();
      const client = fixture.wire.client;
      expect(
        await retainCodexAppServerLiveThread(
          client,
          started.threadId,
          started.liveThreadOwnership?.release,
          started.liveThreadConfigFingerprint,
        ),
      ).toBe(true);
      const unsubscribed = createDeferred<void>();
      const native = client.request.bind(client);
      using request = vi.spyOn(client, "request").mockImplementation((method, params, options) => {
        if (method === "thread/unsubscribe") {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          unsubscribed.resolve();
          return Promise.resolve({ status: "unsubscribed" });
        }
        return native(method, params, options);
      });
      const common = createAppServerOptions();
      const outcome = run(fixture.request, config, {
        client,
        mcpOAuthProjection: stagedOAuth(),
        appServer: {
          ...common,
          connectionClass: "local-loopback",
          start:
            transport === "stdio"
              ? { ...common.start, homeScope: "user" }
              : { ...common.start, transport, url: "ws://127.0.0.1:47123" },
        },
      }).catch((error: unknown) => error);
      try {
        expect(await Promise.race([unsubscribed.promise, outcome])).toBeUndefined();
        await vi.advanceTimersByTimeAsync(60_005);
        expect(request.mock.calls.some(([method]) => method === "thread/resume")).toBe(false);
        fixture.wire.notify({ method: "thread/closed", params: { threadId: started.threadId } });
        vi.useRealTimers();
        expect(await outcome).toMatchObject({
          threadId: started.threadId,
          lifecycle: { action: "resumed" },
        });
        expect((await readCodexAppServerBinding(sessionFile))?.mcpOAuthIdentityVersion).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["unchanged", "renewed", "changed policy"])(
    "does not publish migration while loaded, retry: %s",
    async (scenario) => {
      const renewed = scenario !== "unchanged";
      registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
      const url = await startPolicyHttpServer();
      const config = bearerConfig(url, "Bearer synthetic");
      const fixture = await session("thread-shared", config);
      const started = await fixture.run();
      expect(
        await retainCodexAppServerLiveThread(
          fixture.wire.client,
          started.threadId,
          started.liveThreadOwnership?.release,
          started.liveThreadConfigFingerprint,
        ),
      ).toBe(true);
      const before = await readCodexAppServerBinding(sessionFile);
      const unsubscribed = createDeferred<void>();
      const nativeRequest = fixture.wire.client.request.bind(fixture.wire.client);
      const request = vi
        .spyOn(fixture.wire.client, "request")
        .mockImplementation((method, params, options) => {
          if (method === "thread/unsubscribe") {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            unsubscribed.resolve();
            return Promise.resolve({ status: "unsubscribed" });
          }
          return nativeRequest(method, params, options);
        });
      const common = createAppServerOptions();
      const next = renewed ? bearerConfig(url, "Bearer refreshed") : config;
      using retire = vi.spyOn(mcpRoutes, "retireReplacedCodexMcpRoutes");
      const project = mcpProjection.buildCodexUserMcpServersThreadConfigPatchForRun;
      using projection = vi.spyOn(mcpProjection, "buildCodexUserMcpServersThreadConfigPatchForRun");
      if (renewed) {
        projection.mockImplementationOnce((options) =>
          project({
            ...options,
            onOriginalConfig: (original) =>
              options.onOriginalConfig?.(
                original,
                new Map([
                  ["ducktape", createHash("sha256").update("Bearer synthetic").digest("hex")],
                ]),
              ),
          }),
        );
      }
      const outcome = run(fixture.request, next, {
        client: fixture.wire.client,
        mcpOAuthProjection: stagedOAuth(),
        appServer: {
          ...common,
          connectionClass: "local-loopback",
          start: { ...common.start, transport: "websocket", url: "ws://127.0.0.1:47123" },
        },
      }).catch((error: unknown) => error);
      try {
        expect(await Promise.race([unsubscribed.promise, outcome])).toBeUndefined();
        await vi.advanceTimersByTimeAsync(70_000);
        expect(await outcome).toMatchObject({
          message: expect.stringContaining("did not confirm unloading"),
        });
        expect(request.mock.calls.filter(([method]) => method === "thread/resume")).toHaveLength(0);
        const pending = await readCodexAppServerBinding(sessionFile);
        if (renewed) {
          expect(pending?.threadId).toBe(before?.threadId);
          expect(pending?.userMcpServersFingerprint).toBe(before?.userMcpServersFingerprint);
          expect(pending?.mcpOAuthFingerprint).toMatch(/^sha256:/u);
          expect(pending?.mcpOAuthIdentityVersion).toBeUndefined();
        } else {
          expect(pending).toEqual(before);
        }
      } finally {
        vi.useRealTimers();
        request.mockRestore();
      }
      expect(retire).not.toHaveBeenCalled();
      await fixture.reconnect(started.threadId);
      const changed = scenario === "changed policy";
      const retry = await run(fixture.request, next, {
        client: fixture.wire.client,
        mcpOAuthProjection: stagedOAuth(),
        ...(changed
          ? {
              params: {
                ...createParams(sessionFile, workspaceDir, next),
                disableTools: false,
                toolOverrides: { mcpToolsDeny: { ducktape: ["read_docs"] } },
              },
            }
          : {}),
      });
      if (changed) {
        expect(retry.threadId).not.toBe(started.threadId);
        expect(retry.lifecycle.action).toBe("started");
        return;
      }
      expect(retry.threadId).toBe(started.threadId);
      expect(retry.lifecycle.action).toBe("resumed");
      expect(retry.clientId).not.toBe(before?.clientId);
      expect(retire).toHaveBeenCalledExactlyOnceWith(
        before?.clientId,
        started.threadId,
        expect.any(String),
      );
      expect((await readCodexAppServerBinding(sessionFile))?.mcpOAuthIdentityVersion).toBe(1);
    },
  );

  it("keeps a verified migration on its thread while persisting an older-reader fingerprint", async () => {
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
    const url = await startPolicyHttpServer();
    const config = bearerConfig(url, "Bearer first");
    const fixture = await session("thread-upgrade", config);
    const started = await fixture.run();
    const before = await readCodexAppServerBinding(sessionFile);
    const retain = async (thread: Awaited<ReturnType<typeof run>>) => {
      expect(
        await retainCodexAppServerLiveThread(
          fixture.wire.client,
          thread.threadId,
          thread.liveThreadOwnership?.release,
          thread.liveThreadConfigFingerprint,
        ),
      ).toBe(true);
    };
    await retain(started);
    const projection = () => ({
      ...stagedOAuth(),
      identity(projectionConfig: unknown) {
        if (
          !isJsonObject(projectionConfig) ||
          !isJsonObject(projectionConfig.mcp_servers) ||
          !isJsonObject(projectionConfig.mcp_servers.ducktape)
        ) {
          throw new Error("expected projectionConfigured server");
        }
        return {
          ...projectionConfig,
          mcp_servers: {
            ...projectionConfig.mcp_servers,
            ducktape: {
              ...projectionConfig.mcp_servers.ducktape,
              http_headers: { Authorization: "managed-grant", "x-tenant": "keep" },
            },
          },
        };
      },
    });
    using retire = vi.spyOn(mcpRoutes, "retireReplacedCodexMcpRoutes");
    const migrated = await run(fixture.request, config, {
      client: fixture.wire.client,
      mcpOAuthProjection: projection(),
    });
    expect(migrated.threadId).toBe("thread-upgrade");
    expect(migrated.lifecycle.action).toBe("resumed");
    const saved = await readCodexAppServerBinding(sessionFile);
    expect(saved?.userMcpServersFingerprint).toBe(before?.userMcpServersFingerprint);
    expect(saved?.mcpOAuthFingerprint).toMatch(/^sha256:/u);
    expect(saved?.mcpOAuthFingerprint).not.toBe(saved?.userMcpServersFingerprint);
    await retain(migrated);
    const renewed = await run(fixture.request, bearerConfig(url, "Bearer renewed"), {
      client: fixture.wire.client,
      mcpOAuthProjection: projection(),
    });
    expect(renewed.threadId).toBe("thread-upgrade");
    expect(retire).not.toHaveBeenCalled();
    const after = await readCodexAppServerBinding(sessionFile);
    expect(after?.mcpOAuthFingerprint).toBe(saved?.mcpOAuthFingerprint);
    expect(after?.userMcpServersFingerprint).not.toBe(saved?.userMcpServersFingerprint);
    expect(
      areUserMcpServersFingerprintsCompatible({
        previous: after?.userMcpServersFingerprint,
        next: fingerprintUserMcpServersConfigPatch({
          mcp_servers: {
            ducktape: {
              url,
              http_headers: { Authorization: "Bearer renewed", "x-tenant": "keep" },
              enabled_tools: ["read_docs"],
            },
          },
        }),
      }),
    ).toBe(true);
  });

  it("keeps tool-policy changes checked when an OAuth transport is staged for migration", async () => {
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
    const url = await startPolicyHttpServer();
    const serverPath = await writePolicyProbeServer(tempDir);
    const config = mcpConfig({
      oauth: { transport: "streamable-http", url, headers: { Authorization: "Bearer synthetic" } },
      docs: { transport: "stdio", command: process.execPath, args: [serverPath] },
    });
    const fixture = await session("thread-migration", config);
    await fixture.run();
    const initial = await readCodexAppServerBinding(sessionFile);
    expect(initial?.threadId).toBe("thread-migration");
    using retire = vi.spyOn(mcpRoutes, "retireReplacedCodexMcpRoutes");
    const projection = stagedOAuth();
    const next = await run(fixture.request, config, {
      client: fixture.wire.client,
      mcpOAuthProjection: projection,
      params: {
        ...createParams(sessionFile, workspaceDir, config),
        disableTools: false,
        toolOverrides: { mcpToolsDeny: { docs: ["delete_docs"] } },
      },
    });
    expect(next.threadId).not.toBe(initial?.threadId);
    expect(next.lifecycle.action).toBe("started");
    expect(retire).toHaveBeenCalledExactlyOnceWith(
      initial?.clientId,
      "thread-migration",
      expect.any(String),
    );
  });

  it("starts a new thread when a user MCP Authorization bearer changes without storing the bearer", async () => {
    registerCodexTestSessionIdentity(sessionFile, "session-1", "agent:main:session-1");
    const url = await startPolicyHttpServer();
    const request = createRequest("thread-with-current-bearer");
    await run(request, bearerConfig(url, "Bearer access-token-one"));
    const firstBinding = await readCodexAppServerBinding(sessionFile);
    expect(firstBinding?.threadId).toBe("thread-with-current-bearer");
    expect(firstBinding?.userMcpServersFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(firstBinding?.userMcpServersFingerprint).not.toContain("access-token-one");

    request.mockClear();
    await run(request, bearerConfig(url, "Bearer access-token-two"));
    expectMethods(request, "config/read", "configRequirements/read", "thread/start");
    expect(projectedServers(request)?.ducktape?.http_headers?.Authorization).toBe(
      "Bearer access-token-two",
    );
    const secondBinding = await readCodexAppServerBinding(sessionFile);
    expect(secondBinding?.threadId).toBe("thread-with-current-bearer-2");
    expect(secondBinding?.threadId).not.toBe(firstBinding?.threadId);
    expect(secondBinding?.userMcpServersFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(secondBinding?.userMcpServersFingerprint).not.toContain("access-token-two");
    expect(secondBinding?.userMcpServersFingerprint).not.toBe(
      firstBinding?.userMcpServersFingerprint,
    );
  });

  it("omits MCP OAuth servers before policy discovery for a remote app-server", async () => {
    let mcpRequestCount = 0;
    const mcpServer = http.createServer((_request, response) => {
      mcpRequestCount += 1;
      response.writeHead(401).end();
    });
    await once(mcpServer.listen(0, "127.0.0.1"), "listening");
    const address = mcpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("expected loopback MCP server address");
    }
    const request = createRequest("thread-without-oauth-mcp");

    try {
      await run(request, undefined, {
        params: createParams(
          sessionFile,
          workspaceDir,
          mcpConfig(
            {
              ducktape: {
                transport: "streamable-http",
                url: `http://127.0.0.1:${address.port}/mcp`,
                auth: "oauth",
              },
            },
            { deny: ["ducktape__restricted"] },
          ),
        ),
        appServer: {
          ...createAppServerOptions(),
          connectionClass: "remote",
        },
      });
    } finally {
      await promisify(mcpServer.close.bind(mcpServer))();
    }

    expect(projectedServers(request)).toBeUndefined();
    expect(mcpRequestCount).toBe(0);
  });
});
