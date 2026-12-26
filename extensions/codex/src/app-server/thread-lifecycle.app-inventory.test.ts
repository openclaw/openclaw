import path from "node:path";
import type { EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAppInventoryCache } from "./app-inventory-cache.js";
import { codexAppInventoryResponse } from "./app-inventory.test-helpers.js";
import {
  ensureCodexAppServerClientRuntime,
  releaseCodexAppServerLiveThread,
  retainCodexAppServerLiveThread,
} from "./client-runtime.js";
import { CodexAppServerRpcError } from "./client.js";
import { threadStartResult } from "./codex-app-server.test-fixtures.js";
import { fingerprintCodexPolicy } from "./config-policy-json.js";
import type { CodexPluginConfig } from "./config.js";
import {
  appInfo,
  appSummary,
  codexPluginConfig,
  curatedPlugin,
  pluginDetail,
  pluginInstalled,
  pluginSummary,
} from "./plugin-inventory.test-helpers.js";
import { CodexPluginMetadataCache } from "./plugin-metadata-cache.js";
import { preparePluginThreadConfigForTest } from "./plugin-thread-config.test-helpers.js";
import { isJsonObject, type JsonObject } from "./protocol.js";
import { createCodexAppServerBindingStore, sessionBindingIdentity } from "./session-binding.js";
import { createCodexTestBindingStateStore } from "./session-binding.test-helpers.js";
import { createCodexTestModel, useAutoCleanupTempDirTracker } from "./test-support.js";
import { startOrResumeThread as startOrResumeThreadImpl } from "./thread-lifecycle-run.js";
import {
  createAppServerOptions,
  createLeasedCodexLifecycleHarness,
  createParams,
  resetThreadLifecycleTestFixtures,
} from "./thread-lifecycle.test-fixtures.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";

describe("Codex app inventory across physical process restart", () => {
  const appId = "connector_0123456789abcdef0123456789abcdef";
  const mailId = "connector_mail";
  const legacyId = "asdk_app_0123456789abcdef0123456789abcdef";
  const pluginName = "calendar";
  const mixedConfig = (enabled: boolean) =>
    codexPluginConfig({
      allow_all_plugins: true,
      plugins: { calendar: curatedPlugin(pluginName, { enabled }) },
    });
  const pluginConfig = codexPluginConfig({
    plugins: {
      calendar: curatedPlugin(pluginName, { enabled: true, allow_destructive_actions: false }),
    },
  });
  const authority: NonNullable<EmbeddedRunAttemptParams["scheduledRuntimeAuthority"]> = {
    version: 1,
    runtimeId: "codex",
    namespace: "codex.apps",
    payload: {
      version: 1,
      auth: { profileId: "openai:fixture", accountId: "fixture-account" },
      apps: [
        {
          id: appId,
          allowDestructiveActions: false,
          allowOpenWorld: true,
          destructiveApprovalMode: "deny",
          tools: { list: "prompt" },
        },
      ],
    },
  };
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  let tempDir = "";
  const processes: Array<{ close: () => void }> = [];

  beforeEach(() => {
    tempDir = tempDirs.make("openclaw-cold-app-inventory-");
  });
  afterEach(() => {
    for (const process of processes.splice(0)) {
      process.close();
    }
    resetThreadLifecycleTestFixtures();
    vi.restoreAllMocks();
  });

  async function fixture(
    initiallyScheduled: boolean,
    configuredPlugins: CodexPluginConfig = pluginConfig,
    nativeApps: JsonObject = {},
    manifestIds = [appId],
  ) {
    let scheduled = initiallyScheduled;
    const workspaceDir = path.join(tempDir, "workspace");
    const agentDir = path.join(tempDir, "agent");
    const params = createParams(
      path.join(tempDir, "session.jsonl"),
      workspaceDir,
      scheduled ? { tools: { web: { search: { enabled: false } } } } : {},
    );
    params.agentDir = agentDir;
    params.disableTools = false;
    params.provider = "openai";
    params.model = {
      ...createCodexTestModel("openai"),
      id: "gpt-5.6-luna",
      name: "gpt-5.6-luna",
    };
    params.modelId = params.model.id;
    params.scheduledRuntimeAuthority = scheduled ? authority : undefined;
    params.pluginHarnessToolPolicyRestricted = scheduled;
    const appServer = {
      ...createAppServerOptions(),
      connectionClass: "local-loopback" as const,
    };
    appServer.start = {
      ...appServer.start,
      env: { HOME: path.join(tempDir, "home"), CODEX_HOME: path.join(tempDir, "codex-home") },
    };
    const state = createCodexTestBindingStateStore();
    let bindingStore = createCodexAppServerBindingStore(state);
    const identity = sessionBindingIdentity({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
    });
    const durableThreads = new Map<string, JsonObject>();
    let sequence = 0;
    let processSequence = 0;
    let accountRevoked = false;
    const calls: Array<{ processId: string; method: string; params: JsonObject; loaded: boolean }> =
      [];
    const nativeLinkPolicy: JsonObject = {};
    const nativeApp = {
      enabled: true,
      tools: { list: { approval_mode: "auto" } },
      links: { account: nativeLinkPolicy },
    };
    const currentConfig: JsonObject = {
      mcp_servers: { inherited: { command: "synthetic-mcp" } },
      apps: {
        ...nativeApps,
        _default: { enabled: false },
        [appId]: nativeApp,
      },
    };

    async function createProcess(persistedThreadId?: string, plugins = configuredPlugins) {
      const processId = `process-${++processSequence}`;
      const loadedThreads = new Map<string, JsonObject>();
      const subscribedThreads = new Set<string>();
      const threadToolRevocations = new Set<string>();
      const disabledThreadApps = new Set<string>();
      const abort = new AbortController();
      const faults: {
        startupDeadlineMs?: number;
        missingInventoryThreadId?: string;
        missingAccountInventory?: boolean;
        missingOnResume?: boolean;
        failTargetedMailRead?: boolean;
        nextConfigRead?: "rpc" | "invalid";
        mailListing?: "error" | "empty";
        mailDisabledByDefault?: boolean;
        denyMailActivation?: boolean;
        mailReadWithdrawn?: boolean;
        pluginRpcFailure?: "plugin/read" | "plugin/installed";
        accountSnapshotCallable: boolean;
        beforeAccountRefresh?: () => Promise<void>;
        beforeInventory?: () => Promise<void>;
        beforeMcpAttestation?: () => Promise<void>;
        activeInheritedMcp?: boolean;
        unsubscribe?: Error;
      } = { accountSnapshotCallable: !accountRevoked };
      let closeError: Error | undefined;
      const appCache = new CodexAppInventoryCache();
      const metadataCache = new CodexPluginMetadataCache();
      const assertOpen = () => {
        if (closeError) {
          throw closeError;
        }
      };
      const reloadUserConfig = () => {
        for (const threadId of loadedThreads.keys()) {
          loadedThreads.set(
            threadId,
            mergeNativeFixtureConfig(currentConfig, durableThreads.get(threadId)!),
          );
        }
      };
      const fake = await createLeasedCodexLifecycleHarness({
        agentDir,
        persistedThreads: persistedThreadId ? [persistedThreadId] : [],
        unsubscribe: (threadId) => {
          calls.push({
            processId,
            method: "thread/unsubscribe",
            params: { threadId },
            loaded: loadedThreads.has(threadId),
          });
          if (faults.unsubscribe) {
            throw faults.unsubscribe;
          }
          const wasSubscribed = subscribedThreads.delete(threadId);
          return {
            status: !loadedThreads.has(threadId)
              ? "notLoaded"
              : wasSubscribed
                ? "unsubscribed"
                : "notSubscribed",
          };
        },
        respond: async (method, raw) => {
          assertOpen();
          const requestParams = isJsonObject(raw) ? raw : {};
          const threadId =
            typeof requestParams.threadId === "string" ? requestParams.threadId : undefined;
          calls.push({
            processId,
            method,
            params: requestParams,
            loaded: Boolean(threadId && loadedThreads.has(threadId)),
          });
          if (
            ["app/installed", "app/read", "mcpServerStatus/list"].includes(method) &&
            threadId &&
            !loadedThreads.has(threadId)
          ) {
            throw new CodexAppServerRpcError(
              { code: -32600, message: `thread not found: ${threadId}` },
              method,
            );
          }
          if (method === "skills/list") {
            return { data: [], errors: [] };
          }
          if (method === "config/read") {
            const fault = faults.nextConfigRead;
            delete faults.nextConfigRead;
            if (fault === "rpc") {
              throw new CodexAppServerRpcError(
                { code: -32603, message: "read unavailable" },
                method,
              );
            }
            if (fault === "invalid") {
              return { config: currentConfig, layers: [{ config: currentConfig }] };
            }
            return {
              config: currentConfig,
              origins: {},
              layers: [{ name: { type: "user" }, config: currentConfig }],
            };
          }
          if (method === "config/batchWrite") {
            throw new Error("App admission must not mutate saved native settings");
          }
          if (method === "configRequirements/read") {
            return { requirements: null };
          }
          const hasMail = Boolean(plugins.codexPlugins?.plugins?.mail);
          if (
            method === faults.pluginRpcFailure &&
            (method !== "plugin/read" || !hasMail || requestParams.pluginName === "mail")
          ) {
            throw new CodexAppServerRpcError(
              { code: -32603, message: "optional metadata unavailable" },
              method,
            );
          }
          if (method === "plugin/installed") {
            return pluginInstalled(
              (hasMail ? [pluginName, "mail"] : [pluginName]).map((name) => {
                const entry = pluginSummary(name, { installed: true, enabled: true });
                return faults.denyMailActivation && name === "mail"
                  ? Object.assign(entry, { availability: "DISABLED_BY_ADMIN" })
                  : entry;
              }),
            );
          }
          if (method === "plugin/read") {
            if (requestParams.pluginName === "mail") {
              return pluginDetail("mail", [appSummary(mailId)]);
            }
            return pluginDetail(
              pluginName,
              manifestIds.map((id) => appSummary(id)),
            );
          }
          if (method === "app/installed" || method === "app/read") {
            if (threadId) {
              await faults.beforeInventory?.();
            }
            assertOpen();
            const effective = threadId
              ? mergeNativeFixtureConfig(currentConfig, durableThreads.get(threadId)!)
              : currentConfig;
            const apps = isJsonObject(effective?.apps) ? effective.apps : {};
            const app = isJsonObject(apps[appId]) ? apps[appId] : {};
            if (!threadId && method === "app/installed" && requestParams.forceRefresh === true) {
              await faults.beforeAccountRefresh?.();
              faults.accountSnapshotCallable = !accountRevoked;
            }
            const callable = threadId ? !accountRevoked : faults.accountSnapshotCallable;
            const row = {
              ...appInfo(appId, !threadId || !accountRevoked),
              isEnabled:
                effective?.["features.apps"] !== false &&
                app.enabled === true &&
                !(threadId && disabledThreadApps.has(threadId)),
              toolSummaries: [
                {
                  name: "list",
                  title: null,
                  description: "List calendar entries.",
                  isEnabled: true,
                  disabledReason: null,
                  isReadOnly: true,
                },
              ],
            };
            const missing = threadId
              ? threadId === faults.missingInventoryThreadId
              : faults.missingAccountInventory;
            const rows = missing ? [] : [row];
            if (nativeApps[mailId]) {
              rows.push({
                ...row,
                ...appInfo(mailId, true),
                isEnabled: !faults.mailDisabledByDefault,
                toolSummaries: faults.mailReadWithdrawn
                  ? [{ ...row.toolSummaries[0]!, isReadOnly: false }]
                  : row.toolSummaries,
              });
            }
            if (method === "app/installed") {
              return codexAppInventoryResponse(
                method,
                rows,
                {
                  forceRefresh: requestParams.forceRefresh === true,
                },
                {
                  callableByAppId: {
                    [appId]: callable && row.isEnabled,
                    [mailId]: !faults.mailDisabledByDefault,
                  },
                },
              );
            }
            if (
              faults.failTargetedMailRead &&
              !threadId &&
              Array.isArray(requestParams.appIds) &&
              requestParams.appIds.length === 1 &&
              requestParams.appIds[0] === mailId
            ) {
              throw new Error("targeted Mail metadata unavailable");
            }
            return codexAppInventoryResponse(method, rows, {
              appIds: Array.isArray(requestParams.appIds)
                ? requestParams.appIds.filter((value): value is string => typeof value === "string")
                : [],
              includeTools: requestParams.includeTools === true,
            });
          }
          if (method === "mcpServerStatus/list") {
            if (faults.mailListing === "error" && !threadId) {
              throw new Error("tool listing unavailable");
            }
            if (threadId && requestParams.limit === undefined) {
              await faults.beforeMcpAttestation?.();
            }
            const effective = threadId
              ? mergeNativeFixtureConfig(currentConfig, durableThreads.get(threadId)!)
              : currentConfig;
            return {
              data: [
                ...(effective?.["features.apps"] === false
                  ? []
                  : [
                      {
                        name: "codex_apps",
                        serverInfo: { name: "codex_apps", version: "1" },
                        tools:
                          accountRevoked || (threadId && threadToolRevocations.has(threadId))
                            ? {}
                            : {
                                ...(hasMail && faults.mailListing !== "empty"
                                  ? {
                                      mail_list: {
                                        _meta: {
                                          connector_id: mailId,
                                          _codex_apps: {
                                            resource_uri: "/" + mailId + "/link/list",
                                          },
                                        },
                                        annotations: {
                                          readOnlyHint: true,
                                          destructiveHint: false,
                                          openWorldHint: false,
                                        },
                                      },
                                    }
                                  : {}),
                                list: {
                                  _meta: { connector_id: appId },
                                  annotations: { destructiveHint: false, openWorldHint: false },
                                },
                              },
                      },
                    ]),
                {
                  name: "inherited",
                  serverInfo: faults.activeInheritedMcp
                    ? { name: "inherited", version: "1" }
                    : null,
                  tools: {},
                },
              ],
              nextCursor: null,
            };
          }
          if (method === "thread/start") {
            const id = `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
            const config = isJsonObject(requestParams.config) ? requestParams.config : {};
            durableThreads.set(id, config);
            loadedThreads.set(id, mergeNativeFixtureConfig(currentConfig, config));
            subscribedThreads.add(id);
            return { ...threadStartResult(id, workspaceDir), model: params.modelId };
          }
          if (method === "thread/resume" && threadId) {
            if (faults.missingOnResume || !durableThreads.has(threadId)) {
              throw new CodexAppServerRpcError(
                { code: -32600, message: `no rollout found for thread id ${threadId}` },
                method,
              );
            }
            if (!loadedThreads.has(threadId)) {
              const config = isJsonObject(requestParams.config)
                ? requestParams.config
                : durableThreads.get(threadId)!;
              loadedThreads.set(threadId, mergeNativeFixtureConfig(currentConfig, config));
              durableThreads.set(threadId, config);
            }
            subscribedThreads.add(threadId);
            return { ...threadStartResult(threadId, workspaceDir), model: params.modelId };
          }
          if (method === "thread/delete" && threadId) {
            loadedThreads.delete(threadId);
            durableThreads.delete(threadId);
            return {};
          }
          throw new Error(`unexpected fixture RPC: ${method}`);
        },
      });
      const close = (error?: Error) => {
        closeError = error;
        loadedThreads.clear();
        subscribedThreads.clear();
        fake.client.close();
      };
      fake.client.addCloseHandler((client) => {
        closeError = client.getCloseError() ?? new Error("codex app-server client is closed");
      });
      ensureCodexAppServerClientRuntime(fake.client, { agentDir });
      processes.push({ close });
      const abandonClient = vi.fn(async () => close());
      const appCacheKey = "same-account-home-version";
      const prepareProvider = preparePluginThreadConfigForTest(
        plugins,
        appCacheKey,
        params.scheduledRuntimeAuthority,
      );
      const provider = () =>
        prepareProvider({
          requestTimeoutMs: appServer.requestTimeoutMs,
          startupDeadlineMs: faults.startupDeadlineMs,
          signal: abort.signal,
          client: fake.client,
          configCwd: workspaceDir,
          appCache,
          metadataCache,
          scheduledRuntimeAuthority: params.scheduledRuntimeAuthority,
        });
      return {
        ...fake,
        provider,
        metadataCache,
        close,
        loadedThreads,
        reloadUserConfig,
        subscribedThreads,
        threadToolRevocations,
        disabledThreadApps,
        abort,
        faults,
        abandonClient,
        run: () =>
          startOrResumeThreadImpl({
            client: fake.client,
            abandonClient,
            signal: abort.signal,
            params,
            cwd: workspaceDir,
            dynamicTools: [],
            appServer,
            bindingStore,
            userMcpServersEnabled: false,
            nativeCodeModeEnabled: !scheduled,
            ...(scheduled ? { webSearchAllowed: false, persistentWebSearchAllowed: false } : {}),
            hostSystemAgentActive: false,
            pluginThreadConfig: provider(),
          }),
      };
    }
    return {
      appServer,
      calls,
      createProcess,
      nativeApp,
      nativeLinkPolicy,
      readBinding: () => bindingStore.read(identity),
      useCalendarSchedule: () => {
        scheduled = true;
        params.trigger = "cron";
        params.scheduledRuntimeAuthority = authority;
        params.pluginHarnessToolPolicyRestricted = true;
      },
      recordHistory: (threadId: string) =>
        bindingStore.mutate(identity, {
          kind: "patch",
          threadId,
          patch: { historyCoveredThrough: "2026-10-01T00:00:00.000Z" },
        }),
      replaceBinding: async (threadId: string) => {
        const current = bindingStore.read(identity);
        if (!current) {
          throw new Error("fixture binding missing");
        }
        expect(
          await bindingStore.mutate(identity, {
            kind: "replace-thread",
            expectedThreadId: current.threadId,
            binding: { ...current, threadId },
          }),
        ).toBe(true);
      },
      restartStore: () => {
        bindingStore = createCodexAppServerBindingStore(state);
      },
      revokeAccount: () => {
        accountRevoked = true;
      },
    };
  }

  async function continuation(
    scheduled: boolean,
    lifecycle: string,
    configuredPlugins?: CodexPluginConfig,
    nativeApps?: JsonObject,
    manifestIds?: string[],
  ) {
    const f = await fixture(scheduled, configuredPlugins, nativeApps, manifestIds);
    const firstProcess = await f.createProcess();
    const first = await firstProcess.run();
    expect(first.pluginAppPolicyContext?.apps[appId]).toBeDefined();
    expect(firstProcess.loadedThreads.has(first.threadId)).toBe(true);
    if (lifecycle !== "cold") {
      expect(
        await retainCodexAppServerLiveThread(
          firstProcess.client,
          first.threadId,
          undefined,
          first.liveThreadConfigFingerprint,
        ),
      ).toBe(true);
      if (lifecycle === "unloaded-same-process") {
        expect(await releaseCodexAppServerLiveThread(firstProcess.client, first.threadId)).toBe(
          true,
        );
        expect(firstProcess.subscribedThreads.has(first.threadId)).toBe(false);
        expect(firstProcess.loadedThreads.has(first.threadId)).toBe(true);
        firstProcess.loadedThreads.delete(first.threadId);
        firstProcess.notify({
          method: "thread/closed",
          params: { threadId: first.threadId },
        });
      }
    } else {
      firstProcess.close();
      f.restartStore();
    }
    const process = lifecycle === "cold" ? await f.createProcess(first.threadId) : firstProcess;
    return { ...f, first, process };
  }

  it.each([{ lifecycle: "unloaded-same-process", scheduled: true }])(
    "preserves approved apps on $lifecycle continuation, scheduled=$scheduled",
    async ({ lifecycle, scheduled }) => {
      const f = await continuation(scheduled, lifecycle);
      const { first, process } = f;
      const boundary = f.calls.length;
      const requestBoundary = process.request.mock.calls.length;
      const second = await process.run();
      expect(
        process.request.mock.calls
          .slice(requestBoundary)
          .map(([method]) => method)
          .filter((method) => method.startsWith("thread/")),
      ).toEqual(lifecycle === "warm" ? [] : ["thread/read", "thread/resume"]);
      expect(second.threadId).toBe(first.threadId);
      if (lifecycle === "warm") {
        expect(f.calls.slice(boundary).some((call) => call.method === "thread/resume")).toBe(false);
      }
      if (scheduled) {
        expect(process.loadedThreads.get(second.threadId)).toMatchObject({
          apps: { [appId]: { tools: { list: { enabled: true, approval_mode: "prompt" } } } },
        });
      }
      expect(f.readBinding()?.pluginAppPolicyContext?.apps[appId]).toMatchObject({
        allowDestructiveActions: false,
      });
      const scopedReads = f.calls
        .slice(boundary)
        .filter(
          (call) =>
            ["app/installed", "app/read", "mcpServerStatus/list"].includes(call.method) &&
            call.params.threadId,
        );
      expect(scopedReads.length).toBeGreaterThan(0);
      expect(scopedReads.every((call) => call.loaded)).toBe(true);
      expect(
        scopedReads.some(
          (call) => call.method === "app/installed" && call.params.threadId === second.threadId,
        ),
      ).toBe(true);
      if (scheduled) {
        expect(
          scopedReads.some(
            (call) =>
              call.method === "mcpServerStatus/list" && call.params.threadId === second.threadId,
          ),
        ).toBe(true);
      }
    },
  );

  it("reuses a negative readiness repair across unchanged warm turns", async () => {
    const f = await fixture(false);
    f.revokeAccount();
    const process = await f.createProcess();
    const first = await process.run();
    expect(first.pluginAppPolicyContext?.apps).toEqual({});
    const boundary = f.calls.length;
    let current = first;
    for (let turn = 0; turn < 3; turn++) {
      expect(
        await retainCodexAppServerLiveThread(
          process.client,
          current.threadId,
          current.liveThreadOwnership?.release,
          current.liveThreadConfigFingerprint,
        ),
      ).toBe(true);
      const next = await process.run();
      expect(next.threadId).toBe(first.threadId);
      expect(next.pluginAppPolicyContext?.apps).toEqual({});
      current = next;
    }
    expect(
      f.calls
        .slice(boundary)
        .filter((call) => call.method === "app/installed" && call.params.forceRefresh === true),
    ).toHaveLength(1);
    expect(f.readBinding()?.pluginAppPolicyContext?.apps).toEqual({});
  });

  it("preserves excluded native app denials on non-ask warm continuation", async () => {
    const f = await continuation(false, "warm", codexPluginConfig({ allow_all_plugins: true }), {
      excluded: { enabled: true },
    });
    const boundary = f.calls.length;
    const second = await f.process.run();
    expect(second.threadId).toBe(f.first.threadId);
    expect(
      f.calls
        .slice(boundary)
        .some((call) => ["thread/resume", "thread/unsubscribe"].includes(call.method)),
    ).toBe(false);
    expect(f.process.loadedThreads.get(second.threadId)).toMatchObject({
      apps: { [appId]: { enabled: true }, excluded: { enabled: false } },
    });
  });

  it.each(["cold", "warm"])(
    "reconfigures the %s thread when native ask override keys change",
    async (lifecycle) => {
      const f = await continuation(
        false,
        lifecycle,
        codexPluginConfig({ allow_all_plugins: true, allow_destructive_actions: "ask" }),
      );
      expect(f.first.pluginAppPolicyContext?.apps[appId]).toMatchObject({
        source: "account",
        destructiveApprovalMode: "ask",
      });
      f.nativeLinkPolicy.approvals_reviewer = "auto_review";
      if (lifecycle === "warm") {
        f.process.reloadUserConfig();
        expect(f.process.loadedThreads.get(f.first.threadId)).toMatchObject({
          apps: { [appId]: { links: { account: { approvals_reviewer: "auto_review" } } } },
        });
      }
      const boundary = f.calls.length;
      const second = await f.process.run();
      expect(f.nativeLinkPolicy.approvals_reviewer).toBe("auto_review");
      const writes = f.calls.slice(boundary).filter((call) => call.method === "config/batchWrite");
      expect(writes).toHaveLength(0);
      if (lifecycle === "cold") {
        expect(second.threadId).toBe(f.first.threadId);
      } else {
        expect(second.threadId).not.toBe(f.first.threadId);
      }
      expect(f.readBinding()?.pluginAppPolicyContext?.apps[appId]).toMatchObject({
        source: "account",
        destructiveApprovalMode: "ask",
      });
      expect(f.process.loadedThreads.get(second.threadId)).toMatchObject({
        apps: {
          [appId]: {
            enabled: true,
            approvals_reviewer: "user",
            links: { account: { approvals_reviewer: "user", default_tools_approval_mode: "auto" } },
          },
        },
      });
      expect(
        await retainCodexAppServerLiveThread(
          f.process.client,
          second.threadId,
          undefined,
          second.liveThreadConfigFingerprint,
        ),
      ).toBe(true);
      f.process.reloadUserConfig();
      const third = await f.process.run();
      expect(third.threadId).toBe(second.threadId);
      expect(f.process.loadedThreads.get(third.threadId)).toMatchObject({
        apps: { [appId]: { links: { account: { approvals_reviewer: "user" } } } },
      });
    },
  );

  it.each([
    { lifecycle: "cold", scheduled: false, scope: "thread" },
    { lifecycle: "warm", scheduled: true, scope: "thread" },
    { lifecycle: "warm", scheduled: false, scope: "replacement" },
  ])(
    "contains $lifecycle $scope inventory timeouts, scheduled=$scheduled",
    async ({ lifecycle, scheduled, scope }) => {
      const f = await continuation(
        scheduled,
        lifecycle,
        scope === "replacement"
          ? pluginConfig
          : codexPluginConfig({ allow_all_plugins: true, allow_destructive_actions: "ask" }),
      );
      const binding = f.readBinding();
      const release = createDeferred<void>();
      if (scope === "replacement") {
        f.process.faults.missingInventoryThreadId = f.first.threadId;
        f.process.faults.beforeAccountRefresh = () => release.promise;
      } else {
        f.process.faults.beforeInventory = () => release.promise;
      }
      f.appServer.requestTimeoutMs = 400;
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const boundary = f.calls.length;
      try {
        if (scheduled) {
          await expect(f.process.run()).rejects.toThrow(
            "Codex app policy verification exceeded its 100 ms startup budget",
          );
          expect(f.readBinding()).toEqual(binding);
          expect(f.calls.slice(boundary).some((call) => call.method === "thread/start")).toBe(
            false,
          );
          return;
        }
        const second = await f.process.run();
        const refreshes = f.calls
          .slice(boundary)
          .filter(
            (call) =>
              call.method === "app/installed" && !call.params.threadId && call.params.forceRefresh,
          );
        if (scope === "replacement") {
          expect(refreshes).toHaveLength(1);
        }
        expect(second.threadId).not.toBe(f.first.threadId);
        expect(f.readBinding()?.threadId).toBe(second.threadId);
        expect(f.readBinding()?.pluginAppPolicyContext?.apps).toEqual({});
        expect(f.process.loadedThreads.get(second.threadId)).toMatchObject({
          "features.apps": false,
          apps: { _default: { enabled: false }, [appId]: { enabled: true } },
        });
        const mcp = await f.process.client.request("mcpServerStatus/list", {
          threadId: second.threadId,
        });
        expect(mcp.data).not.toContainEqual(expect.objectContaining({ name: "codex_apps" }));
        expect(f.process.subscribedThreads.has(f.first.threadId)).toBe(false);
        expect(
          f.calls.slice(boundary).filter((call) => call.method === "thread/start"),
        ).toHaveLength(1);
      } finally {
        f.process.abort.abort();
        release.resolve();
      }
    },
  );

  it.each([
    { lifecycle: "warm", account: "restored" },
    {
      lifecycle: "warm",
      account: "restored via SDK manifest",
      manifestIds: [legacyId],
    },
    { lifecycle: "cold", account: "restored" },
    { lifecycle: "warm", account: "revoked" },
    { lifecycle: "cold", account: "revoked" },
  ])(
    "forces a fresh account snapshot on $lifecycle replacement: $account",
    async ({ lifecycle, account, manifestIds }) => {
      const f = await continuation(false, lifecycle, pluginConfig, undefined, manifestIds);
      if (account === "revoked") {
        f.revokeAccount();
      } else {
        f.process.faults.missingInventoryThreadId = f.first.threadId;
        f.process.faults.accountSnapshotCallable = false;
      }
      const boundary = f.calls.length;
      const second = await f.process.run();
      expect(second.threadId).not.toBe(f.first.threadId);
      expect(f.readBinding()?.threadId).toBe(second.threadId);
      const reads = f.calls
        .slice(boundary)
        .filter((call) => ["app/installed", "app/read"].includes(call.method));
      const installed = reads.filter((call) => call.method === "app/installed");
      expect(
        installed.filter((call) => !call.params.threadId).map((call) => call.params.forceRefresh),
      ).toEqual(lifecycle === "cold" ? [false, true] : [true]);
      expect(installed.some((call) => call.params.threadId === f.first.threadId)).toBe(true);
      expect(reads.every((call) => !call.params.threadId || call.loaded)).toBe(true);
      const config = f.process.loadedThreads.get(second.threadId);
      if (account !== "revoked") {
        expect(f.readBinding()?.pluginAppPolicyContext?.apps[appId]).toBeDefined();
        expect(config).toMatchObject({ apps: { [appId]: { enabled: true } } });
        expect(installed.some((call) => call.params.threadId === second.threadId)).toBe(true);
      } else {
        expect(second.pluginAppPolicyContext?.apps).toEqual({});
        expect(f.readBinding()?.pluginAppPolicyContext?.apps).toEqual({});
        expect(config?.["features.apps"]).toBe(false);
      }
    },
  );

  it.each(["cold"])(
    "rejects active inherited MCP servers on a scheduled %s continuation",
    async (lifecycle) => {
      const f = await continuation(true, lifecycle);
      const previousBinding = f.readBinding();
      f.process.faults.activeInheritedMcp = true;
      const boundary = f.calls.length;
      await expect(f.process.run()).rejects.toThrow(
        "restricted-tool-surface MCP attestation found active server inherited",
      );
      expect(f.readBinding()).toEqual(previousBinding);
      expect(f.process.subscribedThreads.has(f.first.threadId)).toBe(false);
      expect(f.process.loadedThreads.has(f.first.threadId)).toBe(true);
      expect(f.calls.slice(boundary).some((call) => call.method === "thread/start")).toBe(false);
    },
  );

  it("fences warm ownership revoked during restricted MCP attestation", async () => {
    const f = await continuation(true, "warm");
    const previousBinding = f.readBinding();
    f.process.faults.beforeMcpAttestation = async () => {
      f.process.notify({ method: "thread/closed", params: { threadId: f.first.threadId } });
    };
    await expect(f.process.run()).rejects.toThrow("Codex warm thread ownership changed");
    expect(f.readBinding()).toEqual(previousBinding);
  });

  it.each([
    { lifecycle: "cold", fault: "abort" },
    { lifecycle: "warm", fault: "replacement" },
  ])("fences $fault during $lifecycle loaded-thread admission", async ({ lifecycle, fault }) => {
    const f = await continuation(false, lifecycle);
    const previousBinding = f.readBinding();
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const replacementId = "00000000-0000-4000-8000-000000000099";
    f.process.faults.beforeInventory = async () => {
      f.process.faults.beforeInventory = undefined;
      entered.resolve();
      await release.promise;
      if (fault === "replacement") {
        await f.replaceBinding(replacementId);
      }
    };
    const boundary = f.calls.length;
    const pending = f.process.run();
    const rejected = expect(pending).rejects.toThrow(
      fault === "abort" ? "admission cancelled" : "Codex thread binding changed",
    );
    await entered.promise;
    if (fault === "abort") {
      f.process.abort.abort(new Error("admission cancelled"));
    }
    release.resolve();
    await rejected;
    expect(f.readBinding()).toEqual(
      fault === "abort" ? previousBinding : { ...previousBinding, threadId: replacementId },
    );
    expect(f.process.subscribedThreads.has(f.first.threadId)).toBe(false);
    expect(f.calls.slice(boundary).some((call) => call.method === "thread/start")).toBe(false);
  });

  it.each([
    { source: "plugin", missing: "neither", disconnected: false },
    { source: "plugin", missing: "thread", disconnected: false },
    { source: "plugin", missing: "both", disconnected: false },
    { source: "account", missing: "neither", disconnected: false },
    { source: "account", missing: "both", disconnected: false },
    { source: "account", missing: "both", disconnected: true },
    { source: "plugin", missing: "both", disconnected: true },
    { source: "plugin", missing: "both", disconnected: "timeout" },
    { source: "legacy", missing: "thread", disconnected: false },
    { source: "legacy", missing: "both", disconnected: true },
  ])(
    "keeps the cold thread after $source app loss (missing: $missing, disconnected: $disconnected)",
    async ({ source, missing, disconnected }) => {
      const f = await continuation(
        false,
        "cold",
        source === "account" ? codexPluginConfig({ allow_all_plugins: true }) : pluginConfig,
        {},
        source === "legacy" ? [legacyId] : undefined,
      );
      if (disconnected) {
        f.revokeAccount();
      } else {
        f.nativeApp.enabled = false;
      }
      if (missing !== "neither") {
        f.process.faults.missingInventoryThreadId = f.first.threadId;
      }
      f.process.faults.missingAccountInventory = missing === "both";
      const release = createDeferred<void>();
      const recover = vi.fn(async () => {
        f.process.faults.missingAccountInventory = false;
      });
      if (source === "legacy" && disconnected) {
        f.process.faults.beforeInventory = async () => {
          f.process.faults.beforeAccountRefresh = recover;
        };
      }
      if (disconnected === "timeout") {
        f.appServer.requestTimeoutMs = 400;
        f.process.faults.beforeInventory = async () => {
          f.process.faults.beforeAccountRefresh = () => release.promise;
        };
      }
      const boundary = f.calls.length;
      const second = await f.process.run().finally(() => release.resolve());
      expect(second.threadId).toBe(f.first.threadId);
      expect(f.readBinding()?.threadId).toBe(f.first.threadId);
      expect(f.process.subscribedThreads.has(f.first.threadId)).toBe(true);
      expect(f.process.loadedThreads.get(second.threadId)?.["features.apps"]).toBe(false);
      expect(second.pluginAppPolicyContext?.apps).toEqual({});
      expect(f.readBinding()?.pluginAppPolicyContext?.apps).toEqual({});
      const calls = f.calls.slice(boundary);
      const loaded = calls.findIndex(({ method }) => method === "thread/resume");
      expect(loaded).toBeGreaterThanOrEqual(0);
      expect(
        calls.some((call) => ["thread/unsubscribe", "thread/start"].includes(call.method)),
      ).toBe(false);
      const refreshes = (slice: typeof calls) =>
        slice
          .filter(({ method, params }) => method === "app/installed" && !params.threadId)
          .map(({ params }) => params.forceRefresh);
      expect(refreshes(calls.slice(0, loaded))).toEqual(
        source === "account" ? [true] : missing === "both" ? [false, true] : [false],
      );
      expect(refreshes(calls.slice(loaded))).toEqual(disconnected ? [true] : []);
      if (source === "legacy") {
        if (disconnected) {
          expect(recover).toHaveBeenCalledOnce();
        } else {
          expect(
            calls
              .filter(({ method, params }) => method === "app/installed" && params.threadId)
              .map(({ params }) => [params.threadId, params.forceRefresh]),
          ).toEqual([
            [f.first.threadId, false],
            [f.first.threadId, true],
          ]);
        }
      }
    },
  );

  it("leaves startup time for a replacement when a forced lookup stalls", async () => {
    const f = await continuation(false, "warm", pluginConfig);
    const release = createDeferred<void>();
    const refresh = vi.fn(() => release.promise);
    f.process.faults.missingInventoryThreadId = f.first.threadId;
    f.process.faults.beforeAccountRefresh = refresh;
    f.appServer.requestTimeoutMs = 60_000;
    const remainingMs = 800;
    f.process.faults.startupDeadlineMs = performance.now() + remainingMs;
    const startup = setTimeout(
      () => f.process.abort.abort(new Error("startup elapsed")),
      remainingMs,
    );
    try {
      const second = await f.process.run();
      expect(refresh).toHaveBeenCalledOnce();
      expect(f.process.abort.signal.aborted).toBe(false);
      expect(second.threadId).not.toBe(f.first.threadId);
      expect(f.process.loadedThreads.get(second.threadId)?.["features.apps"]).toBe(false);
      expect(f.readBinding()?.pluginAppPolicyContext?.apps).toEqual({});
    } finally {
      clearTimeout(startup);
      release.resolve();
    }
  });

  it("retains the original v2 connector fingerprint on warm reuse and after reopening the store", async () => {
    const f = await continuation(false, "warm", pluginConfig);
    const config = await f.process.provider().build({ threadId: f.first.threadId });
    expect(Object.values(config.policyContext.pluginAppIds).flat()).toContain(appId);
    const original = fingerprintCodexPolicy({
      version: 2,
      inputFingerprint: config.inputFingerprint,
      configPatch: config.configPatch ?? null,
      policyContext: config.policyContext,
    });
    expect(f.readBinding()?.pluginAppsFingerprint).toBe(original);
    const boundary = f.calls.length;
    expect((await f.process.run()).threadId).toBe(f.first.threadId);
    expect(f.process.subscribedThreads.has(f.first.threadId)).toBe(true);
    f.process.close();
    f.restartStore();
    expect(f.readBinding()?.pluginAppsFingerprint).toBe(original);
    const cold = await f.createProcess(f.first.threadId);
    expect((await cold.run()).threadId).toBe(f.first.threadId);
    expect(f.readBinding()?.pluginAppsFingerprint).toBe(original);
    expect(f.readBinding()?.pluginAppPolicyContext?.apps[appId]).toBeDefined();
    expect(f.calls.slice(boundary).some(({ method }) => method === "thread/start")).toBe(false);
  });

  it("does not recover predecessor Mail after verifying the Calendar-only scheduled policy", async () => {
    const f = await fixture(false, codexPluginConfig({ allow_all_plugins: true }), {
      [mailId]: { enabled: true },
    });
    const chat = await f.createProcess();
    const first = await chat.run();
    expect(Object.keys(first.pluginAppPolicyContext?.apps ?? {}).toSorted()).toEqual(
      [appId, mailId].toSorted(),
    );
    chat.close();
    f.restartStore();
    f.useCalendarSchedule();
    const next = await f.createProcess(first.threadId);
    const extra = createDeferred<void>();
    const refresh = vi
      .fn(async () => {})
      .mockResolvedValueOnce(undefined)
      .mockImplementation(() => extra.promise);
    next.faults.beforeAccountRefresh = refresh;
    f.appServer.requestTimeoutMs = 400;
    const second = await next.run().finally(() => extra.resolve());
    expect(refresh).toHaveBeenCalledOnce();
    expect(Object.keys(second.pluginAppPolicyContext?.apps ?? {})).toEqual([appId]);
    expect(Object.keys(f.readBinding()?.pluginAppPolicyContext?.apps ?? {})).toEqual([appId]);
    expect(next.loadedThreads.get(second.threadId)?.apps).not.toMatchObject({
      [mailId]: { enabled: true },
    });
  });

  it("does not detach a second plugin-only lookup after a failed forced recovery", async () => {
    const f = await continuation(false, "warm", pluginConfig);
    f.process.faults.missingInventoryThreadId = f.first.threadId;
    const refresh = vi.fn(async () => {}).mockRejectedValueOnce(new Error("inventory unavailable"));
    f.process.faults.beforeAccountRefresh = refresh;
    const second = await f.process.run();
    expect(refresh).toHaveBeenCalledOnce();
    expect(second.threadId).not.toBe(f.first.threadId);
    expect(f.process.loadedThreads.get(second.threadId)?.["features.apps"]).toBe(false);
    expect(f.readBinding()?.pluginAppPolicyContext?.apps).toEqual({});
  });

  it.each([
    ["error", "verified", true],
    ["empty", "verified", false],
    ["plugin/read", "verified", true],
    ["plugin/read", "shared", true],
    ["plugin/read", "activation denied", false],
    ["plugin/read", "off by default", true],
    ["plugin/read", "withdrawn", false],
    ["error", "withdrawn", false],
  ] as const)(
    "recovers Calendar after %s with Mail %s (read enabled: %s)",
    async (failure, state, readable) => {
      const config = codexPluginConfig({
        plugins: {
          calendar: curatedPlugin(pluginName, { enabled: true }),
          mail: curatedPlugin("mail", { enabled: true, read_only: true }),
        },
      });
      const f = await continuation(
        false,
        "warm",
        config,
        { [mailId]: state === "off by default" ? {} : { enabled: true } },
        state === "shared" ? [appId, mailId] : [appId],
      );
      const owner = f.process;
      expect(f.first.pluginAppPolicyContext?.apps[mailId]?.readOnlyTools?.mail_list?.enabled).toBe(
        true,
      );
      owner.faults.missingInventoryThreadId = f.first.threadId;
      owner.faults.beforeAccountRefresh = async () => {
        owner.faults.denyMailActivation = state === "activation denied";
        owner.faults.mailDisabledByDefault =
          state === "off by default" || owner.faults.denyMailActivation;
        owner.faults.mailReadWithdrawn = state === "withdrawn";
        if (failure === "plugin/read") {
          owner.metadataCache.clear();
          owner.faults.pluginRpcFailure = failure;
        } else {
          owner.faults.mailListing = failure;
        }
      };
      const second = await owner.run();
      expect(second.threadId).not.toBe(f.first.threadId);
      const apps = owner.loadedThreads.get(second.threadId)?.apps;
      expect(apps).toMatchObject({ [appId]: { enabled: true } });
      const mail = f.readBinding()?.pluginAppPolicyContext?.apps[mailId];
      if (state === "activation denied") {
        expect(mail).toBeUndefined();
        expect(apps).not.toMatchObject({ [mailId]: { enabled: true } });
        return;
      }
      expect(mail).toBeDefined();
      expect(mail?.readOnlyTools?.mail_list?.enabled === true).toBe(readable);
      expect(apps).toMatchObject({ [mailId]: { default_tools_enabled: false } });
      if (readable) {
        expect(apps).toMatchObject({
          [mailId]: { default_tools_enabled: false, tools: { mail_list: { enabled: true } } },
        });
      }
    },
  );

  it.each(["plugin/read", "plugin/installed"] as const)(
    "keeps only scoped Mail when optional %s fails after the forced lookup",
    async (method) => {
      const f = await continuation(false, "warm", pluginConfig, { [mailId]: { enabled: true } }, [
        mailId,
        appId,
      ]);
      const { first, process: owner } = f;
      expect(Object.keys(first.pluginAppPolicyContext?.apps ?? {}).toSorted()).toEqual(
        [appId, mailId].toSorted(),
      );
      owner.faults.missingInventoryThreadId = first.threadId;
      const refresh = vi.fn(async () => {
        owner.metadataCache.clear();
        owner.faults.pluginRpcFailure = method;
      });
      owner.faults.beforeAccountRefresh = refresh;
      const boundary = f.calls.length;
      const second = await owner.run();
      expect(refresh).toHaveBeenCalledOnce();
      const calls = f.calls.slice(boundary);
      const forced = calls.findIndex(
        (call) =>
          call.method === "app/installed" && call.params.forceRefresh && !call.params.threadId,
      );
      expect(forced).toBeGreaterThanOrEqual(0);
      expect(calls.slice(forced + 1).some((call) => call.method === method)).toBe(true);
      expect(second.threadId).not.toBe(first.threadId);
      expect(Object.keys(second.pluginAppPolicyContext?.apps ?? {})).toEqual([mailId]);
      expect(Object.keys(f.readBinding()?.pluginAppPolicyContext?.apps ?? {})).toEqual([mailId]);
      const apps = owner.loadedThreads.get(second.threadId)?.apps;
      expect(apps).toMatchObject({ [mailId]: { enabled: true } });
      expect(apps).not.toMatchObject({ [appId]: { enabled: true } });
    },
  );

  it.each(["timeout", "error"])(
    "attests only scoped Mail on an account %s during replacement",
    async (failure) => {
      const f = await continuation(false, "warm", codexPluginConfig({ allow_all_plugins: true }), {
        [mailId]: { enabled: true },
      });
      expect(Object.keys(f.first.pluginAppPolicyContext?.apps ?? {}).toSorted()).toEqual(
        [appId, mailId].toSorted(),
      );
      const release = createDeferred<void>();
      const refresh = vi.fn(async () => {
        if (failure === "error") {
          throw new Error("account inventory unavailable");
        }
        await release.promise;
      });
      f.process.faults.missingInventoryThreadId = f.first.threadId;
      f.process.faults.beforeAccountRefresh = refresh;
      if (failure === "timeout") {
        f.appServer.requestTimeoutMs = 400;
      }
      const boundary = f.calls.length;
      const second = await f.process.run().finally(() => release.resolve());
      expect(refresh).toHaveBeenCalledOnce();
      expect(second.threadId).not.toBe(f.first.threadId);
      expect(f.readBinding()?.threadId).toBe(second.threadId);
      expect(Object.keys(second.pluginAppPolicyContext?.apps ?? {})).toEqual([mailId]);
      expect(Object.keys(f.readBinding()?.pluginAppPolicyContext?.apps ?? {})).toEqual([mailId]);
      const apps = f.process.loadedThreads.get(second.threadId)?.apps;
      expect(apps).toMatchObject({ [mailId]: { enabled: true } });
      expect(apps).not.toMatchObject({ [appId]: { enabled: true } });
      expect(f.calls.slice(boundary)).toContainEqual(
        expect.objectContaining({
          method: "app/installed",
          params: expect.objectContaining({ threadId: second.threadId }),
        }),
      );
    },
  );

  it.each([
    ["cold", "inventory"],
    ["cold", "rpc"],
    ["cold", "invalid"],
    ["warm", "rpc"],
    ["warm", "invalid"],
  ] as const)("handles %s recovery with a failed %s check", async (lifecycle, fault) => {
    const cold = lifecycle === "cold";
    const f = await continuation(false, lifecycle, codexPluginConfig({ allow_all_plugins: true }), {
      [mailId]: { enabled: true },
    });
    expect(f.first.pluginAppPolicyContext?.apps[mailId]).toBeDefined();
    const { faults } = f.process;
    faults.missingAccountInventory = cold;
    faults.missingInventoryThreadId = f.first.threadId;
    const refresh = vi.fn(async () => {
      if (fault === "inventory") {
        throw new Error("account inventory unavailable");
      }
      faults.nextConfigRead = fault;
    });
    if (cold) {
      faults.beforeInventory = async () => {
        faults.beforeAccountRefresh = refresh;
      };
    } else {
      faults.beforeAccountRefresh = refresh;
    }
    const boundary = f.calls.length;
    if (fault === "invalid") {
      await expect(f.process.run()).rejects.toThrow(/invalid config layer source/);
      expect(f.calls.slice(boundary).some(({ method }) => method === "thread/start")).toBe(false);
    } else {
      const second = await f.process.run();
      expect(Object.keys(f.readBinding()?.pluginAppPolicyContext?.apps ?? {})).toEqual([mailId]);
      expect(f.process.loadedThreads.get(second.threadId)?.apps).toMatchObject({
        [mailId]: { enabled: true },
      });
      if (cold) {
        expect(second.threadId).toBe(f.first.threadId);
        expect(f.process.subscribedThreads.has(second.threadId)).toBe(true);
        const calls = f.calls.slice(boundary);
        expect(
          calls.some(({ method }) => method === "thread/unsubscribe" || method === "thread/start"),
        ).toBe(false);
        const resume = calls.findIndex(({ method }) => method === "thread/resume");
        expect(resume).toBeGreaterThanOrEqual(0);
        expect(
          calls
            .slice(resume)
            .some(
              ({ method, params }) =>
                method === "app/installed" && !params.threadId && params.forceRefresh,
            ),
        ).toBe(true);
        if (fault === "rpc") {
          const lastRead = calls.findLastIndex(({ method }) => method === "config/read");
          expect(lastRead).toBeGreaterThan(0);
          expect(calls.slice(lastRead + 1)).toContainEqual(
            expect.objectContaining({
              method: "app/installed",
              loaded: true,
              params: expect.objectContaining({ threadId: second.threadId, forceRefresh: false }),
            }),
          );
        }
      } else {
        expect(second.threadId).not.toBe(f.first.threadId);
      }
    }
    expect(refresh).toHaveBeenCalledOnce();
    expect(faults.nextConfigRead).toBeUndefined();
  });

  it("recovers mixed plugin and account apps from a single complete inventory", async () => {
    const f = await continuation(
      false,
      "cold",
      mixedConfig(true),
      { [mailId]: { enabled: true } },
      [mailId],
    );
    expect(f.first.pluginAppPolicyContext?.apps[mailId]).toMatchObject({ configKey: "calendar" });
    expect(f.first.pluginAppPolicyContext?.apps[appId]?.source).toBe("account");
    f.process.faults.missingAccountInventory = true;
    f.process.faults.missingInventoryThreadId = f.first.threadId;
    let boundary = 0;
    f.process.faults.beforeInventory = async () => {
      f.process.faults.beforeAccountRefresh = async () => {
        if (boundary === 0) {
          boundary = f.calls.length - 1;
        }
        f.process.faults.failTargetedMailRead = true;
        f.process.faults.missingAccountInventory = false;
      };
    };
    const second = await f.process.run();
    expect(boundary).toBeGreaterThan(0);
    expect(second.threadId).not.toBe(f.first.threadId);
    expect(f.process.loadedThreads.get(second.threadId)?.apps).toMatchObject({
      [mailId]: { enabled: true },
      [appId]: { enabled: true },
    });
    expect(f.readBinding()?.pluginAppPolicyContext?.apps[mailId]).toMatchObject({
      configKey: "calendar",
    });
    expect(f.readBinding()?.pluginAppPolicyContext?.apps[appId]?.source).toBe("account");
    const account = f.calls.slice(boundary).filter(({ params }) => !params.threadId);
    expect(account.filter(({ method }) => method === "app/installed")).toHaveLength(1);
    expect(
      account.filter(({ method }) => method === "app/read").map(({ params }) => params.appIds),
    ).toEqual([expect.arrayContaining([mailId, appId])]);
  });

  it("keeps the configured plugin without refreshing an opted-out account grant", async () => {
    const f = await fixture(
      false,
      codexPluginConfig({
        allow_all_plugins: true,
        plugins: {
          calendar: curatedPlugin(pluginName, { enabled: true, allow_destructive_actions: false }),
        },
      }),
      { [mailId]: { enabled: true } },
    );
    const initial = await f.createProcess();
    const first = await initial.run();
    expect(first.pluginAppPolicyContext?.apps[mailId]?.source).toBe("account");
    expect(first.pluginAppPolicyContext?.apps[appId]).toBeDefined();
    initial.close();
    f.restartStore();
    const next = await f.createProcess(first.threadId, pluginConfig);
    const forced = vi.fn(async () => {
      throw new Error("unexpected account refresh");
    });
    next.faults.beforeAccountRefresh = forced;
    const second = await next.run();
    expect(second.threadId).not.toBe(first.threadId);
    expect(forced).not.toHaveBeenCalled();
    expect(Object.keys(f.readBinding()?.pluginAppPolicyContext?.apps ?? {})).toEqual([appId]);
    expect(next.loadedThreads.get(second.threadId)?.apps).toMatchObject({
      [appId]: { enabled: true },
    });
  });

  it("keeps recovered account apps when a previously admitted plugin is disabled", async () => {
    const f = await fixture(false, mixedConfig(true), { [mailId]: { enabled: true } }, [mailId]);
    const initial = await f.createProcess();
    const first = await initial.run();
    expect(first.pluginAppPolicyContext?.apps[mailId]).toMatchObject({ configKey: "calendar" });
    expect(first.pluginAppPolicyContext?.apps[appId]?.source).toBe("account");
    initial.close();
    f.restartStore();
    const next = await f.createProcess(first.threadId, mixedConfig(false));
    next.faults.missingInventoryThreadId = first.threadId;
    next.faults.missingAccountInventory = true;
    const refresh = vi
      .fn(async () => {
        next.faults.missingAccountInventory = false;
      })
      .mockResolvedValueOnce(undefined);
    next.faults.beforeAccountRefresh = refresh;
    const second = await next.run();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(second.threadId).not.toBe(first.threadId);
    expect(Object.keys(second.pluginAppPolicyContext?.apps ?? {})).toEqual([appId]);
    expect(next.loadedThreads.get(second.threadId)?.apps).toMatchObject({
      [appId]: { enabled: true },
    });
    expect(Object.keys(f.readBinding()?.pluginAppPolicyContext?.apps ?? {})).toEqual([appId]);
  });

  it("uses the completed account snapshot after the initial mixed refresh fails", async () => {
    const f = await continuation(
      false,
      "warm",
      mixedConfig(true),
      { [mailId]: { enabled: true } },
      [mailId],
    );
    expect(f.first.pluginAppPolicyContext?.apps[appId]?.source).toBe("account");
    expect(f.first.pluginAppPolicyContext?.apps[mailId]).toMatchObject({ configKey: "calendar" });
    f.process.faults.missingInventoryThreadId = f.first.threadId;
    const refresh = vi.fn(async () => {}).mockRejectedValueOnce(new Error("refresh unavailable"));
    f.process.faults.beforeAccountRefresh = refresh;
    const second = await f.process.run();
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(second.threadId).not.toBe(f.first.threadId);
    expect(f.process.loadedThreads.get(second.threadId)?.apps).toMatchObject({
      [mailId]: { enabled: true },
      [appId]: { enabled: true },
    });
    expect(f.readBinding()?.pluginAppPolicyContext?.apps[appId]?.source).toBe("account");
    expect(f.readBinding()?.pluginAppPolicyContext?.apps[mailId]).toMatchObject({
      configKey: "calendar",
    });
  });

  it("uses the recovered account app despite an unrelated disabled plugin's empty cache", async () => {
    const f = await continuation(false, "cold", mixedConfig(false), {}, [mailId]);
    expect(f.first.pluginAppPolicyContext?.apps[appId]?.source).toBe("account");
    f.process.faults.missingAccountInventory = true;
    f.process.faults.missingInventoryThreadId = f.first.threadId;
    const recovered = vi.fn(async () => {
      f.process.faults.missingAccountInventory = false;
    });
    f.process.faults.beforeInventory = async () => {
      f.process.faults.beforeAccountRefresh = recovered;
    };
    const second = await f.process.run();
    expect(recovered).toHaveBeenCalledOnce();
    expect(second.threadId).not.toBe(f.first.threadId);
    expect(f.process.loadedThreads.get(second.threadId)?.apps).toMatchObject({
      [appId]: { enabled: true },
    });
    expect(f.readBinding()?.pluginAppPolicyContext?.apps[appId]?.source).toBe("account");
  });

  it("refreshes a stale startup snapshot if the cold thread no longer exists", async () => {
    const f = await continuation(false, "cold");
    f.process.faults.accountSnapshotCallable = false;
    expect(await f.recordHistory(f.first.threadId)).toBe(true);
    expect(f.readBinding()?.historyCoveredThrough).toBeDefined();
    vi.spyOn(f.process.client, "getServerVersion").mockReturnValue(CODEX_APP_SERVER_VERSION);
    f.process.faults.missingOnResume = true;
    const boundary = f.calls.length;
    const second = await f.process.run();
    const calls = f.calls.slice(boundary);
    expect(second.threadId).not.toBe(f.first.threadId);
    const resume = calls.findIndex((call) => call.method === "thread/resume");
    const start = calls.findIndex((call) => call.method === "thread/start");
    expect(resume).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(resume);
    expect(
      calls
        .slice(resume, start)
        .filter(
          ({ method, params }) =>
            method === "app/installed" && !params.threadId && params.forceRefresh,
        ),
    ).toHaveLength(1);
    expect(f.readBinding()?.pluginAppPolicyContext?.apps[appId]).toBeDefined();
    expect(f.process.loadedThreads.get(second.threadId)?.apps).toMatchObject({
      [appId]: { enabled: true },
    });
  });

  it("keeps the cold loaded thread when an optional app is disabled", async () => {
    const f = await continuation(false, "cold");
    const previousBinding = f.readBinding();
    f.process.disabledThreadApps.add(f.first.threadId);
    const boundary = f.calls.length;
    await expect(f.process.run()).resolves.toMatchObject({ threadId: f.first.threadId });
    expect(f.readBinding()).toMatchObject({ threadId: previousBinding!.threadId });
    expect(f.process.subscribedThreads.has(f.first.threadId)).toBe(true);
    expect(f.calls.slice(boundary).some((call) => call.method === "thread/start")).toBe(false);
  });

  it("preserves the durable binding when the warm client closes during inventory", async () => {
    const f = await continuation(false, "warm");
    const previousBinding = f.readBinding();
    f.process.faults.beforeInventory = async () => {
      f.process.faults.beforeInventory = undefined;
      f.process.close(new Error("codex app-server client is closed"));
    };
    const boundary = f.process.request.mock.calls.length;
    await expect(f.process.run()).rejects.toThrow();
    expect(f.readBinding()).toEqual(previousBinding);
    expect(
      f.process.request.mock.calls.slice(boundary).some(([method]) => method === "thread/start"),
    ).toBe(false);
  });

  it.each(["warm"])(
    "retires the %s client when denied admission cannot unsubscribe",
    async (lifecycle) => {
      const f = await continuation(true, lifecycle);
      const previousBinding = f.readBinding();
      f.process.threadToolRevocations.add(f.first.threadId);
      f.process.faults.unsubscribe = new Error("unsubscribe unavailable");
      const boundary = f.calls.length;
      await expect(f.process.run()).rejects.toMatchObject(
        lifecycle === "cold"
          ? {
              name: "CodexThreadPolicyHandoffError",
              outcome: "not-written",
              cause: expect.objectContaining({
                message: expect.stringContaining("Scheduled Codex apps are unavailable"),
              }),
            }
          : { name: "CodexAppServerUnsafeSubscriptionError" },
      );
      expect(f.process.abandonClient).toHaveBeenCalledOnce();
      expect(f.readBinding()).toEqual(previousBinding);
      expect(f.calls.slice(boundary).some((call) => call.method === "thread/start")).toBe(false);
    },
  );
});

function mergeNativeFixtureConfig(base: JsonObject, patch: JsonObject): JsonObject {
  const merged = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    const current = merged[key];
    merged[key] =
      isJsonObject(current) && isJsonObject(value)
        ? mergeNativeFixtureConfig(current, value)
        : structuredClone(value);
  }
  return merged;
}
