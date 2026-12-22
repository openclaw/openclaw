import { expect, it } from "vitest";
import {
  buildDynamicTools,
  shouldEnableCodexAppServerHostedWebSearchSurface,
  shouldEnableCodexAppServerNativeToolSurface,
} from "./dynamic-tool-build.js";
import {
  createCodexTestHostCapabilities,
  setCodexTestToolFactory,
} from "./host-capability.test-support.js";
import { prepareTestNativeExecutionPolicy } from "./native-execution-policy.test-support.js";
import { threadStartResult } from "./run-attempt-test-harness.js";
import {
  readCodexAppServerBinding,
  writeCodexAppServerBinding,
} from "./session-binding.test-helpers.js";
import { createCodexTestModel } from "./test-support.js";
import type {
  createLeasedCodexLifecycleHarness,
  startOrResumeAttemptThreadWithoutSkills,
  CodexAttemptThreadInput as LifecycleInput,
} from "./thread-lifecycle.test-fixtures.js";

type WebSearchBindingFixtures = {
  createPaths: () => { sessionFile: string; workspaceDir: string };
  createParams: (sessionFile: string, workspaceDir: string) => LifecycleInput["params"];
  createSequentialLifecycleHarness: (
    resume: (params?: unknown) => ReturnType<typeof threadStartResult>,
  ) => ReturnType<typeof createLeasedCodexLifecycleHarness>;
  startOrResumeThread: (
    input: Pick<LifecycleInput, "client"> & Partial<LifecycleInput>,
  ) => ReturnType<typeof startOrResumeAttemptThreadWithoutSkills>;
  createDeferredNamedDynamicTool: (name: string) => LifecycleInput["dynamicTools"][number];
  preflightMethods: readonly string[];
};

/** Search-policy cases retain the binding suite's shared lifecycle setup and cleanup. */
export function registerThreadWebSearchBindingTests({
  createPaths,
  createParams,
  createSequentialLifecycleHarness,
  startOrResumeThread,
  createDeferredNamedDynamicTool,
  preflightMethods,
}: WebSearchBindingFixtures) {
  it("uses a transient Codex thread when runtime toolsAllow denies web_search", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    const params = createParams(sessionFile, workspaceDir);
    params.model = createCodexTestModel("codex");
    params.preparedWebSearchPolicy = { allowed: true, persistentAllowed: true };
    setCodexTestToolFactory(params, () => []);

    const fixture = await createSequentialLifecycleHarness(() => threadStartResult("thread-1"));
    const { client, request } = fixture;
    const policies: Array<[persistent: boolean | undefined, current: boolean]> = [];
    const start = async () => {
      const nativeToolSurfaceEnabled = shouldEnableCodexAppServerNativeToolSurface(
        params,
        undefined,
        { nativeExecutionPolicy: await prepareTestNativeExecutionPolicy(params) },
      );
      let persistentWebSearchAllowed: boolean | undefined;
      let webSearchAllowed = false;
      const tools = await buildDynamicTools({
        params,
        resolvedWorkspace: workspaceDir,
        effectiveWorkspace: workspaceDir,
        sandboxSessionKey: params.sessionKey!,
        sandbox: null,
        nativeToolSurfaceEnabled,
        runAbortController: new AbortController(),
        sessionAgentId: "main",
        policyAgentId: "main",
        pluginConfig: {},
        onYieldDetected: () => {},
        onPersistentWebSearchPolicyResolved: (allowed) => {
          persistentWebSearchAllowed = allowed;
        },
        onWebSearchPolicyResolved: (allowed) => {
          webSearchAllowed = allowed;
        },
      });
      expect(tools).toEqual([]);
      policies.push([persistentWebSearchAllowed, webSearchAllowed]);
      return startOrResumeThread({
        client,
        params,
        nativeCodeModeEnabled: nativeToolSurfaceEnabled,
        persistentWebSearchAllowed,
        webSearchAllowed,
      });
    };

    await start();
    params.toolsAllow = ["message"];
    await fixture.endTurn("thread-1");
    const restrictedBinding = await start();
    const savedAfterRestriction = await readCodexAppServerBinding(sessionFile);
    params.toolsAllow = undefined;
    await fixture.endTurn("thread-2");
    const resumedBinding = await start();

    expect(restrictedBinding.threadId).toBe("thread-2");
    expect(restrictedBinding).not.toHaveProperty("liveThreadConfigFingerprint");
    expect(savedAfterRestriction?.threadId).toBe("thread-1");
    expect(resumedBinding.threadId).toBe("thread-1");
    expect(policies).toEqual([
      [true, true],
      [true, false],
      [true, true],
    ]);
    const lifecycle = request.mock.calls.filter(
      ([method]) => method === "thread/start" || method === "thread/resume",
    );
    expect(lifecycle.map(([method]) => method)).toEqual([
      "thread/start",
      "thread/start",
      "thread/resume",
    ]);
    expect(lifecycle[0]?.[1]).toMatchObject({ config: { web_search: "cached" } });
    expect(lifecycle[1]?.[1]).toMatchObject({ config: { web_search: "disabled" } });
  });

  it("persists config-denied search when runtime toolsAllow also excludes web_search", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    const params = createParams(sessionFile, workspaceDir);

    const fixture = await createSequentialLifecycleHarness((requestParams) =>
      threadStartResult((requestParams as { threadId: string }).threadId),
    );
    const { client, request } = fixture;

    await startOrResumeThread({
      client,
      params,
      dynamicTools: [createDeferredNamedDynamicTool("web_search")],
      persistentWebSearchAllowed: true,
      webSearchAllowed: true,
    });
    params.config = { tools: { deny: ["web_search"] } };
    params.toolsAllow = ["message"];
    params.pluginHarnessToolPolicyScope = "conversation";
    await fixture.endTurn("thread-1");
    const startRestricted = () =>
      startOrResumeThread({
        client,
        params,
        nativeCodeModeEnabled: false,
        persistentWebSearchAllowed: false,
        webSearchAllowed: false,
      });
    const restrictedBinding = await startRestricted();
    await fixture.endTurn("thread-2");
    const resumedRestrictedBinding = await startRestricted();

    expect(restrictedBinding.threadId).toBe("thread-2");
    expect(resumedRestrictedBinding.threadId).toBe("thread-2");
    expect((await readCodexAppServerBinding(sessionFile))?.threadId).toBe("thread-2");
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      ...preflightMethods,
      ...`thread/start thread/unsubscribe config/read thread/start thread/unsubscribe
      config/read thread/read thread/resume`.split(/\s+/),
    ]);
  });

  it("keeps hosted web search on start and resume when hostExecutionRequired disables native local tools", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    const params = createParams(sessionFile, workspaceDir);
    params.model = createCodexTestModel("codex");
    params.preparedWebSearchPolicy = { allowed: true, persistentAllowed: true };
    params.hostCapabilities = createCodexTestHostCapabilities({
      preparedEnvironment: () => ({
        credentialScrubEnv: {},
        localIdentityEnv: {},
        localProcessEnv: {},
        managedLocalIdentity: true,
        hostExecutionRequired: true,
      }),
    });
    setCodexTestToolFactory(params, () => []);

    const fixture = await createSequentialLifecycleHarness((requestParams) =>
      threadStartResult((requestParams as { threadId: string }).threadId),
    );
    const { client, request } = fixture;
    const runTurn = async (options?: { legacyDisabledSearch?: boolean }) => {
      const nativeExecutionPolicy = await prepareTestNativeExecutionPolicy(params);
      const nativeToolSurfaceEnabled = shouldEnableCodexAppServerNativeToolSurface(
        params,
        undefined,
        { nativeExecutionPolicy },
      );
      const hostedWebSearchSurfaceEnabled = options?.legacyDisabledSearch
        ? false
        : shouldEnableCodexAppServerHostedWebSearchSurface(params, undefined, {
            nativeExecutionPolicy,
          });
      expect(nativeToolSurfaceEnabled).toBe(false);
      expect(hostedWebSearchSurfaceEnabled).toBe(!options?.legacyDisabledSearch);
      let persistentWebSearchAllowed: boolean | undefined;
      let webSearchAllowed = false;
      await buildDynamicTools({
        params,
        resolvedWorkspace: workspaceDir,
        effectiveWorkspace: workspaceDir,
        sandboxSessionKey: params.sessionKey!,
        sandbox: null,
        nativeToolSurfaceEnabled,
        hostedWebSearchSurfaceEnabled,
        nativeProviderWebSearchSupport: options?.legacyDisabledSearch ? "unsupported" : "supported",
        nativeExecutionPolicy,
        runAbortController: new AbortController(),
        sessionAgentId: "main",
        policyAgentId: "main",
        pluginConfig: {},
        onYieldDetected: () => {},
        onPersistentWebSearchPolicyResolved: (allowed) => {
          persistentWebSearchAllowed = allowed;
        },
        onWebSearchPolicyResolved: (allowed) => {
          webSearchAllowed = allowed;
        },
      });
      expect(persistentWebSearchAllowed).toBe(!options?.legacyDisabledSearch);
      expect(webSearchAllowed).toBe(!options?.legacyDisabledSearch);
      return startOrResumeThread({
        client,
        params,
        nativeCodeModeEnabled: nativeToolSurfaceEnabled,
        hostedWebSearchSurfaceEnabled,
        nativeProviderWebSearchSupport: options?.legacyDisabledSearch ? "unsupported" : "supported",
        persistentWebSearchAllowed,
        webSearchAllowed,
      });
    };

    const legacy = await runTurn({ legacyDisabledSearch: true });
    await fixture.endTurn(legacy.threadId);
    const upgraded = await runTurn();
    await fixture.endTurn(upgraded.threadId);
    const resumed = await runTurn();

    expect(legacy.threadId).toBe("thread-1");
    expect(upgraded.threadId).toBe("thread-2");
    expect(resumed.threadId).toBe("thread-2");
    const lifecycle = request.mock.calls.filter(
      ([method]) => method === "thread/start" || method === "thread/resume",
    );
    expect(lifecycle.map(([method]) => method)).toEqual([
      "thread/start",
      "thread/start",
      "thread/resume",
    ]);
    expect(lifecycle[0]?.[1]).toMatchObject({
      config: {
        "features.code_mode": false,
        "features.shell_tool": false,
        "features.unified_exec": false,
        "features.standalone_web_search": false,
        web_search: "disabled",
      },
    });
    expect(lifecycle[1]?.[1]).toMatchObject({
      config: {
        "features.code_mode": false,
        "features.shell_tool": false,
        "features.unified_exec": false,
        "features.standalone_web_search": false,
        web_search: "cached",
      },
    });
    expect(lifecycle[2]?.[1]).toMatchObject({
      config: {
        "features.code_mode": false,
        "features.shell_tool": false,
        "features.unified_exec": false,
        "features.standalone_web_search": false,
        web_search: "cached",
      },
    });
  });

  const createTokenSharingParams = (sessionFile: string, workspaceDir: string) => {
    const params = createParams(sessionFile, workspaceDir);
    params.model = createCodexTestModel("codex");
    params.config = { tools: { web: { search: { openaiCodex: { mode: "live" } } } } };
    params.preparedWebSearchPolicy = { allowed: true, persistentAllowed: true };
    params.runtimePlan = {
      ...params.runtimePlan,
      auth: {
        providerForAuth: "openai",
        authProfileProviderForAuth: "openai",
        selectedAuthMode: "oauth",
        selectedAuthFlow: "chatgpt-token-sharing",
      },
      prompt: { resolveSystemPromptContribution: () => undefined },
    } as unknown as typeof params.runtimePlan;
    setCodexTestToolFactory(params, () => []);
    return params;
  };

  it("resumes legacy ChatGPT token-sharing threads that already had hosted search", async () => {
    const disabledFingerprint = '{"features.standalone_web_search":false,"web_search":"disabled"}';
    const liveFingerprint = '{"features.standalone_web_search":false,"web_search":"live"}';
    const { sessionFile, workspaceDir } = createPaths();
    const params = createTokenSharingParams(sessionFile, workspaceDir);
    const fixture = await createSequentialLifecycleHarness((requestParams) =>
      threadStartResult((requestParams as { threadId: string }).threadId),
    );
    const { client, request } = fixture;
    const first = await startOrResumeThread({
      client,
      params,
      nativeCodeModeEnabled: false,
      hostedWebSearchSurfaceEnabled: true,
      nativeProviderWebSearchSupport: "supported",
      persistentWebSearchAllowed: true,
      webSearchAllowed: true,
    });
    await fixture.endTurn(first.threadId);
    const stored = await readCodexAppServerBinding(sessionFile);
    expect(stored?.restrictedThreadConfigFingerprint).toBeTruthy();
    await writeCodexAppServerBinding(sessionFile, {
      ...stored!,
      clientId: "previous-client",
      webSearchThreadConfigFingerprint: disabledFingerprint,
    });

    const upgraded = await startOrResumeThread({
      client,
      params,
      nativeCodeModeEnabled: false,
      hostedWebSearchSurfaceEnabled: true,
      nativeProviderWebSearchSupport: "supported",
      persistentWebSearchAllowed: true,
      webSearchAllowed: true,
    });

    expect(upgraded.threadId).toBe("thread-1");
    const lifecycle = request.mock.calls.filter(
      ([method]) => method === "thread/start" || method === "thread/resume",
    );
    expect(lifecycle.map(([method]) => method)).toEqual(["thread/start", "thread/resume"]);
    expect(lifecycle[1]?.[1]).toMatchObject({
      threadId: "thread-1",
      config: { web_search: "live", "features.standalone_web_search": false },
    });
    expect((await readCodexAppServerBinding(sessionFile))?.webSearchThreadConfigFingerprint).toBe(
      liveFingerprint,
    );
  });

  it("rotates legacy ChatGPT token-sharing threads whose native search was genuinely disabled", async () => {
    const { sessionFile, workspaceDir } = createPaths();
    const params = createTokenSharingParams(sessionFile, workspaceDir);
    const fixture = await createSequentialLifecycleHarness((requestParams) =>
      threadStartResult((requestParams as { threadId: string }).threadId),
    );
    const { client, request } = fixture;
    const legacy = await startOrResumeThread({
      client,
      params,
      nativeCodeModeEnabled: false,
      hostedWebSearchSurfaceEnabled: false,
      nativeProviderWebSearchSupport: "supported",
      persistentWebSearchAllowed: false,
      webSearchAllowed: false,
    });
    await fixture.endTurn(legacy.threadId);
    const stored = await readCodexAppServerBinding(sessionFile);
    await writeCodexAppServerBinding(sessionFile, {
      ...stored!,
      clientId: "previous-client",
    });

    const upgraded = await startOrResumeThread({
      client,
      params,
      nativeCodeModeEnabled: false,
      hostedWebSearchSurfaceEnabled: true,
      nativeProviderWebSearchSupport: "supported",
      persistentWebSearchAllowed: true,
      webSearchAllowed: true,
    });
    await fixture.endTurn(upgraded.threadId);
    const resumed = await startOrResumeThread({
      client,
      params,
      nativeCodeModeEnabled: false,
      hostedWebSearchSurfaceEnabled: true,
      nativeProviderWebSearchSupport: "supported",
      persistentWebSearchAllowed: true,
      webSearchAllowed: true,
    });

    expect(legacy.threadId).toBe("thread-1");
    expect(upgraded.threadId).toBe("thread-2");
    expect(resumed.threadId).toBe("thread-2");
    const lifecycle = request.mock.calls.filter(
      ([method]) => method === "thread/start" || method === "thread/resume",
    );
    expect(lifecycle.map(([method]) => method)).toEqual([
      "thread/start",
      "thread/start",
      "thread/resume",
    ]);
    expect(lifecycle[0]?.[1]).toMatchObject({ config: { web_search: "disabled" } });
    expect(lifecycle[1]?.[1]).toMatchObject({ config: { web_search: "live" } });
    expect(lifecycle[2]?.[1]).toMatchObject({
      threadId: "thread-2",
      config: { web_search: "live" },
    });
  });
}
