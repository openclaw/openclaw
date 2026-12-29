import fs from "node:fs/promises";
import path from "node:path";
import {
  AgentHarnessPreflightError,
  type HarnessContextEngine as ContextEngine,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { openFileBackedSessionManagerForTest } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { loadUserTurnTranscriptRecorderFactoryForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { patchSessionEntry, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { describe, expect, it, vi } from "vitest";
import { rememberCodexAccessProgramCatalog } from "./access-program.js";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import {
  claimCodexAppServerLiveThread,
  consumeCodexAppServerLiveThread,
  hasCodexAppServerLiveThread,
  isCodexAppServerLiveThreadClaimed,
} from "./client-runtime.js";
import { fingerprintCodexPolicy } from "./config-policy-json.js";
import { createDynamicToolCall } from "./dynamic-tools.test-support.js";
import { ownCodexInferenceClient } from "./inference-routing.js";
import { createModelFixture } from "./model-fixture.test-support.js";
import { listCodexThreadModels, startCodexModelListing } from "./models.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import type { CodexAppServerScopedRequest } from "./request.js";
import { CodexAppServerLocalRequestCancellationError } from "./rpc-error.js";
import * as runAttemptResources from "./run-attempt-resources.js";
import { seedRunSessionOwnerForTest } from "./run-attempt-session-owners.test-support.js";
import {
  assistantMessage,
  bindProductionHarnessHostCapabilitiesForTest,
  createCodexRuntimePlanFixture,
  createParams,
  createTestParams,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
  turnStartResult,
  userMessage,
} from "./run-attempt-test-harness.js";
import * as runAttemptTurnRequest from "./run-attempt-turn-request.js";
import {
  createContextEngine,
  DISABLED_CODEX_WEB_SEARCH_THREAD_CONFIG_FINGERPRINT,
} from "./run-attempt.context-engine.test-support.js";
import { createSandboxContext } from "./sandbox-exec-server.test-helpers.js";
import {
  readCodexAppServerBinding,
  writeCodexAppServerBinding,
} from "./session-binding.test-helpers.js";
import { getCurrentSharedClientEntry } from "./shared-client-lifecycle.js";
import { createCodexTestOAuthProfile } from "./test-support.js";
import * as bindingPolicy from "./thread-binding-policy.js";
import * as threadOwnership from "./thread-ownership.js";

setupRunAttemptTestHooks();

function captureResources() {
  const captured =
    createDeferred<ReturnType<typeof runAttemptResources.prepareCodexAttemptResources>>();
  const prepare = runAttemptResources.prepareCodexAttemptResources;
  const spy = vi
    .spyOn(runAttemptResources, "prepareCodexAttemptResources")
    .mockImplementationOnce((prompt) => {
      const resources = prepare(prompt);
      captured.resolve(resources);
      return resources;
    });
  return { captured: captured.promise, spy };
}

function requestsFor(harness: ReturnType<typeof createStartedThreadHarness>, method: string) {
  return harness.requests.filter((request) => request.method === method);
}

const workspace = () => path.join(tempDir, "workspace");
const sessionParams = (name: string) => createParams(path.join(tempDir, `${name}.jsonl`), tempDir);
const complete = (harness: ReturnType<typeof createStartedThreadHarness>) =>
  harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });

describe("Codex attempt subscription recovery", () => {
  it("reports an unavailable binding guard before admitting a native turn", async () => {
    const prepare = runAttemptResources.prepareCodexAttemptResources;
    vi.spyOn(runAttemptResources, "prepareCodexAttemptResources").mockImplementationOnce(
      (prompt) => {
        const resources = prepare(prompt);
        vi.spyOn(
          prompt.context.runtime.connection.bindingStore,
          "prepareNativeSubagentGuard",
        ).mockResolvedValueOnce(undefined);
        return resources;
      },
    );
    const register = vi.spyOn(codexNativeSubagentMonitorRuntime, "register");
    const harness = createStartedThreadHarness();
    const params = sessionParams("unavailable-reader");

    await expect(runCodexAppServerAttempt(params)).rejects.toThrow(
      "Codex native subagent binding guard is unavailable",
    );
    expect(register).not.toHaveBeenCalled();
    expect(requestsFor(harness, "turn/start")).toEqual([]);
  });

  it("declines optional subscription retention when its binding reader is unavailable", async () => {
    const { captured } = captureResources();
    const harness = createStartedThreadHarness();
    const params = sessionParams("unavailable-retention");
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    const resources = await captured;
    const prepareRead = vi
      .spyOn(resources.prompt.context.runtime.connection.bindingStore, "prepareRead")
      .mockResolvedValueOnce(undefined);
    const publish = vi.spyOn(threadOwnership, "retainCodexAppServerBindingSubscription");
    try {
      await expect(resources.retainThreadSubscription()).resolves.toBe(false);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      prepareRead.mockRestore();
      await complete(harness);
      await run;
    }
  });

  it("revokes native submission custody when an unstamped parent session is replaced", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const params = sessionParams("unstamped-parent");
    const target = {
      agentId: "main",
      sessionId: params.sessionId,
      sessionKey: params.sessionKey!,
      storePath: resolveStorePath(undefined, { agentId: "main" }),
    };
    params.sessionTarget = target;
    const register = vi.spyOn(codexNativeSubagentMonitorRuntime, "register");
    const harness = createStartedThreadHarness();
    const attempt = runCodexAppServerAttempt(params);
    const settledAttempt = attempt.then(
      (result) => result,
      (error: unknown) => error,
    );
    await attempt.waitForTurnAccepted();
    try {
      const registration = register.mock.calls.at(-1)?.[0];
      expect(registration?.historyOwner).toBeDefined();
      expect(registration?.historyOwner?.lifecycleRevision).toBeUndefined();
      const submission = registration?.submissionStore;
      expect(submission).toBeDefined();
      await submission!.assertCurrentAsync();
      await patchSessionEntry({
        ...target,
        update: () => ({ sessionId: "replacement-parent" }),
      });
      await expect(submission!.assertCurrentAsync()).rejects.toThrow(
        "Native submission session lifecycle is no longer current.",
      );
    } finally {
      await complete(harness);
      await settledAttempt;
    }
    expect(await settledAttempt).toMatchObject({
      message: `Codex session generation is no longer current: ${target.sessionId}`,
    });
  });

  it("continues a confirmed interrupted thread while a sibling turn stays active", async () => {
    const workspaceDir = workspace();
    const sessionFile = path.join(tempDir, "interrupted.jsonl");
    const abort = new AbortController();
    const params = createParams(sessionFile, workspaceDir);
    params.abortSignal = abort.signal;
    const siblingParams = createParams(path.join(tempDir, "sibling.jsonl"), workspaceDir, {
      sessionId: "session-sibling",
      sessionKey: "agent:main:sibling",
      runId: "run-sibling",
    });
    await seedRunSessionOwnerForTest(siblingParams.sessionId, siblingParams.sessionKey!);
    let starts = 0;
    let turns = 0;
    const harness = createStartedThreadHarness(
      async (method) => {
        if (method === "account/read") {
          return { account: { type: "apiKey" } };
        }
        if (method === "thread/start") {
          return threadStartResult(++starts === 1 ? "thread-1" : "thread-sibling");
        }
        if (method === "thread/resume") {
          return threadStartResult("thread-1");
        }
        if (method === "turn/start") {
          return turnStartResult(`turn-${++turns}`);
        }
        return undefined;
      },
      { persistedThreads: [] },
    );
    ownCodexInferenceClient(harness.client);
    const first = runCodexAppServerAttempt(params);
    await first.waitForTurnAccepted();
    const sibling = runCodexAppServerAttempt(siblingParams);
    const siblingSettled = vi.fn();
    void sibling.then(siblingSettled, siblingSettled);
    await sibling.waitForTurnAccepted();
    let next: ReturnType<typeof runCodexAppServerAttempt> | undefined;
    try {
      abort.abort("interrupted");
      await harness.waitForMethod("turn/interrupt");
      await harness.notify({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "interrupted", items: [] },
        },
      });
      expect(readAttemptTerminal(await first).aborted).toBe(true);
      expect(requestsFor(harness, "thread/unsubscribe")).toEqual([
        { method: "thread/unsubscribe", params: { threadId: "thread-1" } },
      ]);
      expect(getCurrentSharedClientEntry(harness.client)).toBeDefined();
      expect(siblingSettled).not.toHaveBeenCalled();

      next = runCodexAppServerAttempt(
        createParams(sessionFile, workspaceDir, { runId: "run-next" }),
      );
      await next.waitForTurnAccepted();
      expect(siblingSettled).not.toHaveBeenCalled();
      expect(starts).toBe(2);
      expect(requestsFor(harness, "thread/resume")).toEqual([
        { method: "thread/resume", params: expect.objectContaining({ threadId: "thread-1" }) },
      ]);
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-3" });
      expect((await next).terminal).toEqual({ kind: "ok" });
    } finally {
      await harness.completeTurn({ threadId: "thread-sibling", turnId: "turn-2" });
      await Promise.allSettled([first, sibling, next]);
    }
    expect((await sibling).terminal).toEqual({ kind: "ok" });
  });

  it.each<{
    failureAt: "monitor" | "turn request";
    revoked?: "abort" | "host" | "binding" | "closed" | "expired" | "successor";
  }>([
    { failureAt: "turn request" },
    { failureAt: "monitor", revoked: "abort" },
    { failureAt: "monitor", revoked: "host" },
    { failureAt: "monitor", revoked: "binding" },
    { failureAt: "monitor", revoked: "closed" },
    { failureAt: "monitor", revoked: "expired" },
    { failureAt: "monitor", revoked: "successor" },
  ])(
    "settles a native warm claim after $failureAt failure (revoked: $revoked)",
    async ({ failureAt, revoked }) => {
      const sessionFile = path.join(tempDir, "subscription-session.jsonl");
      const workspaceDir = workspace();
      const threadId = "thread-1";
      const params = createParams(sessionFile, workspaceDir);
      const abortController = new AbortController();
      params.abortSignal = abortController.signal;
      let hostRevoked = false;
      let expiredRetentionAttempted = false;
      const originalHost = params.hostCapabilities;
      params.hostCapabilities = {
        ...originalHost,
        assertActive: () => {
          if (hostRevoked) {
            throw new Error("host generation revoked");
          }
          originalHost.assertActive();
        },
      };
      const native = threadStartResult(threadId);
      await writeCodexAppServerBinding(sessionFile, {
        threadId,
        cwd: workspaceDir,
        dynamicToolsFingerprint: "[]",
        preserveNativeModel: true,
        webSearchThreadConfigFingerprint: DISABLED_CODEX_WEB_SEARCH_THREAD_CONFIG_FINGERPRINT,
        model: native.model,
        modelProvider: native.modelProvider,
      });
      let turnCount = 0;
      const harness = createStartedThreadHarness(
        async (method) => {
          if (method === "thread/resume") {
            return threadStartResult(threadId);
          }
          if (method === "turn/start") {
            turnCount += 1;
            return turnStartResult("turn-" + turnCount);
          }
          return undefined;
        },
        { persistedThreads: [threadId] },
      );
      const first = runCodexAppServerAttempt(params);
      await harness.waitForMethod("turn/start");
      await complete(harness);
      await first;
      const originalBinding = await readCodexAppServerBinding(sessionFile);
      expect(originalBinding).toMatchObject({
        threadId,
        preserveNativeModel: true,
      });
      harness.requests.length = 0;

      const failure = new Error("pre-turn resource setup failed");
      const prepareResources = runAttemptResources.prepareCodexAttemptResources;
      const resourcesSpy = vi
        .spyOn(runAttemptResources, "prepareCodexAttemptResources")
        .mockImplementationOnce((prompt) => {
          const resources = prepareResources(prompt);
          if (failureAt === "monitor") {
            vi.spyOn(resources, "registerNativeSubagentMonitor").mockImplementationOnce(
              async () => {
                if (revoked === "abort") {
                  abortController.abort(new Error("canceled during monitor setup"));
                } else if (revoked === "host") {
                  hostRevoked = true;
                } else if (revoked === "binding") {
                  await writeCodexAppServerBinding(sessionFile, {
                    ...originalBinding!,
                    threadId: "replacement-thread",
                  });
                } else if (revoked === "expired") {
                  resources.state.nativeSettlementExpired = true;
                  vi.spyOn(
                    prompt.context.runtime.connection.bindingStore,
                    "withLease",
                  ).mockImplementationOnce(async () => {
                    expiredRetentionAttempted = true;
                    throw new Error("expired cleanup queued optional retention");
                  });
                } else if (revoked === "successor") {
                  const thread = resources.state.thread;
                  if (!thread) {
                    throw new Error("Expected the adopted thread during monitor setup");
                  }
                  thread.liveThreadOwnership?.forget();
                  await claimCodexAppServerLiveThread(harness.client, threadId);
                  hostRevoked = true;
                } else if (revoked === "closed") {
                  await harness.notify({ method: "thread/closed", params: { threadId } });
                }
                throw failure;
              },
            );
          }
          return resources;
        });
      const turnRequestSpy =
        failureAt === "turn request"
          ? vi
              .spyOn(runAttemptTurnRequest, "prepareCodexAttemptTurnRequest")
              .mockRejectedValueOnce(failure)
          : undefined;
      await expect(runCodexAppServerAttempt({ ...params, runId: "run-failed" })).rejects.toBe(
        failure,
      );
      resourcesSpy.mockRestore();
      turnRequestSpy?.mockRestore();
      expect(requestsFor(harness, "turn/start")).toEqual([]);
      expect(isCodexAppServerLiveThreadClaimed(harness.client, threadId)).toBe(
        revoked === "successor",
      );
      expect(harness.client.getCloseError()).toBeUndefined();
      expect(expiredRetentionAttempted).toBe(false);
      if (revoked) {
        expect(hasCodexAppServerLiveThread(harness.client, threadId)).toBe(revoked === "successor");
        expect(requestsFor(harness, "thread/unsubscribe")).toHaveLength(
          revoked === "closed" || revoked === "successor" ? 0 : 1,
        );
        expect(await readCodexAppServerBinding(sessionFile)).toMatchObject({
          threadId: revoked === "binding" ? "replacement-thread" : threadId,
        });
        return;
      }
      expect(
        harness.requests.some(
          ({ method }) => method === "thread/resume" || method === "thread/unsubscribe",
        ),
      ).toBe(false);
      expect(await readCodexAppServerBinding(sessionFile)).toMatchObject({
        threadId,
        clientId: originalBinding?.clientId,
      });

      const retry = runCodexAppServerAttempt({ ...params, runId: "run-retry" });
      await retry.waitForTurnAccepted();
      expect(turnCount).toBe(2);
      await harness.completeTurn({ threadId, turnId: "turn-2" });
      await retry;
      expect(
        harness.requests.some(
          ({ method }) => method === "thread/resume" || method === "thread/unsubscribe",
        ),
      ).toBe(false);
      expect(isCodexAppServerLiveThreadClaimed(harness.client, threadId)).toBe(false);
    },
  );
  it.each(["after publication", "before publication with new native custody"] as const)(
    "recovers subscription custody when row admission fails %s",
    async (failureAt) => {
      const { captured, spy: capture } = captureResources();
      const harness = createStartedThreadHarness();
      const params = createParams(path.join(tempDir, "custody.jsonl"), workspace());
      const run = runCodexAppServerAttempt(params);
      const resources = await Promise.race([
        captured,
        run.then(() => {
          throw new Error("Attempt ended before preparation");
        }),
      ]);
      await run.waitForTurnAccepted();
      const { connection } = resources.prompt.context.runtime;
      const thread = resources.state.thread;
      if (!thread) {
        throw new Error("Expected the adopted thread after startup");
      }
      const { threadId } = thread;
      const rowFailure = new Error("row reader release failed");
      const rowWaiting = createDeferred<void>();
      const releaseRow = createDeferred<void>();
      const withCurrent = connection.withCurrent;
      const admission = vi
        .spyOn(connection, "withCurrent")
        .mockImplementationOnce(async (consume) => {
          if (failureAt === "after publication") {
            await withCurrent(consume);
          } else {
            rowWaiting.resolve();
            await releaseRow.promise;
          }
          throw rowFailure;
        });
      const publication = vi.spyOn(threadOwnership, "retainCodexAppServerBindingSubscription");
      try {
        const retention = resources.retainThreadSubscription();
        if (failureAt === "after publication") {
          await expect(retention).rejects.toBe(rowFailure);
        } else {
          await rowWaiting.promise;
          const authority = resources.nativeProcessAuthority!;
          expect(authority.hasCurrentProcesses(harness.client, threadId)).toBe(false);
          const confirm = authority.prepareBackgroundCommands(
            harness.client,
            { threadId, turnId: "turn-1" },
            new Map([["background-item", "process-1"]]),
          );
          confirm(new Map([["background-item", "process-1"]]));
          expect(authority.hasCurrentProcesses(harness.client, threadId)).toBe(true);
          releaseRow.resolve();
          await expect(retention).resolves.toBe(true);
          await expect(resources.retainThreadSubscription()).resolves.toBe(true);
        }
        expect(publication).toHaveBeenCalledOnce();
        expect(hasCodexAppServerLiveThread(harness.client, threadId)).toBe(true);
        expect(requestsFor(harness, "thread/unsubscribe")).toEqual([]);
      } finally {
        admission.mockRestore();
        publication.mockRestore();
        capture.mockRestore();
        resources.state.nativeSettlementExpired = true;
        await harness.completeTurn({ threadId, turnId: "turn-1" });
        await run;
        if (failureAt !== "after publication") {
          await harness.notify({ method: "thread/closed", params: { threadId } });
        }
      }
    },
  );

  it.each([false, true])(
    "preserves native ownership through terminal overflow (expected native: %s)",
    async (nativeOwned) => {
      const sessionFile = path.join(tempDir, "session.jsonl");
      const workspaceDir = workspace();
      openFileBackedSessionManagerForTest(sessionFile, { sessionId: "session-1" }).appendMessage(
        assistantMessage("pre-compaction context", Date.now()) as never,
      );
      const nativeModel = threadStartResult("thread-old");
      await writeCodexAppServerBinding(sessionFile, {
        threadId: "thread-old",
        cwd: workspaceDir,
        dynamicToolsFingerprint: "[]",
        webSearchThreadConfigFingerprint: DISABLED_CODEX_WEB_SEARCH_THREAD_CONFIG_FINGERPRINT,
        ...(nativeOwned
          ? {
              preserveNativeModel: true,
              model: nativeModel.model,
              modelProvider: nativeModel.modelProvider,
            }
          : {}),
        contextEngine: {
          schemaVersion: 1,
          engineId: "lossless-claw",
          policyFingerprint:
            '{"schemaVersion":1,"engineId":"lossless-claw","ownsCompaction":true,"contextTokenBudget":400000,"projectionMaxChars":1000000}',
          projection: {
            schemaVersion: 1,
            mode: "thread_bootstrap",
            epoch: "epoch-before",
          },
        },
      });
      const compact = vi.fn<ContextEngine["compact"]>(async () => ({
        ok: true,
        compacted: true,
        result: { summary: "summary", firstKeptEntryId: "entry-1", tokensBefore: 100_000 },
      }));
      const assemble = vi.fn(
        async ({ messages, prompt }: Parameters<ContextEngine["assemble"]>[0]) => ({
          messages: [...messages, userMessage(prompt ?? "", 11)],
          estimatedTokens: 42,
          systemPromptAddition: "context-engine system",
          contextProjection: { mode: "thread_bootstrap" as const, epoch: "epoch-before" },
        }),
      );
      const contextEngine = createContextEngine({ assemble, compact });
      const harness = createStartedThreadHarness(
        async (method) => {
          if (method === "thread/resume") {
            return threadStartResult("thread-old");
          }
          if (method === "turn/start") {
            return turnStartResult("turn-old");
          }
          return undefined;
        },
        { persistedThreads: ["thread-old"] },
      );
      const params = createParams(sessionFile, workspaceDir);
      delete params.contextWindowInfo;
      delete params.observeToolTerminal;
      params.contextEngine = contextEngine;
      params.contextTokenBudget = 400_000;
      if (nativeOwned) {
        params.expectedSessionRuntimeOwnership = {
          model: "native",
          auth: "host",
          modelRef: { model: nativeModel.model, provider: nativeModel.modelProvider },
        };
      }

      const run = runCodexAppServerAttempt(params);
      await harness.waitForMethod("turn/start");
      await harness.notify({
        method: "turn/completed",
        params: {
          threadId: "thread-old",
          turnId: "turn-old",
          turn: {
            id: "turn-old",
            status: "failed",
            error: { message: "Codex ran out of room in the model's context window" },
            items: [],
          },
        },
      });
      const result = await run;

      expect(readAttemptTerminal(result).promptError).toBe(
        "Codex ran out of room in the model's context window",
      );
      expect(compact).not.toHaveBeenCalled();
      expect(harness.requests.filter(({ method }) => method === "thread/unsubscribe")).toHaveLength(
        nativeOwned ? 0 : 1,
      );
      const savedBinding = await readCodexAppServerBinding(sessionFile);
      if (nativeOwned) {
        expect(savedBinding).toMatchObject({ threadId: "thread-old", preserveNativeModel: true });
        const ownership = await consumeCodexAppServerLiveThread(harness.client, "thread-old");
        expect(ownership?.configFingerprint).toBeDefined();
        expect(() => ownership?.assertCurrent()).not.toThrow();
        await ownership?.release("thread-old");
      } else {
        expect(savedBinding).toBeUndefined();
      }
    },
  );
});

it.each([
  "approved",
  "resume-text-only",
  "resume-approved",
  "read-approved",
  "read-remote-workspace",
  "read-native-approved",
  "read-native-switched",
  "read-catalog-other",
  "read-catalog-approved",
  "read-selected-other",
  "read-native-selected-other",
  "read-selected-other-audio",
  "read-selected-other-missing",
  "read-selected-expired",
  "read-selected-recovered",
  "read-owned-catalog-other",
  "read-owned-catalog-approved",
  "read-owned-selected-catalog-approved",
  "read-owned-switched",
  "read-owned-catalog-switched",
  "read-frame-limit",
  "read-switched",
  "ultrafast-read",
  "resume-switched",
  "resume-different-user",
  "resume-catalog-text",
  "resume-catalog-cached",
  "resume-catalog-joining",
  "resume-catalog-invalidated",
  "resume-catalog-expired",
  "resume-catalog-cached-audio",
  "ultrafast-text",
  "late-text",
  "ultrafast-audio",
  "ultrafast-text-only",
  "ultrafast-invalidated",
  "catalog-text",
  "catalog-audio",
  "catalog-duplicate",
  "switched",
  "missing",
  "different-user",
  "missing-user",
  "missing-claim",
  "late-login",
  "native-unchanged",
  "native-user-change",
  "native-workspace-change",
  "changed-again",
  "changed-on-reread",
  "changed-before-write",
  "notified-after-write",
  "text-only",
  "key-to-chatgpt",
  "key-to-key",
  "key-text-only",
  "owned-key",
  "sandbox-owned-key",
])("only submits audio to a verified Codex destination (%s)", async (scenario) => {
  const observed = scenario.endsWith("switched")
    ? "other"
    : scenario === "missing"
      ? undefined
      : "approved";
  const params = createTestParams();
  const profileId = "openai:recording";
  if (scenario === "sandbox-owned-key") {
    params.sandbox = createSandboxContext({});
  }
  const platform = scenario.startsWith("key-") || scenario.endsWith("owned-key");
  const remoteRead = scenario === "read-remote-workspace";
  const nativeRecording = scenario.startsWith("native-");
  const nativeLogin = nativeRecording || scenario.startsWith("read-native-");
  const localRead = scenario.startsWith("read-") || scenario === "ultrafast-read";
  const textOnly = scenario.endsWith("text-only");
  const api = platform ? "openai-responses" : "openai-chatgpt-responses";
  params.provider = "openai";
  params.model = { ...params.model, provider: params.provider, api };
  if (platform) {
    params.resolvedApiKey = "synthetic-platform-key";
  } else if (!nativeLogin) {
    params.authProfileId = profileId;
    params.authProfileStore.profiles[profileId] = {
      type: "token",
      provider: params.provider,
      token: createCodexTestOAuthProfile(
        "approved",
        scenario === "missing-claim" ? undefined : "approved-user",
      ).access,
    };
  }
  params.runtimePlan = createCodexRuntimePlanFixture();
  params.runtimePlan.auth = {
    providerForAuth: params.provider,
    authProfileProviderForAuth: params.provider,
    ...(!platform && !nativeLogin ? { forwardedAuthProfileId: profileId } : {}),
    modelRoute: {
      provider: params.provider,
      modelId: params.modelId,
      api,
      baseUrl: platform ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api/codex",
      authRequirement: platform ? "api-key" : "subscription",
      requestTransportOverrides: "none",
    },
  };
  const ultrafast = scenario.startsWith("ultrafast-");
  if (ultrafast) {
    params.fastMode = "ultrafast";
  }
  const catalog = scenario.startsWith("catalog-");
  const ownedSwitch = scenario === "read-owned-selected-catalog-approved";
  const recovered = scenario === "read-selected-recovered";
  const unixLogin = scenario === "read-native-selected-other";
  const changedWorkspace = unixLogin || scenario.startsWith("read-selected-other");
  const expiredRead = scenario === "read-selected-expired";
  const selectedRead = changedWorkspace || expiredRead || recovered || ownedSwitch;
  if (catalog || selectedRead) {
    params.cyberAccessProgram = "daybreak_blue";
  }
  let audioPrepared = false;
  const resumeCatalog = scenario.startsWith("resume-catalog-");
  const resume = scenario.startsWith("resume-");
  if (resume) {
    params.skipPreparedUserTurnMessage = true;
    if (scenario !== "resume-text-only") {
      const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
      params.userTurnTranscriptRecorder = createRecorder({
        target: () => undefined,
        message: {
          role: "user",
          content: "listen",
          timestamp: 1,
          __openclaw: { chatSendRuntime: { recordingRevision: "approved" } },
        },
      });
      params.userTurnTranscriptRecorder.markSentToProvider?.();
    }
    const native = threadStartResult("thread-1");
    await writeCodexAppServerBinding(params.sessionFile, {
      threadId: "thread-1",
      cwd: params.workspaceDir,
      dynamicToolsFingerprint: "[]",
      webSearchThreadConfigFingerprint: DISABLED_CODEX_WEB_SEARCH_THREAD_CONFIG_FINGERPRINT,
      authProfileId: profileId,
      model: resumeCatalog ? "previous-model" : native.model,
      modelProvider: native.modelProvider,
    });
  } else if (!textOnly && !localRead) {
    params.hostCapabilities = {
      ...params.hostCapabilities,
      prepareInputAudio: async () => {
        audioPrepared = true;
        return [{ mimeType: "audio/wav", data: "UklGRg==" }];
      },
    };
  }
  const file = path.join(params.workspaceDir, "d’accord.wav");
  const wav = Buffer.from(
    "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
    "hex",
  );
  if (localRead) {
    await fs.mkdir(params.workspaceDir, { recursive: true });
    await fs.writeFile(file, wav);

    setCodexTestModelSupportsTools(params, true);
    await bindProductionHarnessHostCapabilitiesForTest(params, undefined, true);
  }
  let reads = 0;
  const harness = createStartedThreadHarness(
    async (method) => {
      if (method === "thread/resume") {
        return threadStartResult("thread-1");
      }
      if (
        (scenario === "notified-after-write" && method === "turn/start") ||
        ((scenario === "ultrafast-invalidated" || scenario === "read-owned-switched") &&
          method === "thread/start")
      ) {
        await harness.notify({
          method: "account/updated",
          params: { authMode: "chatgpt", planType: "plus" },
        });
        if (method === "turn/start") {
          return turnStartResult("turn-1");
        }
      }
      if (
        (catalog || selectedRead || ultrafast || resumeCatalog || scenario === "late-text") &&
        method === "model/list"
      ) {
        const row = (audio: boolean) => ({
          ...createModelFixture(params.modelId, audio ? ["text", "audio"] : ["text"]),
          ...(ultrafast
            ? { serviceTiers: [{ id: "ultrafast", name: "Ultrafast", description: "Faster" }] }
            : {}),
          availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
        });
        if (reads > 1 && (expiredRead || scenario === "read-selected-other-missing")) {
          return { data: [], nextCursor: null };
        }
        const supportsAudio =
          (changedWorkspace
            ? scenario.endsWith("-audio") && reads > 1
            : scenario.endsWith("-audio")) ||
          ownedSwitch ||
          (recovered && reads > 1);
        const switched =
          reads === 0 && (scenario === "ultrafast-text" || scenario === "ultrafast-audio");
        return {
          data:
            scenario === "catalog-duplicate"
              ? [row(true), row(false)]
              : [row(switched ? !supportsAudio : supportsAudio)],
          nextCursor: null,
        };
      }
      if (method !== "account/read") {
        return undefined;
      }
      reads++;
      if (scenario === "read-owned-catalog-switched") {
        await harness.notify({
          method: "account/updated",
          params: { authMode: "chatgpt", planType: "plus" },
        });
      }
      if (
        scenario === "changed-again" ||
        (reads === 1 &&
          ["late-login", "changed-on-reread", "native-unchanged", "native-user-change"].includes(
            scenario,
          ))
      ) {
        await harness.notify({
          method: "account/updated",
          params: { authMode: "chatgpt", planType: "plus" },
        });
      }
      if (scenario === "key-to-key") {
        return {
          requiresOpenaiAuth: true,
          account: { type: "apiKey" },
          userId: null,
          workspaceRouting: null,
        };
      }
      return {
        requiresOpenaiAuth: true,
        account: { type: "chatgpt", email: "user@example.test", planType: "plus" },
        userId:
          scenario === "missing-user"
            ? null
            : scenario.endsWith("different-user") ||
                ((scenario === "changed-on-reread" || scenario === "native-user-change") &&
                  reads > 1)
              ? "other-user"
              : "approved-user",
        workspaceRouting: observed
          ? {
              chatgptAccountId:
                ((changedWorkspace || ownedSwitch) && reads === 1) ||
                (scenario === "native-workspace-change" && audioPrepared)
                  ? "other"
                  : observed,
            }
          : null,
      };
    },
    resume ? { persistedThreads: ["thread-1"] } : undefined,
  );
  if (resumeCatalog && scenario !== "resume-catalog-text") {
    const rotate = bindingPolicy.shouldRotateCodexMultiAgentBinding;
    vi.spyOn(bindingPolicy, "shouldRotateCodexMultiAgentBinding").mockImplementationOnce(
      async (request) => {
        const now = performance.now.bind(performance);
        const clock =
          scenario === "resume-catalog-expired"
            ? vi.spyOn(performance, "now").mockImplementation(() => now() - 300_000)
            : undefined;
        const first = rotate({ ...request, observeModels: undefined });
        if (scenario !== "resume-catalog-joining") {
          try {
            await first;
          } finally {
            clock?.mockRestore();
          }
        }
        if (scenario === "resume-catalog-invalidated") {
          await harness.notify({
            method: "account/updated",
            params: { authMode: "chatgpt", planType: "plus" },
          });
        }
        const [, result] = await Promise.all([first, rotate(request)]);
        return result;
      },
    );
  }
  if (scenario === "changed-before-write") {
    params.onAgentEvent = (event) => {
      if (event.stream === "codex_app_server.lifecycle" && event.data.phase === "turn_starting") {
        void harness.notify({
          method: "account/updated",
          params: { authMode: "chatgpt", planType: "plus" },
        });
      }
    };
  }
  if (scenario === "late-text") {
    const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
    const message = { role: "user" as const, content: params.prompt, timestamp: 1 };
    params.userTurnTranscriptRecorder = {
      ...createRecorder({ target: () => undefined, message }),
      async captureModelPromptProjection() {
        await listCodexThreadModels(
          harness.client,
          <T>({ method, requestParams }: Parameters<CodexAppServerScopedRequest>[0]) =>
            harness.client.request<T>(method, requestParams),
        );
        return message;
      },
    };
  }
  if (expiredRead) {
    vi.spyOn(await import("./models.js"), "startCodexModelListing").mockReturnValueOnce({
      ...startCodexModelListing(),
      listedAt: performance.now() - 301_000,
    });
  }
  if (scenario === "catalog-audio") {
    rememberCodexAccessProgramCatalog(harness.client, {
      ...startCodexModelListing(),
      isCurrent: () => true,
      account: "previous-workspace",
      models: [],
    });
  }
  const run = runCodexAppServerAttempt(params, {
    pluginConfig: remoteRead
      ? { appServer: { transport: "stdio", remoteWorkspaceRoot: "/remote-only" } }
      : unixLogin || nativeRecording
        ? {
            appServer: { transport: "unix", homeScope: "user", url: "unix:///fixture/native.sock" },
          }
        : nativeLogin
          ? { appServer: { homeScope: "user" } }
          : scenario.endsWith("owned-key") || scenario.startsWith("read-owned-")
            ? {}
            : { appServer: { transport: "websocket", url: "ws://127.0.0.1:12345" } },
  });
  await Promise.race([run.catch(() => undefined), harness.waitForMethod("turn/start")]);
  const turns = harness.requests.filter(({ method }) => method === "turn/start");
  if (localRead) {
    await run.waitForTurnAccepted();
    if (ownedSwitch || scenario === "read-native-switched") {
      await harness.notify({
        method: "account/updated",
        params: { authMode: "chatgpt", planType: "plus" },
      });
    }
    if (scenario.includes("-catalog-")) {
      rememberCodexAccessProgramCatalog(harness.client, {
        ...startCodexModelListing(),
        isCurrent: () => true,
        account: fingerprintCodexPolicy({
          userId: "approved-user",
          account: { planType: "plus", email: "user@example.test", type: "chatgpt" },
          requiresOpenaiAuth: true,
          workspaceRouting: {
            chatgptAccountId: scenario.endsWith("-other") ? "other" : "approved",
          },
        }),
        models: [{ ...createModelFixture(params.modelId), inputModalities: ["text"] }],
      });
    }
    if (scenario === "read-frame-limit") {
      Object.assign(harness.client, { maxFrameBytes: 175 });
    }
    const deliversAudio =
      expiredRead ||
      scenario === "read-selected-other-audio" ||
      recovered ||
      scenario === "read-native-approved" ||
      scenario === "read-approved" ||
      (!changedWorkspace && scenario.endsWith("-other"));
    const reply = await harness.handleServerRequest({
      id: "read",
      method: "item/tool/call",
      params: createDynamicToolCall("read", {
        path: remoteRead ? path.basename(file) : deliversAudio ? file.replace("’", "'") : file,
      }),
    });
    if (changedWorkspace) {
      expect(requestsFor(harness, "model/list")).toHaveLength(2);
    }
    if (scenario === "read-frame-limit") {
      expect(Buffer.byteLength(JSON.stringify({ id: "read", result: reply }))).toBeLessThanOrEqual(
        175,
      );
    }
    expect(reply).toEqual({
      success: !remoteRead,
      contentItems: deliversAudio
        ? [
            { type: "inputText", text: expect.stringContaining("d’accord.wav") },
            { type: "inputAudio", audioUrl: `data:audio/wav;base64,${wav.toString("base64")}` },
          ]
        : [
            {
              type: "inputText",
              text: expect.stringContaining(
                remoteRead
                  ? "read"
                  : scenario.endsWith("switched")
                    ? "Check your Codex account"
                    : scenario === "ultrafast-read" ||
                        scenario === "read-selected-other" ||
                        scenario.endsWith("-catalog-approved")
                      ? "Choose a model that accepts audio"
                      : "Audio omitted",
              ),
            },
          ],
    });
  }
  if (turns.length) {
    await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
  }
  if (["late-login", "changed-again", "changed-on-reread"].includes(scenario)) {
    expect(reads).toBe(2);
  }
  if (resume) {
    expect(requestsFor(harness, "thread/resume")).toHaveLength(1);
  }
  if (ultrafast || resumeCatalog) {
    const stale = scenario.endsWith("-invalidated") || scenario === "resume-catalog-expired";
    expect(requestsFor(harness, "model/list")).toHaveLength(textOnly || stale ? 1 : 2);
    expect(reads).toBe(textOnly ? 0 : stale ? 1 : 2);
    if (ultrafast && scenario !== "ultrafast-text") {
      expect(turns).toMatchObject([{ params: { serviceTier: "ultrafast" } }]);
    }
  }
  if (
    scenario === "resume-approved" ||
    scenario === "resume-catalog-invalidated" ||
    scenario === "resume-catalog-expired" ||
    scenario === "resume-catalog-cached-audio"
  ) {
    await expect(run).resolves.toMatchObject({ terminal: { kind: "ok" } });
    expect(turns).toMatchObject([{ params: { threadId: "thread-1", input: [{ type: "text" }] } }]);
    expect(requestsFor(harness, "account/read")).toHaveLength(
      scenario === "resume-catalog-cached-audio" ? 2 : 1,
    );
  } else if (
    (catalog && scenario !== "catalog-audio") ||
    scenario === "ultrafast-text" ||
    scenario === "late-text" ||
    resumeCatalog
  ) {
    expect(requestsFor(harness, "model/list")).toHaveLength(catalog ? 1 : 2);
    expect(turns).toHaveLength(0);
    await expect(run).rejects.toThrow("audio input");
  } else if (localRead) {
    await expect(run).resolves.toMatchObject({ terminal: { kind: "ok" } });
  } else if (textOnly) {
    await expect(run).resolves.toMatchObject({ terminal: { kind: "ok" } });
    expect(harness.requests.some(({ method }) => method === "account/read")).toBe(false);
  } else if (
    [
      "approved",
      "late-login",
      "native-unchanged",
      "owned-key",
      "sandbox-owned-key",
      "catalog-audio",
      "notified-after-write",
      "ultrafast-audio",
      "ultrafast-invalidated",
    ].includes(scenario)
  ) {
    await expect(run).resolves.toMatchObject({ terminal: { kind: "ok" } });
    if (scenario === "catalog-audio") {
      expect(requestsFor(harness, "model/list")).toHaveLength(1);
    }
    expect(requestsFor(harness, "turn/interrupt")).toHaveLength(0);
    expect(turns).toMatchObject([
      {
        params: {
          input: expect.arrayContaining([{ type: "audio", url: "data:audio/wav;base64,UklGRg==" }]),
        },
      },
    ]);
  } else {
    expect(turns).toHaveLength(0);
    await expect(run).rejects.toThrow("recording destination");
  }
});

describe("pre-dispatch recording refusals", () => {
  const profileId = "openai:recording";

  function recordingParams(missing: boolean) {
    const params = createTestParams();
    const api = "openai-chatgpt-responses";
    params.provider = "openai";
    params.model = { ...params.model, provider: params.provider, api };
    params.authProfileId = profileId;
    params.authProfileStore.profiles[profileId] = {
      type: "token",
      provider: params.provider,
      token: createCodexTestOAuthProfile("approved", missing ? undefined : "approved-user").access,
    };
    params.runtimePlan = createCodexRuntimePlanFixture();
    params.runtimePlan.auth = {
      providerForAuth: params.provider,
      authProfileProviderForAuth: params.provider,
      forwardedAuthProfileId: profileId,
      modelRoute: {
        provider: params.provider,
        modelId: params.modelId,
        api,
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authRequirement: "subscription",
        requestTransportOverrides: "none",
      },
    };
    params.hostCapabilities = {
      ...params.hostCapabilities,
      prepareInputAudio: async () => [{ mimeType: "audio/wav", data: "UklGRg==" }],
    };
    return params;
  }

  async function seed(params: ReturnType<typeof recordingParams>) {
    await writeCodexAppServerBinding(params.sessionFile, {
      threadId: "thread-1",
      cwd: params.workspaceDir,
      dynamicToolsFingerprint: "[]",
      webSearchThreadConfigFingerprint: DISABLED_CODEX_WEB_SEARCH_THREAD_CONFIG_FINGERPRINT,
      authProfileId: profileId,
      model: "previous-model",
      modelProvider: threadStartResult("thread-1").modelProvider,
    });
  }

  function fixture(
    params: ReturnType<typeof recordingParams>,
    mismatch: boolean,
    duringRefresh?: () => void,
  ) {
    let listed = false;
    let switched = mismatch;
    return createStartedThreadHarness(
      async (method) => {
        if (method === "thread/resume") {
          return threadStartResult("thread-1");
        }
        if (method === "model/list") {
          if (listed && duringRefresh) {
            duringRefresh();
            switched = true;
          }
          listed = true;
          return {
            data: [createModelFixture(params.modelId, switched ? ["text", "audio"] : ["text"])],
            nextCursor: null,
          };
        }
        if (method === "account/read") {
          return {
            requiresOpenaiAuth: true,
            account: { type: "chatgpt", email: "user@example.test", planType: "plus" },
            userId: switched ? "other" : "approved-user",
            workspaceRouting: { chatgptAccountId: "approved" },
          };
        }
        return undefined;
      },
      { persistedThreads: ["thread-1"] },
    );
  }

  async function send(
    harness: ReturnType<typeof fixture>,
    params: ReturnType<typeof recordingParams>,
    runId: string,
  ) {
    const run = runCodexAppServerAttempt(
      { ...params, runId },
      {
        pluginConfig: { appServer: { transport: "websocket", url: "ws://127.0.0.1:12345" } },
      },
    );
    await Promise.race([run.catch(() => undefined), harness.waitForMethod("turn/start")]);
    if (harness.requests.some(({ method }) => method === "turn/start")) {
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    }
    return run;
  }

  const unsupported =
    "The selected Codex model does not support audio input. Choose a model that accepts audio and try again.";

  it.each(["switch", "cancel", "timeout"])(
    "does not start or interrupt a turn on a model refresh %s",
    async (action) => {
      const params = recordingParams(false);
      await seed(params);
      const controller = new AbortController();
      const harness = fixture(params, false, () => {
        if (action === "cancel") {
          controller.abort("cancel lookup");
        } else if (action === "timeout") {
          vi.spyOn(harness.client, "request").mockRejectedValueOnce(
            new CodexAppServerLocalRequestCancellationError("account/read", "timed out", true),
          );
        }
      });
      const outcome: unknown = await send(
        harness,
        { ...params, abortSignal: controller.signal },
        action,
      ).catch((error: unknown) => error);
      expect(requestsFor(harness, "model/list")).toHaveLength(2);
      expect(requestsFor(harness, "turn/start")).toHaveLength(0);
      expect(requestsFor(harness, "turn/interrupt")).toHaveLength(0);
      if (action === "timeout") {
        expect(outcome).toMatchObject({ reason: "timed out", mayHaveWritten: true });
        return;
      }
      expect(outcome).toMatchObject(
        action === "cancel"
          ? { mayHaveWritten: true }
          : { userMessage: expect.stringContaining("recording destination changed") },
      );
    },
  );

  it("checks an observed text-only model in a fresh chat on the same client", async () => {
    const first = recordingParams(false);
    await seed(first);
    const harness = fixture(first, false);
    await expect(send(harness, first, "observed")).rejects.toThrow(unsupported);
    const fresh = {
      ...recordingParams(false),
      sessionId: "fresh-audio",
      sessionKey: "agent:main:fresh-audio",
      sessionFile: path.join(tempDir, "fresh-audio.jsonl"),
    };
    expect(await readCodexAppServerBinding(fresh.sessionFile)).toBeUndefined();
    const refusal: unknown = await send(harness, fresh, "fresh").catch((error: unknown) => error);
    expect(requestsFor(harness, "thread/start")).toHaveLength(1);
    expect(requestsFor(harness, "model/list")).toHaveLength(2);
    expect(requestsFor(harness, "turn/start")).toHaveLength(0);
    expect(refusal).toMatchObject({ userMessage: unsupported });
  });

  it.each([
    ["same-model retry", unsupported],
    [
      "changed account",
      "The recording destination changed or could not be verified. Check your Codex account and send the recording again.",
    ],
    [
      "unverifiable account",
      "The recording destination cannot be verified on this shared Codex server. Use a local Codex process or select a verifiable ChatGPT account.",
    ],
  ])(
    "stops a recording before dispatch and surfaces the refusal (%s)",
    async (scenario, message) => {
      const retry = scenario === "same-model retry";
      const params = recordingParams(scenario === "unverifiable account");
      if (retry) {
        await seed(params);
      }
      const harness = fixture(params, !retry);
      if (retry) {
        await expect(send(harness, params, "first")).rejects.toThrow(unsupported);
        expect((await readCodexAppServerBinding(params.sessionFile))?.model).toBe(params.modelId);
        expect(harness.client.getCloseError()).toBeUndefined();
      }
      const error: unknown = await send(harness, params, "recording").catch(
        (caught: unknown) => caught,
      );
      expect(harness.requests.filter(({ method }) => method === "turn/start")).toHaveLength(0);
      expect(harness.requests.filter(({ method }) => method === "model/list")).toHaveLength(
        retry ? 2 : 0,
      );
      expect(error).toBeInstanceOf(AgentHarnessPreflightError);
      expect(error).toMatchObject({ userMessage: message, scope: undefined });
    },
  );
});
