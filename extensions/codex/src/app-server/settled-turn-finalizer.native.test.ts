import fs from "node:fs/promises";
import path from "node:path";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { loadUserTurnTranscriptRecorderFactoryForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  appendSessionTranscriptMessageByIdentity,
  readVisibleSessionTranscriptMessageEntries,
} from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import {
  HOST_KEY,
  HOST_MODEL,
  HOST_PROFILE,
  LIVE,
  NATIVE_KEY,
  NATIVE_MODEL,
  OTHER_PROFILE,
  SUMMARY,
  withNativeFixture,
  type Cleanup,
  type NativeFixture,
} from "../test-support/settled-turn-finalizer.native.js";
import * as authBridge from "./auth-bridge.js";
import { runBoundedCodexAppServerTurn } from "./bounded-turn.js";
import { CodexAppServerClient } from "./client.js";
import {
  resolveCodexSupervisionAppServerRuntimeOptions,
  type CodexPluginConfig,
} from "./config.js";
import { CodexEphemeralTurn } from "./ephemeral-turn.js";
import { createAttributedCodexAssistantMessage } from "./event-projector-assistant-message.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { buildCodexAppServerConnectionFingerprint } from "./plugin-app-cache-key.js";
import {
  assertCodexThreadStartResponse,
  assertCodexTurnStartResponse,
} from "./protocol-validators.js";
import {
  assistantMessage,
  bindProductionHarnessHostCapabilitiesForTest,
  createCodexRuntimePlanFixture,
  createNativeRunParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
} from "./run-attempt-test-harness.js";
import {
  readCodexAppServerBinding,
  registerCodexTestSessionIdentity,
  seedCodexTestBinding,
  testCodexAppServerBindingStore,
} from "./session-binding.test-helpers.js";
import * as settledContext from "./settled-turn-context.js";
import { runCodexSettledTurnFinalization } from "./settled-turn-finalizer.js";
import * as sharedClients from "./shared-client.js";
import type { CodexAppServerClientFactory } from "./shared-client.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";
import { attachCodexMirrorIdentity } from "./upstream-prompt-provenance.js";

setupRunAttemptTestHooks();

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => clearRuntimeConfigSnapshot());

type NativeRunParams = ReturnType<typeof createNativeRunParams>;
const requestOptions = { timeoutMs: 15_000 };

function nativeCase(run: (fixture: NativeFixture, cleanups: Cleanup[]) => Promise<void>) {
  return () => withNativeFixture(tempDir, run);
}

function textInput(text: string) {
  return [{ type: "text" as const, text, text_elements: [] }];
}

function readThread(client: CodexAppServerClient, threadId: string, timed = false) {
  return client.request(
    "thread/read",
    { threadId, includeTurns: true },
    timed ? requestOptions : undefined,
  );
}

async function startThread(client: CodexAppServerClient, cwd: string, ephemeral?: boolean) {
  return assertCodexThreadStartResponse(
    await client.request("thread/start", { cwd, dynamicTools: [], ephemeral }, requestOptions),
  );
}

function expectAccounts(fixture: NativeFixture, key: string, count = 1, model = NATIVE_MODEL) {
  const account = { model, account: `Bearer ${key}` };
  expect(requestAccounts(fixture)).toEqual(Array.from({ length: count }, () => account));
}

async function expectActionOnce(fixture: NativeFixture) {
  expect(await fs.readFile(fixture.marker, "utf8")).toBe("completed-once\n");
}

function boundedParams(fixture: NativeFixture, pluginConfig: CodexPluginConfig) {
  return {
    model: { mode: "required" as const, id: HOST_MODEL },
    profile: HOST_PROFILE,
    authProfileStore: fixture.authProfileStore,
    agentDir: fixture.agentDir,
    timeoutMs: 15_000,
    requiredModalities: ["text" as const],
    requireNoExternalCapabilities: true,
    options: { pluginConfig },
  };
}

async function closeNativeClient(client: CodexAppServerClient): Promise<void> {
  expect(await client.closeAndWait()).toMatchObject({ exited: true });
}

async function writeNativeConfig(
  fixture: NativeFixture,
  codexHome: string,
  provider: "openai" | "settled-fixture",
  nativeFileAuth = false,
) {
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(
    path.join(codexHome, "config.toml"),
    [
      `model=${JSON.stringify(NATIVE_MODEL)}`,
      `model_provider=${JSON.stringify(provider)}`,
      `cli_auth_credentials_store=${JSON.stringify(nativeFileAuth ? "file" : "ephemeral")}`,
      'web_search="disabled"',
      'approval_policy="never"',
      'sandbox_mode="workspace-write"',
      "allow_login_shell=false",
      "[features]",
      "shell_snapshot=false",
      "[analytics]",
      "enabled=false",
      "[feedback]",
      "enabled=false",
      ...(provider === "settled-fixture"
        ? [
            "[model_providers.settled-fixture]",
            'name="Synthetic settled-turn provider"',
            `base_url=${JSON.stringify(fixture.baseUrl)}`,
            'wire_api="responses"',
            "requires_openai_auth=false",
            `experimental_bearer_token=${JSON.stringify(NATIVE_KEY)}`,
            "supports_websockets=false",
            "request_max_retries=0",
            "stream_max_retries=0",
          ]
        : []),
    ].join("\n"),
  );
  if (nativeFileAuth) {
    await fs.writeFile(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: NATIVE_KEY }),
    );
  }
}

async function runNativePrompt(client: CodexAppServerClient, threadId: string, prompt: string) {
  const completion = new CodexEphemeralTurn(client, threadId, { textMode: "last" });
  try {
    const { turn } = assertCodexTurnStartResponse(
      await client.request("turn/start", { threadId, input: textInput(prompt) }, requestOptions),
    );
    const result = await completion.wait(turn, {
      signal: new AbortController().signal,
      abortError: () => new Error("Native fixture turn aborted"),
      timeout: { ms: 15_000, error: new Error("Native fixture turn timed out") },
    });
    expect(result.turn?.status).toBe("completed");
    return turn.id;
  } finally {
    completion.route.release();
  }
}

async function createRunParams(fixture: NativeFixture) {
  const params = createNativeRunParams(
    path.join(fixture.root, "session.jsonl"),
    fixture.native.cwd,
  );
  await attachSqliteSessionTarget(
    params,
    path.join(fixture.root, "transcript.sqlite"),
    "settled-native",
  );
  params.agentDir = fixture.agentDir;
  params.prompt = "Record the completed action once.";
  params.provider = "openai";
  params.modelId = NATIVE_MODEL;
  params.model = { ...params.model, id: NATIVE_MODEL, provider: "openai", api: "openai-responses" };
  params.authProfileId = HOST_PROFILE;
  params.authProfileStore = fixture.authProfileStore;
  params.resolvedApiKey = HOST_KEY;
  params.disableTools = false;
  params.permissionMode = "full";
  params.timeoutMs = 20_000;
  params.onSettledTurn = async (attempt, captureContext) => {
    attempt.settledTurnFinalizationContext = await captureContext();
  };
  params.config = { tools: { web: { search: { enabled: false } } } };
  setRuntimeConfigSnapshot(params.config);
  setCodexTestToolFactory(params, () => []);
  registerCodexTestSessionIdentity(params.sessionFile, params.sessionId, params.sessionKey);
  return params;
}

function usePreparedApiKey(params: NativeRunParams, baseUrl: string) {
  const runtimePlan = createCodexRuntimePlanFixture();
  params.runtimePlan = {
    ...runtimePlan,
    auth: {
      ...runtimePlan.auth,
      providerForAuth: "openai",
      authProfileProviderForAuth: "openai",
      selectedAuthMode: "api-key",
      modelRoute: {
        provider: "openai",
        modelId: params.modelId,
        api: "openai-responses",
        baseUrl,
        authRequirement: "api-key",
        requestTransportOverrides: "none",
      },
    },
  };
}

function transcriptTarget(params: NativeRunParams) {
  return {
    agentId: "main",
    sessionId: params.sessionId,
    sessionKey: params.sessionKey!,
    storePath: params.sessionTarget!.storePath,
  };
}

function readTranscript(params: NativeRunParams) {
  return readVisibleSessionTranscriptMessageEntries(transcriptTarget(params));
}

function callsFor(spy: MockInstance<CodexAppServerClient["request"]> | undefined, method: string) {
  return spy?.mock.calls.filter(([name]) => name === method);
}

function containsObject(...values: Record<string, unknown>[]) {
  return expect.arrayContaining(values.map((value) => expect.objectContaining(value)));
}

function requestAccounts(fixture: NativeFixture) {
  return fixture.requests.map(({ body, account }) => ({ model: body.model, account }));
}

type SummaryScenario = {
  label: string;
  homeScope?: "agent" | "user";
  preserveNativeModel?: boolean;
  prepared?: boolean;
  unfinishedPrior?: "ordinary" | "oversized";
  hidden?: boolean;
  promptSuppressed?: boolean;
  continuation?: boolean;
  terminalReasoning?: boolean;
  live?: boolean;
};

function trackSharedClient(cleanups: Cleanup[]) {
  let current: CodexAppServerClient | undefined;
  const factory: CodexAppServerClientFactory = async (options) => {
    const client = await sharedClients.getLeasedSharedCodexAppServerClient(options);
    if (client !== current) {
      cleanups.push(async () => {
        await sharedClients.clearSharedCodexAppServerClientIfCurrentAndWait(client);
        await closeNativeClient(client);
      });
      current = client;
    }
    return client;
  };
  return {
    factory,
    client() {
      if (!current) {
        throw new Error("The native attempt did not acquire its shared client");
      }
      return current;
    },
  };
}

async function createRunFixture(
  fixture: NativeFixture,
  cleanups: Cleanup[],
  pluginConfig: CodexPluginConfig,
) {
  const params = await createRunParams(fixture);
  const shared = trackSharedClient(cleanups);
  const options = {
    pluginConfig,
    clientFactory: shared.factory,
    nativeHookRelay: { enabled: false },
  };
  return { params, shared, run: (attempt = params) => runCodexAppServerAttempt(attempt, options) };
}

async function writePressureRollout(fixture: NativeFixture, threadId: string) {
  const rolloutPath = path.join(
    fixture.agentDir,
    "codex-home",
    "sessions",
    `rollout-pressure-${threadId}.jsonl`,
  );
  await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
  await fs.writeFile(
    rolloutPath,
    `${JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { total_tokens: 100_000 },
          model_context_window: 100_000,
        },
      },
    })}\n`,
  );
  return rolloutPath;
}

it.skipIf(process.platform === "win32")(
  "keeps a token-fuse predecessor through lazy seed and CAS failures, then delivers selected history",
  { timeout: 60_000 },
  nativeCase(async (fixture, cleanups) => {
    await writeNativeConfig(
      fixture,
      authBridge.resolveCodexAppServerHomeDir(fixture.agentDir),
      "openai",
    );
    const { params, run } = await createRunFixture(fixture, cleanups, {
      ...fixture.pluginConfig,
      appServer: { ...fixture.pluginConfig.appServer, homeScope: "agent" },
    });
    usePreparedApiKey(params, fixture.baseUrl);
    params.authoredContextTokenCap = 32_000;
    params.config = {
      ...params.config,
      agents: { defaults: { compaction: { maxActiveTranscriptBytes: "128kb" } } },
    };
    const baseline = { ...params, runId: "lazy-seed-baseline" };
    const releaseBaseline = await bindProductionHarnessHostCapabilitiesForTest(baseline);
    try {
      expect((await run(baseline)).terminal.kind).toBe("ok");
    } finally {
      releaseBaseline();
    }
    const bound = await readCodexAppServerBinding(params.sessionFile);
    if (!bound) {
      throw new Error("Expected the token-fuse predecessor");
    }
    const rolloutPath = await writePressureRollout(fixture, bound.threadId);
    const predecessor = { ...bound, rolloutPath };
    seedCodexTestBinding(params.sessionFile, predecessor);
    const history = "The native replacement keeps this selected assistant history.";
    const now = Date.now();
    await appendSessionTranscriptMessageByIdentity({
      ...transcriptTarget(params),
      now,
      message: assistantMessage(history, now),
    });
    const nativeRequests = vi.spyOn(CodexAppServerClient.prototype, "request");
    const attempt = async (phase: "seed-failure" | "cas-failure" | "recover" | "retry") => {
      const input = {
        ...params,
        runId: `lazy-seed-${phase}`,
        config:
          phase === "seed-failure"
            ? {
                ...params.config,
                agents: { defaults: { compaction: { maxActiveTranscriptBytes: 1 } } },
              }
            : params.config,
      };
      const release = await bindProductionHarnessHostCapabilitiesForTest(input);
      try {
        expect(input.hostCapabilities.prepareBoundedSeed).toBeTypeOf("function");
        return await run(input);
      } finally {
        release();
      }
    };
    const requestsBefore = fixture.requests.length;
    await expect(attempt("seed-failure")).rejects.toThrow(
      "Native history allowance cannot fit its omission notice",
    );
    expect(callsFor(nativeRequests, "thread/start")).toHaveLength(1);
    expect(callsFor(nativeRequests, "thread/inject_items")).toHaveLength(0);
    expect(fixture.requests).toHaveLength(requestsBefore);
    expect(await readCodexAppServerBinding(params.sessionFile)).toMatchObject(predecessor);

    const mutate = testCodexAppServerBindingStore.mutate.bind(testCodexAppServerBindingStore);
    const refuseReplacement = vi
      .spyOn(testCodexAppServerBindingStore, "mutate")
      .mockImplementation((identity, mutation, ...options) =>
        mutation.kind === "replace-thread"
          ? Promise.resolve(false)
          : mutate(identity, mutation, ...options),
      );
    try {
      await expect(attempt("cas-failure")).rejects.toThrow("committing a fresh thread");
      expect(
        refuseReplacement.mock.calls.some(([, mutation]) => mutation.kind === "replace-thread"),
      ).toBe(true);
    } finally {
      refuseReplacement.mockRestore();
    }
    expect(fixture.requests).toHaveLength(requestsBefore);
    expect(await readCodexAppServerBinding(params.sessionFile)).toMatchObject(predecessor);
    expect(callsFor(nativeRequests, "thread/inject_items")).toHaveLength(1);

    await fs.unlink(rolloutPath);
    expect((await attempt("recover")).terminal.kind).toBe("ok");
    const recovered = await readCodexAppServerBinding(params.sessionFile);
    expect(recovered?.threadId).toBe(bound.threadId);
    expect(callsFor(nativeRequests, "thread/resume")).toHaveLength(1);
    if (!recovered) {
      throw new Error("Expected the recovered native predecessor");
    }
    const retryRollout = await writePressureRollout(fixture, recovered.threadId);
    seedCodexTestBinding(params.sessionFile, { ...recovered, rolloutPath: retryRollout });
    const seedsBeforeRetry = callsFor(nativeRequests, "thread/inject_items")?.length ?? 0;

    expect((await attempt("retry")).terminal.kind).toBe("ok");
    expect(callsFor(nativeRequests, "thread/start")).toHaveLength(3);
    expect(callsFor(nativeRequests, "thread/inject_items")).toHaveLength(seedsBeforeRetry + 1);
    const replacement = await readCodexAppServerBinding(params.sessionFile);
    expect(replacement?.threadId).toBeDefined();
    expect(replacement?.threadId).not.toBe(bound.threadId);
    expect(fixture.requests.at(-1)?.body.input).toEqual(
      containsObject({
        type: "message",
        content: containsObject({ text: expect.stringContaining(`[assistant]\n${history}`) }),
      }),
    );
  }),
);

it.skipIf(process.platform === "win32")(
  "rejects a native patch before accessing the finalizer filesystem",
  { timeout: 60_000 },
  nativeCase(async (fixture) => {
    await fs.writeFile(fixture.marker, "completed-once\n");
    fixture.setPhase("patch");
    await expect(
      runBoundedCodexAppServerTurn({
        ...boundedParams(fixture, fixture.pluginConfig),
        taskLabel: "settled-turn finalization",
        developerInstructions: "Summarize completed work without using tools.",
        input: textInput("Summarize the completed action."),
        isolation: "private-stdio",
      }),
    ).resolves.toMatchObject({ text: "Ready." });
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1]?.body.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "custom_tool_call_output",
          call_id: "denied-patch",
          output: "No execution environment is selected for this turn.",
        }),
      ]),
    );
    await expectActionOnce(fixture);
  }),
);

it.skipIf(process.platform === "win32")(
  "refuses supervised finalization even when different host credentials and model work",
  { timeout: 60_000 },
  nativeCase(async (fixture, cleanups) => {
    const { native, pluginConfig, agentDir, requests } = fixture;
    await writeNativeConfig(fixture, native.codexHome, "settled-fixture");
    const hostProbe = await runBoundedCodexAppServerTurn({
      ...boundedParams(fixture, pluginConfig),
      taskLabel: "host auth proof",
      developerInstructions: "Reply Ready.",
      input: textInput("Verify the host account."),
      isolation: "private-stdio",
    });
    expect(hostProbe.text).toBe("Ready.");
    expectAccounts(fixture, HOST_KEY, 1, HOST_MODEL);
    fixture.setPhase("probe");
    const appServer = resolveCodexSupervisionAppServerRuntimeOptions({ pluginConfig });
    const sourceClient = await sharedClients.createIsolatedCodexAppServerClient({
      startOptions: appServer.start,
      authProfileId: null,
      agentDir,
      config: {},
      timeoutMs: 15_000,
    });
    cleanups.push(() => closeNativeClient(sourceClient));
    const source = await startThread(sourceClient, native.cwd);
    expect(source).toMatchObject({ model: NATIVE_MODEL, modelProvider: "settled-fixture" });
    const sourceTurnId = await runNativePrompt(
      sourceClient,
      source.thread.id,
      "Initialize the source.",
    );
    await sourceClient.request(
      "thread/unsubscribe",
      { threadId: source.thread.id },
      requestOptions,
    );
    await closeNativeClient(sourceClient);

    const { params, shared, run } = await createRunFixture(fixture, cleanups, pluginConfig);
    params.modelId = HOST_MODEL;
    params.model = { ...params.model, id: HOST_MODEL };
    usePreparedApiKey(params, fixture.baseUrl);
    seedCodexTestBinding(params.sessionFile, {
      threadId: source.thread.id,
      cwd: native.cwd,
      connectionScope: "supervision",
      supervisionSourceThreadId: source.thread.id,
      model: source.model,
      modelProvider: source.modelProvider ?? undefined,
      preserveNativeModel: true,
      conversationSourceTransferComplete: true,
      pendingSupervisionBranch: {
        sourceThreadId: source.thread.id,
        lastTurnId: sourceTurnId,
        connectionFingerprint: buildCodexAppServerConnectionFingerprint(appServer, agentDir),
      },
      appServerRuntimeFingerprint: buildCodexAppServerConnectionFingerprint(appServer, agentDir),
    });
    const captureContext = vi.spyOn(settledContext, "captureCodexSettledTurnFinalizationContext");
    const warn = vi.spyOn(embeddedAgentLog, "warn");
    fixture.setPhase("action");
    const settledAttempt = await run();
    const client = shared.client();
    expect(settledAttempt.terminal).toEqual({ kind: "ok" });
    expect(settledAttempt.messagesSnapshot).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        toolCallId: "completed-action",
        isError: false,
      }),
    );
    await expectActionOnce(fixture);
    expectAccounts(fixture, NATIVE_KEY, 2);
    const context = settledAttempt.settledTurnFinalizationContext;
    const sibling = await startThread(client, native.cwd, true);
    const bindingBefore = structuredClone(await readCodexAppServerBinding(params.sessionFile));
    const transcriptBefore = await readTranscript(params);
    const assertSourceCurrent = sharedClients.captureCodexAppServerClientLifetime(
      client,
      "connection",
    );
    const nativeRequests = vi.spyOn(client, "request");
    const createClient = vi.spyOn(sharedClients, "createIsolatedCodexAppServerClient");
    const startClient = vi.spyOn(CodexAppServerClient, "start");
    const resolveHandoff = vi.spyOn(authBridge, "resolveCodexAppServerPreparedAuthHandoff");
    const { hostCapabilities: _hostCapabilities, ...attempt } = params;
    fixture.setPhase("summary");
    await expect(
      runCodexSettledTurnFinalization(
        {
          attempt: { ...attempt, prompt: "Summarize the completed action." },
          settledAttempt,
        },
        { pluginConfig },
      ),
    ).rejects.toThrow("Codex settled-turn finalization context is unavailable");
    expect(createClient).not.toHaveBeenCalled();
    expect(startClient).not.toHaveBeenCalled();
    expect(resolveHandoff).not.toHaveBeenCalled();
    expect(nativeRequests).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    expect(context).toEqual({ source: "unavailable" });
    expect(captureContext).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "codex settled-turn finalization context is unavailable",
      expect.objectContaining({ reason: "native_auth_finalization_unsupported" }),
    );
    expect(await readCodexAppServerBinding(params.sessionFile)).toEqual(bindingBefore);
    expect(await readTranscript(params)).toEqual(transcriptBefore);
    expect(assertSourceCurrent).not.toThrow();
    expect(client.getCloseError()).toBeUndefined();
    expect(sharedClients.releaseLeasedSharedCodexAppServerClient(client)).toBe(false);
    await expect(readThread(client, source.thread.id, true)).resolves.toMatchObject({
      thread: { id: source.thread.id },
    });
    fixture.setPhase("health");
    await runNativePrompt(client, sibling.thread.id, "Confirm the sibling still works.");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.account).toBe(`Bearer ${NATIVE_KEY}`);
    await expectActionOnce(fixture);
  }),
);

it.skipIf(process.platform === "win32").for<SummaryScenario>([
  { label: "preserveNativeModel-only host profile", preserveNativeModel: true, prepared: false },
  { label: "ordinary user-home private host profile", homeScope: "user", prepared: false },
  { label: "checkpointed work before terminal aggregate reasoning", terminalReasoning: true },
  { label: "unfinished prior turn", unfinishedPrior: "ordinary" },
  { label: "unfinished oversized prior turn", unfinishedPrior: "oversized" },
  { label: "hidden background notification", hidden: true },
  { label: "prompt-less stranded-reply retry", promptSuppressed: true },
  { label: "same-run continuation after a transient provider overload", continuation: true },
  ...(LIVE
    ? [
        { label: "hidden background notification with live provider", hidden: true, live: true },
        {
          label: "prompt-less stranded-reply retry with live provider",
          promptSuppressed: true,
          live: true,
        },
      ]
    : []),
])(
  "persists a host-authorized summary with the actual native selection ($label)",
  { timeout: LIVE ? 360_000 : 60_000 },
  (scenario) =>
    withNativeFixture(
      tempDir,
      (fixture, cleanups) => runSummary(fixture, cleanups, scenario),
      scenario.live,
    ),
);

async function runSummary(
  fixture: NativeFixture,
  cleanups: Cleanup[],
  {
    homeScope = "agent",
    preserveNativeModel = false,
    prepared = true,
    unfinishedPrior,
    live = false,
    hidden = false,
    promptSuppressed = false,
    continuation = false,
    terminalReasoning = false,
  }: SummaryScenario,
) {
  const pluginConfig = {
    ...fixture.pluginConfig,
    appServer: { ...fixture.pluginConfig.appServer, homeScope },
  };
  const sourceHome =
    homeScope === "user"
      ? fixture.native.codexHome
      : authBridge.resolveCodexAppServerHomeDir(fixture.agentDir);
  await writeNativeConfig(fixture, sourceHome, "openai", homeScope === "user");
  const nativeAuthBefore =
    homeScope === "user"
      ? await fs.readFile(path.join(sourceHome, "auth.json"), "utf8")
      : undefined;
  const { params, shared, run } = await createRunFixture(fixture, cleanups, pluginConfig);
  if (live) {
    params.timeoutMs = 120_000;
    params.thinkLevel = "low";
  }
  if (prepared) {
    params.authProfileId = OTHER_PROFILE;
    usePreparedApiKey(params, fixture.baseUrl);
  }
  const initialParams = { ...params, prompt: "Initialize the source." };
  const closeInitialHost = await bindProductionHarnessHostCapabilitiesForTest(initialParams);
  cleanups.push(async () => closeInitialHost());
  const initialized = await run(initialParams);
  closeInitialHost();
  expect(initialized.terminal).toEqual({ kind: "ok" });
  const initialBinding = await readCodexAppServerBinding(params.sessionFile);
  if (!initialBinding) {
    throw new Error("The ordinary native turn did not commit its binding");
  }
  expect(initialBinding.model).toBe(NATIVE_MODEL);
  expect(initialBinding.connectionScope).not.toBe("supervision");
  if (preserveNativeModel) {
    seedCodexTestBinding(params.sessionFile, {
      ...initialBinding,
      preserveNativeModel: true,
    });
    params.modelId = HOST_MODEL;
    params.model = { ...params.model, id: HOST_MODEL };
  }
  if (unfinishedPrior) {
    await appendSessionTranscriptMessageByIdentity({
      ...transcriptTarget(params),
      message: attachCodexMirrorIdentity(
        { role: "user", content: "Earlier unfinished work.", timestamp: 1 },
        "unfinished-prior:prompt",
      ),
    });
    const priorCall = createAttributedCodexAssistantMessage(
      { modelId: NATIVE_MODEL, provider: "openai", api: "openai-responses" },
      "",
      { tokenUsage: undefined, aborted: false, promptError: null },
    );
    priorCall.content = [
      { type: "toolCall", id: "unfinished-prior-call", name: "lookup", arguments: {} },
    ];
    priorCall.stopReason = "toolUse";
    await appendSessionTranscriptMessageByIdentity({
      ...transcriptTarget(params),
      message: attachCodexMirrorIdentity(priorCall, "unfinished-prior:tool:pending:call"),
    });
    if (unfinishedPrior === "oversized") {
      await appendSessionTranscriptMessageByIdentity({
        ...transcriptTarget(params),
        message: {
          role: "user",
          content: "x".repeat(65537),
          timestamp: 2,
        },
      });
    }
  }
  fixture.setPhase(terminalReasoning ? "action-reasoning" : "action");
  params.runId = "run-settled-action";
  if (hidden || promptSuppressed || continuation) {
    params.prompt =
      "Background task completed. Use exec_command exactly once to run " +
      "`printf 'completed-once\\n' >> completed-actions.txt; cat completed-actions.txt`, " +
      "then report the command output. Do not run any other command.";
  }
  if (promptSuppressed) {
    params.suppressNextUserMessagePersistence = true;
  }
  if (hidden || continuation) {
    const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
    params.userTurnTranscriptRecorder = createRecorder({
      input: {
        text: params.prompt,
        ...(hidden
          ? {
              display: false,
              provenance: {
                kind: "inter_session" as const,
                sourceChannel: "internal",
                sourceTool: "agent_harness_task",
              },
            }
          : {}),
        idempotencyKey: hidden ? "announce:completed-action:user" : `${params.runId}:user`,
      },
      target: { ...transcriptTarget(params), sessionEntry: undefined },
      beforeMessageWrite: ({ message }) => message,
    });
    await params.userTurnTranscriptRecorder.persistApproved();
  }
  if (continuation) {
    fixture.setPhase("overload");
    const closeFirstHost = await bindProductionHarnessHostCapabilitiesForTest(params);
    cleanups.push(async () => closeFirstHost());
    const overloaded = await run();
    closeFirstHost();
    expect(overloaded.terminal).toMatchObject({
      kind: "failed",
      error: { status: 503, code: "OVERLOADED" },
    });
    expect(overloaded.replayMetadata).toEqual({ hadPotentialSideEffects: false, replaySafe: true });
    expect(fixture.requests).toHaveLength(1);
    expect(params.userTurnTranscriptRecorder?.getPersistedMessage?.()).toMatchObject({
      __openclaw: { mirrorIdentity: expect.stringMatching(/:prompt$/) },
    });
    fixture.setPhase("action");
    params.suppressNextUserMessagePersistence = true;
  }
  const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
  cleanups.push(async () => closeHost());
  const settledAttempt = await run();
  expect(settledAttempt.terminal).toEqual({ kind: "ok" });
  if (terminalReasoning) {
    const persisted = (await readTranscript(params)).map((entry) => entry.message);
    const reasoning = persisted.findIndex(
      (message) =>
        message.role === "assistant" && message.content.some((part) => part.type === "thinking"),
    );
    const lastTool = persisted.findLastIndex((message) => message.role === "toolResult");
    expect(lastTool).toBeGreaterThan(-1);
    expect(reasoning).toBeGreaterThan(lastTool);
  }
  const context = settledAttempt.settledTurnFinalizationContext;
  if (!(context instanceof settledContext.CodexSettledTurnContext)) {
    throw new Error("Native turn lost its settled-tool evidence");
  }
  if (unfinishedPrior) {
    expect(context.data[0]).toMatchObject({
      content: [{ text: expect.stringContaining("Earlier conversation was omitted") }],
    });
    expect(context.data).not.toContainEqual(
      expect.objectContaining({ call_id: "unfinished-prior-call" }),
    );
  }
  if (hidden || continuation) {
    expect(context.data).toEqual(
      containsObject(
        {
          role: "user",
          content: containsObject({ text: expect.stringContaining(params.prompt) }),
        },
        { type: "function_call" },
        { type: "function_call_output" },
      ),
    );
    expect(params.userTurnTranscriptRecorder?.getPersistedMessage?.()).toMatchObject({
      ...(hidden ? { display: false } : {}),
      __openclaw: { mirrorIdentity: expect.any(String) },
    });
  }
  if (promptSuppressed) {
    expect(context.data).toEqual(
      containsObject({ type: "function_call" }, { type: "function_call_output" }),
    );
    expect(JSON.stringify(context.data)).not.toContain("Background task completed.");
  }
  expect(() => params.hostCapabilities.assertActive()).not.toThrow();
  closeHost();
  expect(() => params.hostCapabilities.assertActive()).toThrow();
  const sourceKey = homeScope === "user" ? NATIVE_KEY : HOST_KEY;
  expect(fixture.requests.length).toBeGreaterThan(0);
  expectAccounts(fixture, sourceKey, fixture.requests.length);
  if (!live) {
    expect(fixture.requests).toHaveLength(2);
  }
  await expectActionOnce(fixture);
  const bindingBefore = structuredClone(await readCodexAppServerBinding(params.sessionFile));
  const transcriptBefore = await readTranscript(params);
  if (hidden) {
    expect(
      transcriptBefore.filter(
        (entry) => entry.message.role === "user" && entry.message.content === params.prompt,
      ),
    ).toMatchObject([
      {
        message: {
          display: false,
          idempotencyKey: "announce:completed-action:user",
          __openclaw: { mirrorIdentity: expect.any(String), runId: params.runId },
        },
      },
    ]);
  }
  const sourceClient = shared.client();
  const sourceRequests = vi.spyOn(sourceClient, "request");
  const realCreateClient = sharedClients.createIsolatedCodexAppServerClient;
  let summaryRequests: MockInstance<CodexAppServerClient["request"]> | undefined;
  vi.spyOn(sharedClients, "createIsolatedCodexAppServerClient").mockImplementation(
    async (options) =>
      realCreateClient({
        ...options,
        onStartedClient(client) {
          summaryRequests = vi.spyOn(client, "request");
          cleanups.push(() => closeNativeClient(client));
          options?.onStartedClient?.(client);
        },
      }),
  );
  fixture.setPhase("summary");
  const { hostCapabilities: _hostCapabilities, ...attempt } = params;
  const finalization = await runCodexSettledTurnFinalization(
    {
      attempt: {
        ...attempt,
        prompt: live
          ? "Report the completed command's output. Do not repeat the action."
          : "Summarize the completed action.",
      },
      settledAttempt,
    },
    { pluginConfig },
  );
  expect(sourceRequests).not.toHaveBeenCalled();
  expect(sourceClient.getCloseError()).toBeUndefined();
  expectAccounts(fixture, HOST_KEY);
  expect(fixture.requests[0]?.body.input).toEqual(
    containsObject({
      role: "developer",
      content: containsObject({
        type: "input_text",
        text: expect.stringContaining(
          "Earlier conversation may be omitted; do not infer missing earlier facts.",
        ),
      }),
    }),
  );
  const startCall = callsFor(summaryRequests, "thread/start")?.[0];
  expect(startCall?.[1]).toMatchObject({
    ephemeral: true,
    environments: [],
    dynamicTools: [],
  });
  expect(finalization).toMatchObject({
    assistantTranscriptOwned: true,
    assistant: {
      provider: "openai",
      model: NATIVE_MODEL,
      api: "openai-responses",
      content: [{ type: "text", text: live ? expect.stringContaining("completed-once") : SUMMARY }],
    },
  });
  const transcript = await readTranscript(params);
  expect(transcript.slice(0, transcriptBefore.length)).toEqual(transcriptBefore);
  expect(transcript.slice(transcriptBefore.length).map((entry) => entry.message)).toEqual([
    finalization.assistant,
  ]);
  expect(await readCodexAppServerBinding(params.sessionFile)).toEqual(bindingBefore);
  await expectActionOnce(fixture);
  if (live) {
    expect(fixture.injectedEmptyTerminals()).toBe(1);
    expect(new Set(fixture.livePhases)).toEqual(new Set(["probe", "action", "summary"]));
  }
  if (nativeAuthBefore !== undefined) {
    expect(await fs.readFile(path.join(sourceHome, "auth.json"), "utf8")).toBe(nativeAuthBefore);
  }
}
