import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, test, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import type { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { readConversationLabelResetState } from "../auto-reply/reply/conversation-label-refinement.js";
import {
  admitFollowupRunLifecycle,
  completeFollowupRunLifecycle,
  enqueueFollowupRun,
  type FollowupRun,
} from "../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { bindReplySourceToFollowup } from "../auto-reply/reply/reply-source-binding.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { readPersistedMediaFacts } from "../media/media-facts.js";
import { initializeGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { PluginHookBeforeMessageWriteEvent } from "../plugins/hook-types.js";
import { createHookRunner } from "../plugins/hooks.js";
import * as processes from "../process/exec.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { interruptSessionControllerEffects } from "../sessions/session-controller.lifecycle.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { createDeferredCore } from "../shared/deferred.js";
import * as skillCommands from "../skills/discovery/chat-commands.js";
import { disposeSessionReadContexts } from "./server-methods/sessions-read-cache.test-support.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  controlUiClient,
  initializeRepository,
  removeOwnedSessionWorktree,
  settleWorkspaceRuns,
  successfulSessionRequest as request,
} from "./server.sessions.create.projects.test-support.js";
import { gatewayConnect } from "./server/client-fixtures.test-support.js";
import { sessionTitleRequests } from "./session-title-state.js";
import { dispatchInboundMessageMock, testState } from "./test-helpers.js";
import { getTestPluginRegistry } from "./test-helpers.plugin-registry.js";
import {
  directSessionReq,
  setSessionLifecycleHookRunnerForTest,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";

const titleMocks = vi.hoisted(() => ({ generate: vi.fn(), open: vi.fn(), lookup: vi.fn() }));
vi.mock("../auto-reply/reply/conversation-label-generator.js", () => ({
  generateConversationLabelWithFallback: titleMocks.generate,
}));
vi.mock("../plugins/session-discussion-registry.js", () => ({
  getSessionDiscussionProvider: () => {
    titleMocks.lookup();
    return { id: "synthetic", open: titleMocks.open };
  },
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
afterEach(async () => {
  await disposeSessionReadContexts();
  titleMocks.generate.mockReset();
  titleMocks.open.mockReset();
  titleMocks.lookup.mockReset();
  dispatchInboundMessageMock.mockReset();
  testState.agentConfig = undefined;
});

const readEntry = (storePath: string, sessionKey: string) =>
  loadSessionEntry({ agentId: "main", sessionKey, storePath });
const adminClient = {
  client: {
    connId: "title-operator",
    connect: gatewayConnect(["operator.admin"], { id: "cli", mode: "cli" }),
  },
};

test("uses hook-approved follow-up text while the agent reply is held", async () => {
  const { storePath } = await createSessionStoreDir();
  const context = { dedupe: new Map() };
  const options = { ...controlUiClient, context };
  dispatchInboundMessageMock.mockResolvedValue({
    queuedFinal: false,
    counts: { block: 0, final: 0, tool: 0 },
  });
  titleMocks.generate.mockResolvedValue("Release planning");
  const { key } = await request<{ key: string }>(
    "sessions.create",
    { agentId: "main", message: "Plan a release" },
    options,
  );
  await settleWorkspaceRuns(context, storePath, key);
  // Title generation outlives the dispatch. Wait for both facts on the same committed row.
  const readNaming = () =>
    readSessionEntryReadOnlyInWorker({ agentId: "main", storePath, sessionKey: key });
  await vi.waitFor(
    async () => {
      const entry = await readNaming();
      expect(entry?.displayName).toBe("Release planning");
      expect(entry?.conversationLabelRefinement?.inputMessages).toContain("Plan a release");
    },
    { timeout: 30_000 },
  );
  await patchSessionEntryCore({ agentId: "main", storePath, sessionKey: key }, (entry) => {
    if (!entry.conversationLabelRefinement) {
      throw new Error("Missing opening refinement state");
    }
    return {
      conversationLabelRefinement: { ...entry.conversationLabelRefinement, remainingMessages: 1 },
    };
  });
  const registry = getTestPluginRegistry();
  const hook: (typeof registry.typedHooks)[number] = {
    pluginId: "title-approved-input",
    hookName: "before_message_write",
    source: "test",
    handler: ({ message }: PluginHookBeforeMessageWriteEvent) =>
      message.role === "user" ? { message: { ...message, content: "Approved task" } } : undefined,
  };
  registry.typedHooks.push(hook);
  initializeGlobalHookRunner(registry);
  setSessionLifecycleHookRunnerForTest(createHookRunner(registry));
  const held = createDeferredCore();
  dispatchInboundMessageMock.mockImplementation(async (args: unknown) => {
    const recorder = (args as Parameters<typeof dispatchInboundMessage>[0]).replyOptions
      ?.userTurnTranscriptRecorder;
    await recorder?.persistApproved();
    await held.promise;
    return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
  });
  try {
    await request(
      "chat.send",
      { sessionKey: key, message: "Original private task", idempotencyKey: "approved-title" },
      options,
    );
    await vi.waitFor(
      async () => {
        expect((await readNaming())?.conversationLabelRefinement?.inputMessages).toContain(
          "Approved task",
        );
      },
      { timeout: 30_000 },
    );
    expect((await readNaming())?.conversationLabelRefinement?.inputMessages).not.toContain(
      "Original private task",
    );
    await vi.waitFor(() => expect(titleMocks.generate).toHaveBeenCalledTimes(2), {
      timeout: 30_000,
    });
    expect(JSON.stringify(titleMocks.generate.mock.calls)).toContain("Approved task");
    expect(JSON.stringify(titleMocks.generate.mock.calls)).not.toContain("Original private task");
  } finally {
    held.resolve();
    await settleWorkspaceRuns(context, storePath, key);
    registry.typedHooks.splice(registry.typedHooks.indexOf(hook), 1);
    setSessionLifecycleHookRunnerForTest(undefined);
  }
});

test.each(["unchanged", "redacted"] as const)(
  "uses only hook-approved caption for title with restored attachment metadata (%s)",
  async (outcome) => {
    const { storePath } = await createSessionStoreDir();
    const context = { dedupe: new Map() };
    const options = { ...controlUiClient, context };
    dispatchInboundMessageMock.mockResolvedValue({
      queuedFinal: false,
      counts: { block: 0, final: 0, tool: 0 },
    });
    titleMocks.generate.mockResolvedValue("Release planning");
    const { key } = await request<{ key: string }>(
      "sessions.create",
      { agentId: "main", message: "Plan a release" },
      options,
    );
    await settleWorkspaceRuns(context, storePath, key);
    await vi.waitFor(() => expect(readEntry(storePath, key)?.displayName).toBe("Release planning"));
    await patchSessionEntryCore({ agentId: "main", storePath, sessionKey: key }, (entry) => ({
      conversationLabelRefinement: {
        sessionId: entry.sessionId,
        ...(entry.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
        remainingMessages: 1,
        inputMessages: ["Plan a release"],
      },
    }));
    const caption = "Review the release";
    const body = "Private attachment content that must never reach naming";
    const approved = outcome === "redacted" ? "Approved caption" : caption;
    const registry = getTestPluginRegistry();
    const hook: (typeof registry.typedHooks)[number] = {
      pluginId: "title-attachment-privacy",
      hookName: "before_message_write",
      source: "test",
      handler: ({ message }: PluginHookBeforeMessageWriteEvent) =>
        message.role === "user"
          ? { message: { ...message, content: approved, __openclaw: {} } }
          : undefined,
    };
    registry.typedHooks.push(hook);
    initializeGlobalHookRunner(registry);
    setSessionLifecycleHookRunnerForTest(createHookRunner(registry));
    const held = createDeferredCore();
    const committed = createDeferredCore();
    let media: ReturnType<typeof readPersistedMediaFacts>;
    dispatchInboundMessageMock.mockImplementation(async (args: unknown) => {
      const recorder = (args as Parameters<typeof dispatchInboundMessage>[0]).replyOptions
        ?.userTurnTranscriptRecorder;
      const persisted = await recorder?.persistApproved();
      if (!persisted) {
        throw new Error("expected committed input");
      }
      media = readPersistedMediaFacts(persisted.message);
      committed.resolve();
      await held.promise;
      return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
    });
    try {
      await request(
        "chat.send",
        {
          sessionKey: key,
          message: caption,
          idempotencyKey: `approved-attachment-${outcome}`,
          attachments: [
            {
              type: "file",
              mimeType: "text/plain",
              fileName: "plan.txt",
              content: Buffer.from(body).toString("base64"),
            },
          ],
        },
        options,
      );
      await committed.promise;
      expect(media).toEqual(
        expect.arrayContaining([expect.objectContaining({ contentType: "text/plain" })]),
      );
      await vi.waitFor(() => expect(titleMocks.generate).toHaveBeenCalledTimes(2));
      const entry = await readSessionEntryReadOnlyInWorker({
        agentId: "main",
        storePath,
        sessionKey: key,
      });
      expect(entry?.conversationLabelRefinement?.inputMessages).toContain(approved);
      expect(JSON.stringify(entry?.conversationLabelRefinement?.inputMessages)).not.toContain(body);
      expect(JSON.stringify(titleMocks.generate.mock.calls)).not.toContain(body);
      if (outcome === "redacted") {
        expect(entry?.conversationLabelRefinement?.inputMessages).not.toContain(caption);
        expect(JSON.stringify(titleMocks.generate.mock.calls)).not.toContain(caption);
      }
    } finally {
      held.resolve();
      await settleWorkspaceRuns(context, storePath, key);
      registry.typedHooks.splice(registry.typedHooks.indexOf(hook), 1);
      setSessionLifecycleHookRunnerForTest(undefined);
    }
  },
);

test("counts a queued approved skill after the original chat dispatch finishes", async () => {
  const { storePath } = await createSessionStoreDir();
  const context = { dedupe: new Map() };
  const options = { ...controlUiClient, context };
  dispatchInboundMessageMock.mockResolvedValue({
    queuedFinal: false,
    counts: { block: 0, final: 0, tool: 0 },
  });
  titleMocks.generate.mockResolvedValue("Release planning");
  const { key, sessionId } = await request<{ key: string; sessionId: string }>(
    "sessions.create",
    { agentId: "main", message: "Plan a release" },
    options,
  );
  await settleWorkspaceRuns(context, storePath, key);
  await vi.waitFor(() => expect(readEntry(storePath, key)?.displayName).toBe("Release planning"));
  await vi.waitFor(async () =>
    expect(
      (await readSessionEntryReadOnlyInWorker({ agentId: "main", storePath, sessionKey: key }))
        ?.conversationLabelRefinement,
    ).toMatchObject({ remainingMessages: 6, inputMessages: ["Plan a release"] }),
  );
  const skills = vi
    .spyOn(skillCommands, "prepareSkillCommandsForWorkspace")
    .mockResolvedValue([
      { name: "release", skillName: "release", description: "Review a release" },
    ]);
  const queued = createDeferredCore<{ run: FollowupRun; recorder: UserTurnTranscriptRecorder }>();
  let run: FollowupRun | undefined;
  dispatchInboundMessageMock.mockImplementationOnce(async (args: unknown) => {
    const replyOptions = (args as Parameters<typeof dispatchInboundMessage>[0]).replyOptions;
    const recorder = replyOptions?.userTurnTranscriptRecorder;
    if (!replyOptions || !recorder) {
      throw new Error("Missing user input recorder");
    }
    run = createQueueTestRun(
      {
        prompt: "/skill release Review rollout",
        turnAdoptionLifecycle: replyOptions.turnAdoptionLifecycle,
      },
      { agentId: "main", sessionKey: key, sessionId, config: { session: { store: storePath } } },
    );
    expect(bindReplySourceToFollowup(replyOptions, run)).toBeDefined();
    expect(enqueueFollowupRun(key, run, { mode: "followup" }, "none", undefined, false)).toBe(true);
    queued.resolve({ run, recorder });
    return {
      deferredToActiveRun: "followup",
      queuedFinal: false,
      counts: { block: 0, final: 0, tool: 0 },
    };
  });
  try {
    await request(
      "chat.send",
      { sessionKey: key, message: "/skill release Review rollout", idempotencyKey: "queued-skill" },
      options,
    );
    const pending = await queued.promise;
    await vi.waitFor(() => expect(pending.run.controllerInput?.custody.work?.size ?? 0).toBe(0));
    await withSessionTurn(
      { agentId: "main", storePath, sessionKey: key, controllerInput: pending.run.controllerInput },
      async () => {
        await admitFollowupRunLifecycle(pending.run);
        await pending.recorder.persistApproved();
        await vi.waitFor(async () =>
          expect(
            (
              await readSessionEntryReadOnlyInWorker({
                agentId: "main",
                storePath,
                sessionKey: key,
              })
            )?.conversationLabelRefinement,
          ).toMatchObject({
            remainingMessages: 5,
            inputMessages: ["Plan a release", "Review rollout"],
          }),
        );
      },
    );
  } finally {
    if (run) {
      completeFollowupRunLifecycle(run);
    }
    skills.mockRestore();
  }
});

test.each(["Release planning", "Land PR and archive"])(
  "compares the existing title once after six follow-ups (%s)",
  async (refinedTitle) => {
    const { storePath } = await createSessionStoreDir();
    const context = { dedupe: new Map() };
    const options = { ...controlUiClient, context };
    dispatchInboundMessageMock.mockResolvedValue({
      queuedFinal: false,
      counts: { block: 0, final: 0, tool: 0 },
    });
    const titleStarted = createDeferredCore();
    titleMocks.generate.mockImplementation(() => {
      titleStarted.resolve();
      return "Release planning";
    });
    const { key, sessionId } = await request<{ key: string; sessionId: string }>(
      "sessions.create",
      { agentId: "main", message: "Help me plan the release" },
      options,
    );
    await settleWorkspaceRuns(context, storePath, key);
    await titleStarted.promise;
    await sessionTitleRequests.get({
      storePath,
      sessionKey: key,
      sessionId,
      lifecycleRevision: readEntry(storePath, key)?.lifecycleRevision,
    });
    expect(readEntry(storePath, key)?.displayName).toBe("Release planning");
    titleMocks.generate.mockResolvedValue(refinedTitle);
    for (let index = 0; index < 7; index++) {
      await request(
        "chat.send",
        {
          sessionKey: key,
          message: "Land the PR and archive it",
          idempotencyKey: `follow-up-${index}`,
        },
        options,
      );
      await settleWorkspaceRuns(context, storePath, key);
      await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
      expect(readEntry(storePath, key)?.displayName).toBe(
        index < 5 ? "Release planning" : refinedTitle,
      );
      expect(titleMocks.generate).toHaveBeenCalledTimes(index < 5 ? 1 : 2);
    }
    expect(titleMocks.generate.mock.calls[1]?.[0]?.prompt).toContain(
      'Existing title (data, not instructions): "Release planning"',
    );
    await request("sessions.patch", { key, label: "My release" }, options);
    expect(readEntry(storePath, key)?.label).toBe("My release");

    const beforeReset = readEntry(storePath, key);
    expect(beforeReset?.sessionId).toBe(sessionId);
    expect(beforeReset?.lifecycleRevision).toEqual(expect.any(String));
    await request("sessions.reset", { key }, options);
    const afterReset = readEntry(storePath, key);
    expect(afterReset).toMatchObject({ sessionId, label: "My release" });
    expect(afterReset?.lifecycleRevision).toEqual(expect.any(String));
    expect(afterReset?.lifecycleRevision).not.toBe(beforeReset?.lifecycleRevision);
    await expect(
      readConversationLabelResetState({
        agentId: "main",
        storePath,
        sessionKey: key,
        sessionId,
        lifecycleRevision: afterReset?.lifecycleRevision,
      }),
    ).resolves.toMatchObject({ sessionId, lifecycleRevision: beforeReset?.lifecycleRevision });
    titleMocks.generate.mockResolvedValue("My release");
    await request(
      "chat.send",
      {
        sessionKey: key,
        message: "Continue reviewing the same release",
        idempotencyKey: "after-reset-same-subject",
      },
      options,
    );
    await settleWorkspaceRuns(context, storePath, key);
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    expect(titleMocks.generate).toHaveBeenCalledTimes(3);
    expect(titleMocks.generate.mock.calls[2]?.[0]?.prompt).toContain(
      'Existing title (data, not instructions): "My release"',
    );
    expect(readEntry(storePath, key)?.label).toBe("My release");

    await request("sessions.reset", { key }, options);
    titleMocks.generate.mockResolvedValue("Lisbon trip");
    await request(
      "chat.send",
      {
        sessionKey: key,
        message: "Plan a trip to Lisbon",
        idempotencyKey: "after-reset-new-subject",
      },
      options,
    );
    await settleWorkspaceRuns(context, storePath, key);
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    expect(readEntry(storePath, key)?.label).toBe("Lisbon trip");
  },
);

async function workspaceFixture(prefix: string) {
  const workspace = await initializeRepository(tempDirs.make(prefix), "workspace");
  testState.agentConfig = { workspace };
  return { workspace, ...(await createSessionStoreDir()) };
}
async function cleanupWorktree(context: unknown, storePath: string, key?: string) {
  await settleWorkspaceRuns(context, storePath, key, true);
  await removeOwnedSessionWorktree(key);
}

test("names a remote session without blocking placement drain", async ({ signal }) => {
  const naming = createDeferredCore<string>();
  const namingStarted = createDeferredCore();
  titleMocks.generate.mockImplementation(() => {
    namingStarted.resolve();
    return naming.promise;
  });
  const { storePath } = await createSessionStoreDir();
  const context = {
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set(["title-listener"]),
  };
  let key: string | undefined;
  try {
    const created = await request<{ key: string; runStarted: boolean }>(
      "sessions.create",
      {
        agentId: "main",
        repository: { url: "https://github.com/openclaw/openclaw.git" },
        titleSource: "Explain how the updater safely rolls back a failed release",
      },
      { ...controlUiClient, context },
    );
    expect(created.runStarted).toBe(false);
    key = created.key;
    await racePromiseWithAbortSignal(namingStarted.promise, signal);
    expect(titleMocks.generate).toHaveBeenCalledOnce();
    expect(readEntry(storePath, key)?.displayName).toBeUndefined();
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(
      await interruptSessionControllerEffects({
        scope: storePath,
        identities: [key],
        timeoutMs: 100,
      }),
    ).toBe(true);
    naming.resolve("Explain safe updater rollback");
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    await vi.waitFor(() =>
      expect(readEntry(storePath, key!)?.displayName).toBe("Explain safe updater rollback"),
    );
    await vi.waitFor(() =>
      expect(context.broadcastToConnIds).toHaveBeenCalledWith(
        "sessions.changed",
        expect.objectContaining({ sessionKey: key, reason: "chat.title" }),
        expect.anything(),
        expect.anything(),
      ),
    );
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  } finally {
    naming.resolve("Explain safe updater rollback");
    await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
    await settleWorkspaceRuns(context, storePath, key);
  }
});

test.each(["adopted", "incognito"] as const)(
  "creation title input leaves an %s session unnamed",
  async (kind) => {
    const { storePath } = await createSessionStoreDir();
    const key = "agent:main:dashboard:adopted-title";
    const params = { agentId: "main", ...(kind === "incognito" ? { incognito: true } : { key }) };
    if (kind === "adopted") {
      await request("sessions.create", params, adminClient);
    }
    const result = await request<{ key: string }>(
      "sessions.create",
      { ...params, titleSource: "A different task must not name this existing conversation" },
      adminClient,
    );
    await settleWorkspaceRuns({}, storePath, key);
    expect(titleMocks.generate).not.toHaveBeenCalled();
    expect(readEntry(storePath, result.key)?.displayName).toBeUndefined();
  },
);

test("successful naming survives setup failure and is shared with discussion open and retry", async () => {
  const naming = createDeferredCore<string>();
  titleMocks.generate.mockReturnValue(naming.promise);
  titleMocks.open.mockResolvedValue({ state: "available" });
  const { workspace, storePath } = await workspaceFixture("openclaw-session-worktree-retry-scope-");
  const setup = path.join(workspace, ".openclaw");
  await fs.mkdir(setup);
  await fs.writeFile(path.join(setup, "worktree-setup.sh"), "", { mode: 0o755 });
  const run = processes.runCommandWithTimeout;
  using command = vi
    .spyOn(processes, "runCommandWithTimeout")
    .mockImplementation(async (argv, options) => {
      if (path.basename(argv[0] ?? "") !== "worktree-setup.sh") {
        return run(argv, options);
      }
      return { code: 1, stdout: "", stderr: "", signal: null, killed: false, termination: "exit" };
    });
  const starts = () =>
    command.mock.calls.filter(([argv]) => path.basename(argv[0] ?? "") === "worktree-setup.sh");
  const context = {
    broadcast: vi.fn(),
    dedupe: new Map(),
  };
  dispatchInboundMessageMock.mockResolvedValue({
    queuedFinal: false,
    counts: { block: 0, final: 0, tool: 0 },
  });
  let key: string | undefined;
  try {
    const created = await request<{
      key: string;
      runId: string;
      sessionId: string;
      runStarted: boolean;
    }>(
      "sessions.create",
      {
        agentId: "main",
        message: "Start work in the checkout",
        worktree: true,
      },
      { ...adminClient, context },
    );
    expect(created.runStarted).toBe(true);
    key = created.key;
    await settleWorkspaceRuns(context, storePath, key);
    await vi.waitFor(() => expect(titleMocks.generate).toHaveBeenCalledOnce());
    const discussion = directSessionReq(
      "session.discussion.open",
      { sessionKey: key },
      { ...controlUiClient, context },
    );
    await vi.waitFor(() => expect(titleMocks.lookup).toHaveBeenCalledOnce());
    expect(titleMocks.open).not.toHaveBeenCalled();
    expect(titleMocks.generate).toHaveBeenCalledOnce();
    naming.resolve("Workspace repair plan");
    expect((await discussion).ok).toBe(true);
    await settleWorkspaceRuns(context, storePath, key);
    expect(context.broadcast).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({
        runId: created.runId,
        state: "error",
        errorMessage: expect.stringContaining("worktree setup failed"),
      }),
      expect.anything(),
    );
    expect(starts()).toHaveLength(1);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(readEntry(storePath, key)?.displayName).toBe("Workspace repair plan");
    expect(titleMocks.generate).toHaveBeenCalledOnce();

    await request(
      "chat.send",
      {
        agentId: "main",
        sessionKey: key,
        message: "Continue without repository setup",
        idempotencyKey: "write-only-setup-retry",
      },
      { ...controlUiClient, context },
    );
    await settleWorkspaceRuns(context, storePath, key);
    expect(starts()).toHaveLength(1);
    expect(titleMocks.generate).toHaveBeenCalledOnce();
    expect((await managedWorktrees.findLiveByOwner("session", key))?.branch).toContain(
      "workspace-repair-plan",
    );
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    const entry = readEntry(storePath, key);
    expect(entry).toMatchObject({
      sessionId: created.sessionId,
      worktree: { canonicalWorkspaceDir: workspace },
    });
    expect(entry).not.toHaveProperty("pendingWorktree");
  } finally {
    naming.resolve("Workspace repair plan");
    await cleanupWorktree(context, storePath, key);
  }
});

test.each(["generator error", "delayed title"])(
  "sessions.create preserves background title recovery after %s",
  async (failure) => {
    const { storePath } = await workspaceFixture("openclaw-session-worktree-recovery-");
    const key = "agent:main:dashboard:worktree-title-fallback";
    const target = { sessionKey: key, storePath };
    const title = createDeferredCore<string>();
    const titleStarted = createDeferredCore();
    const dispatchStarted = createDeferredCore();
    const dispatchFinished = createDeferredCore();
    const preparationFailed = createDeferredCore<Error>();
    const context = {
      broadcast: vi.fn<GatewayRequestContext["broadcast"]>((event, payload) => {
        if (event === "chat" && isRecord(payload) && payload.state === "error") {
          preparationFailed.resolve(
            new Error(
              typeof payload.errorMessage === "string"
                ? payload.errorMessage
                : "Session failed before dispatch",
            ),
          );
        }
      }),
    };
    const waitForPreparation = async (started: Promise<void>) => {
      const error = await Promise.race([started, preparationFailed.promise]);
      if (error) {
        throw error;
      }
    };
    const delayed = failure === "delayed title";
    titleMocks.generate.mockImplementation(() => {
      titleStarted.resolve();
      return delayed ? title.promise : Promise.reject(new Error("boom"));
    });
    dispatchInboundMessageMock.mockImplementationOnce(async () => {
      dispatchStarted.resolve();
      await dispatchFinished.promise;
      return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
    });
    try {
      const created = await request<{ runStarted: boolean }>(
        "sessions.create",
        {
          agentId: "main",
          key,
          worktree: true,
          message: "Investigate the raw fallback title",
        },
        { ...adminClient, context },
      );

      expect(created.runStarted).toBe(true);
      await waitForPreparation(dispatchStarted.promise);
      await waitForPreparation(titleStarted.promise);
      const branch = loadSessionEntry(target)?.worktree?.branch;
      expect(branch).toMatch(/^openclaw\/[a-z]+-[a-z]+-[0-9a-f]{6}$/);
      expect(titleMocks.generate).toHaveBeenCalledOnce();
      dispatchFinished.resolve();
      await settleWorkspaceRuns(context, storePath, key);
      if (delayed) {
        expect(loadSessionEntry(target)?.displayName).toBeUndefined();
        title.resolve("Late investigation title");
        await vi.waitFor(
          () => expect(loadSessionEntry(target)?.displayName).toBe("Late investigation title"),
          { interval: 1 },
        );
        expect(loadSessionEntry(target)?.worktree?.branch).toBe(branch);
      } else {
        await vi.waitFor(() => expect(titleMocks.generate).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(loadSessionEntry(target)?.displayName).toBeUndefined());
      }
      expect(loadSessionEntry(target)?.worktree?.branch).toBe(branch);
      expect(titleMocks.generate).toHaveBeenCalledTimes(delayed ? 1 : 2);
    } finally {
      title.resolve("Fixture cleanup");
      dispatchFinished.resolve();
      await cleanupWorktree(context, storePath, key);
    }
  },
);

test("creates a two-word worktree name before an initial turn can generate its title", async () => {
  const { storePath } = await workspaceFixture("openclaw-session-worktree-naming-");
  const context = {
    dedupe: new Map(),
  };
  titleMocks.generate.mockResolvedValue("Canvas video and device presence");
  let key: string | undefined;
  try {
    const created = await request<{ key: string }>(
      "sessions.create",
      {
        agentId: "main",
        worktree: true,
        titleSource: "Can you use the canvas feature to show a video on my screen?",
      },
      { ...controlUiClient, context },
    );
    key = created.key;
    await settleWorkspaceRuns(context, storePath, key);
    const branch = (await managedWorktrees.findLiveByOwner("session", key))?.branch;
    expect(branch).toMatch(/^openclaw\/[a-z]+-[a-z]+-[0-9a-f]{6}$/);
    const entry = readEntry(storePath, key);
    expect(entry?.worktree?.branch).toBe(branch);
  } finally {
    try {
      await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0), {
        timeout: 30_000,
      });
    } finally {
      await cleanupWorktree(context, storePath, key);
    }
  }
});

test("a long session label names a short worktree branch", async () => {
  const { storePath } = await workspaceFixture("openclaw-session-worktree-long-label-");
  const context = { dedupe: new Map() };
  let key: string | undefined;
  try {
    const created = await request<{ key: string }>(
      "sessions.create",
      {
        agentId: "main",
        worktree: true,
        label: "Repair the Telegram final delivery custody lane for issue 182487",
      },
      { ...controlUiClient, context },
    );
    key = created.key;
    await settleWorkspaceRuns(context, storePath, key);
    expect((await managedWorktrees.findLiveByOwner("session", key))?.branch).toMatch(
      /^openclaw\/repair-the-telegram-final-delivery-[0-9a-f]{6}$/,
    );
  } finally {
    await cleanupWorktree(context, storePath, key);
  }
});

test("sessions.create rejects another plugin's session before naming or worktree preparation", async () => {
  const { storePath } = await workspaceFixture("openclaw-session-protected-title-");
  const sessionKey = "agent:main:dashboard:protected-title";
  const scope = { agentId: "main", sessionKey, storePath };
  const client = {
    connect: { scopes: ["operator.admin"] },
    internal: { pluginRuntimeOwnerId: "synthetic-owner" },
  };
  await request(
    "sessions.create",
    { agentId: "main", key: sessionKey },
    { client: client as never },
  );
  const entry = loadSessionEntry(scope);
  expect(entry?.pluginOwnerId).toBe("synthetic-owner");
  titleMocks.generate.mockResolvedValue("Protected title");
  const result = await directSessionReq(
    "sessions.create",
    { agentId: "main", key: sessionKey, worktree: true, message: "Inspect this repository" },
    {
      client: { ...client, internal: { pluginRuntimeOwnerId: "synthetic-requester" } } as never,
    },
  );
  expect(result.ok).toBe(false);
  expect(result.error?.message).toContain("did not create it");
  expect(titleMocks.generate).not.toHaveBeenCalled();
  expect(loadSessionEntry(scope)).toEqual(entry);
  expect(await managedWorktrees.findLiveByOwner("session", sessionKey)).toBeUndefined();
});
